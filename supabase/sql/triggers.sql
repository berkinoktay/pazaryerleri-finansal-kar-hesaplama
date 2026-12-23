-- Database triggers for auto-provisioning per-user rows.
-- Applied after Prisma's `db push` via `pnpm db:apply-policies`
-- (same script, loops over a list of SQL files).
--
-- Design principles:
--   - SECURITY DEFINER runs the function body as its owner (postgres),
--     which can INSERT into public.user_profiles regardless of the RLS
--     policies on that table. The caller (auth.users INSERT) is the
--     anonymous Supabase Auth signup path and has no rights on public.
--   - Idempotent: ON CONFLICT DO NOTHING + DROP TRIGGER IF EXISTS so
--     re-running apply-policies never errors.
--   - The trigger only supplies `id` and `email`; `timezone` and
--     `preferred_language` use column defaults (Europe/Istanbul, tr).

-- ─── handle_new_user ───────────────────────────────────────────────────
-- Fires AFTER INSERT on auth.users so the row is committed before we
-- reference its id. The new user never sees the gap — the profile row
-- is live by the time they hit any app screen.
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- updated_at is NOT NULL with no DB default (Prisma manages it via
  -- @updatedAt, which only fires from the ORM). Any non-Prisma INSERT
  -- — this trigger included — has to populate it explicitly. created_at
  -- has a DB DEFAULT now() from Prisma's @default(now()); timezone and
  -- preferred_language also use column defaults ('Europe/Istanbul', 'tr').
  INSERT INTO public.user_profiles (id, email, updated_at)
  VALUES (NEW.id, NEW.email, now())
  ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_user();

-- ─── order_items cost snapshot write-once (tombstone) ─────────────────
-- The unit_cost_snapshot_* columns and their write-once trigger were dropped in
-- phase 5 of the profit-engine rebuild (migration 20261111104912); the engine
-- reads cost profile versions directly. These lines clear the trigger and its
-- function on a database that still carries them.
DROP TRIGGER IF EXISTS order_items_snapshot_immutable ON order_items;
DROP FUNCTION IF EXISTS public.reject_snapshot_update();

-- ─── estimated_net_profit write-once GEVŞETİLDİ (2026-06-13) ───────────
-- PR-9'daki write-once kilidi KALDIRILDI. Gerekçe (design 2026-06-13 §5):
-- kargo bedeli fatura çıkana kadar bir TAHMİNDİR ve daha iyi bilgi geldikçe
-- rafine olur (T+0 ürün-desi → kargoya verilince cargoDeci). Bu yüzden
-- estimated_net_profit ("tahmini kâr") GÜNCELLENEBİLİR olmalı.
--
-- The estimated_net_profit column itself was dropped in phase 5 of the
-- profit-engine rebuild (migration 20261111104912).
DROP TRIGGER IF EXISTS orders_estimated_net_profit_write_once ON orders;
DROP FUNCTION IF EXISTS public.reject_estimated_net_profit_update();

-- ─── reject_profit_freeze_breach (tombstone) ───────────────────────────
-- The old freeze trigger made exclusion a one-way door AND froze the legacy
-- profit columns of an excluded order. It was dropped in phase 3D (design
-- 2026-10-29 section 8.3). These lines drop the trigger and its function on
-- databases that still carry them. The narrower permanence guard below
-- (reject_automatic_exclusion_change) replaces only its exclusion half --
-- Berkin reversed the "exclusion is not permanent" reading on 2026-11-03.
DROP TRIGGER IF EXISTS trg_reject_profit_freeze_breach ON orders;
DROP FUNCTION IF EXISTS public.reject_profit_freeze_breach();

-- --- reject_automatic_exclusion_change ---------------------------------
-- Berkin's rule (2026-11-03): an order whose cost missed its order day must
-- stay out of profit PERMANENTLY. Supply prices drift, so a cost entered after
-- the day is no longer that day's cost and must never pull the order back into
-- any net-profit figure. Berkin extended it to the product desi on 2026-11-22
-- (plan PR-2c): an order whose desi was still missing when its day closed, or
-- when it arrived from a past day, stays out of profit permanently too, even if
-- a desi or a cargo invoice arrives later. Once an order carries an AUTOMATIC
-- exclusion reason it can never be un-excluded or re-pointed at another reason.
--
-- The guard covers ONLY the automatic reasons -- COST_DEADLINE_MISSED (the
-- day-end buffer flush), LATE_UNCOSTED_ARRIVAL (a past-day order that arrived
-- uncosted), their desi counterparts DESI_DEADLINE_MISSED and
-- LATE_DESILESS_ARRIVAL, and LEGACY_BACKFILL (the old 2026-06-12 profit-freeze
-- backfill; no writer stamps it today, it is listed defensively). A future
-- user-chosen exclusion is meant to be reversible and will carry its own
-- distinct reason, so it is deliberately left out of this list. Stamping an
-- exclusion on an order that currently has none stays allowed, because OLD's
-- reason is then NULL (not one of the automatic reasons): the two writers and
-- the backfill script rely on that, and the pair check still forces the stamp
-- and its reason to be written together.
--
-- Not SECURITY DEFINER: its only job is to deny, so it runs with the UPDATE
-- caller's privileges, never as postgres.
CREATE OR REPLACE FUNCTION public.reject_automatic_exclusion_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.profit_exclusion_reason IN (
       'COST_DEADLINE_MISSED',
       'LATE_UNCOSTED_ARRIVAL',
       'DESI_DEADLINE_MISSED',
       'LATE_DESILESS_ARRIVAL',
       'LEGACY_BACKFILL'
     )
     AND (NEW.profit_excluded_at IS DISTINCT FROM OLD.profit_excluded_at
          OR NEW.profit_exclusion_reason IS DISTINCT FROM OLD.profit_exclusion_reason) THEN
    RAISE EXCEPTION 'automatic profit exclusion is permanent'
      USING ERRCODE = '42501',
            HINT = 'An automatic profit exclusion (cost or desi missed the order day) can never be cleared or re-pointed.';
  END IF;
  RETURN NEW;
END;
$$;

-- BEFORE UPDATE OF keeps every unrelated order update (status, cargo progress,
-- estimate refinement) from running this at all. Postgres fires a column-scoped
-- trigger whenever any listed column appears in the UPDATE's SET list -- exactly
-- the writes that could tamper with an automatic stamp -- regardless of whether
-- the value actually changes; the IS DISTINCT FROM checks inside do the real
-- gating so an idempotent re-stamp of the same values still passes.
DROP TRIGGER IF EXISTS trg_reject_automatic_exclusion_change ON orders;
CREATE TRIGGER trg_reject_automatic_exclusion_change
  BEFORE UPDATE OF profit_excluded_at, profit_exclusion_reason ON orders
  FOR EACH ROW
  EXECUTE FUNCTION public.reject_automatic_exclusion_change();

-- --- Seller-input history (same-day edit window) ----------------------------
-- Berkin's rule (2026-11-23): an order's cost links (with their quantities) and
-- desi are the values in force at the end of its Istanbul business day. Changes
-- during the day reach every order of that day; at 00:00 the seller inputs become
-- final. Rebuilding the state at a day end needs what a hard delete or an in-place
-- overwrite would lose, so two append-only logs keep it: cost_link_removals (one
-- closed period of a link per row) and variant_desi_changes.
--
-- Every stamp is timezone('utc'::text, now()): the start instant of the writing
-- transaction as a UTC wall clock (the stamp columns are TIMESTAMP(3) without
-- time zone, so a bare now() would follow the session time zone). It is the same
-- expression as the attached_at / effective_from column defaults, so a replace
-- (delete the old link, attach the new one, write a version) in one transaction
-- carries one instant everywhere.
--
-- None of the functions is SECURITY DEFINER: they run with the caller's privileges.
-- The API and the worker write as the service role; `authenticated` has no write
-- policy on product_variant_cost_profiles or product_variants, so it can never
-- fire them.

-- One-shot final-marker backfill for a database that got this schema without
-- the migration's own backfill (20261123175419_seller_input_history): `pnpm
-- db:push`, or `prisma migrate resolve --applied`. Orders dated before today's
-- Istanbul start had their link detaches and desi edits logged by nobody, so they
-- must be final, or the day-close pass would re-derive (and possibly stamp) the
-- whole history. It runs only while trg_log_cost_link_removal does not exist yet,
-- i.e. once, on the run that first installs the history triggers below, and it
-- only touches non-final orders: on the db:deploy path the migration already
-- marked them, so it changes no row. The boundary and the stamp are the
-- migration's own expressions (order_date is a UTC wall clock: Istanbul local
-- midnight -> the instant -> its UTC wall clock); neither follows the session
-- time zone. Must stay before the DROP TRIGGER of trg_log_cost_link_removal.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_trigger
     WHERE tgname = 'trg_log_cost_link_removal'
       AND tgrelid = 'public.product_variant_cost_profiles'::regclass
  ) THEN
    UPDATE public.orders
       SET seller_inputs_final_at = timezone('utc'::text, now())
     WHERE order_date < ((date_trunc('day', now() AT TIME ZONE 'Europe/Istanbul')
                          AT TIME ZONE 'Europe/Istanbul') AT TIME ZONE 'UTC')
       AND seller_inputs_final_at IS NULL;
  END IF;
END
$$;

-- log_cost_link_removal: one cost_link_removals row per DIRECT delete of a cost
-- link (a detach or the delete half of a replace). The removed link's own
-- attached_at and quantity are kept, so the link can be rebuilt for any day end
-- between the start of its last quantity period and its detach.
CREATE OR REPLACE FUNCTION public.log_cost_link_removal()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO public.cost_link_removals
    (organization_id, product_variant_id, profile_id, attached_at, detached_at, quantity)
  VALUES
    (OLD.organization_id, OLD.product_variant_id, OLD.profile_id, OLD.attached_at,
     timezone('utc'::text, now()), OLD.quantity);
  RETURN OLD;
END;
$$;

-- Direct deletes only. A delete cascaded from a deleted variant, cost profile,
-- store or organization runs inside the foreign key's own trigger, at depth 1,
-- and is not logged: the variant or profile is gone for good, and an
-- organization delete would otherwise insert a row that references the
-- organization being deleted. WHEN is evaluated when the row is deleted, so the
-- depth is the deleting statement's own.
DROP TRIGGER IF EXISTS trg_log_cost_link_removal ON product_variant_cost_profiles;
CREATE TRIGGER trg_log_cost_link_removal
  AFTER DELETE ON product_variant_cost_profiles
  FOR EACH ROW
  WHEN (pg_trigger_depth() = 0)
  EXECUTE FUNCTION public.log_cost_link_removal();

-- log_cost_link_quantity_change: a quantity change closes the link's current
-- period and opens the next one. The old quantity goes to cost_link_removals with
-- the period it was in force, and attached_at moves to the same instant, so the
-- live link and the log together give the quantity in force at any day end.
--
-- stamp is timestamp(3) on purpose. Both stamp columns are TIMESTAMP(3) and
-- Postgres rounds on storage, so a stamp kept in microseconds would compare as
-- later than the value the same transaction stored about half the time, and log an
-- empty period.
--
-- Nothing is logged when the old period is empty (a second change in one
-- transaction, or a change in the transaction that attached the link) or would be
-- inverted (the writer's transaction started before the link was attached or last
-- changed). attached_at never moves back.
--
-- For operator scripts: one UPDATE never sets both quantity and attached_at (this
-- trigger overwrites attached_at), and a script that backdates attached_at deletes
-- the store's cost_link_removals rows in the same transaction, or a logged period
-- would overlap the backdated link.
CREATE OR REPLACE FUNCTION public.log_cost_link_quantity_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  stamp timestamp(3) := timezone('utc'::text, now());
BEGIN
  IF OLD.attached_at < stamp THEN
    INSERT INTO public.cost_link_removals
      (organization_id, product_variant_id, profile_id, attached_at, detached_at, quantity)
    VALUES
      (OLD.organization_id, OLD.product_variant_id, OLD.profile_id, OLD.attached_at,
       stamp, OLD.quantity);
  END IF;
  NEW.attached_at := GREATEST(OLD.attached_at, stamp);
  RETURN NEW;
END;
$$;

-- BEFORE, because it changes the row being written. trg_guard_cost_link_purchase_source
-- sorts before it by name, so a refused quantity never gets here. The WHEN clause
-- skips a write that names the column but keeps its value.
DROP TRIGGER IF EXISTS trg_log_cost_link_quantity_change ON product_variant_cost_profiles;
CREATE TRIGGER trg_log_cost_link_quantity_change
  BEFORE UPDATE OF quantity ON product_variant_cost_profiles
  FOR EACH ROW
  WHEN (OLD.quantity IS DISTINCT FROM NEW.quantity)
  EXECUTE FUNCTION public.log_cost_link_quantity_change();

-- log_variant_desi_change: one variant_desi_changes row per real change of
-- either desi column (the seller override or the synced marketplace value),
-- with the old and new values of both columns and which of them changed. seq
-- (bigserial) is the application order: writes to one variant row wait on its
-- row lock, so they take their seq in commit order.
CREATE OR REPLACE FUNCTION public.log_variant_desi_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO public.variant_desi_changes
    (organization_id, store_id, product_variant_id, changed_at,
     override_changed, synced_changed, old_override, new_override, old_synced, new_synced)
  VALUES
    (NEW.organization_id, NEW.store_id, NEW.id, timezone('utc'::text, now()),
     OLD.dimensional_weight_override IS DISTINCT FROM NEW.dimensional_weight_override,
     OLD.synced_dimensional_weight IS DISTINCT FROM NEW.synced_dimensional_weight,
     OLD.dimensional_weight_override, NEW.dimensional_weight_override,
     OLD.synced_dimensional_weight, NEW.synced_dimensional_weight);
  RETURN NEW;
END;
$$;

-- UPDATE OF keeps every unrelated variant update (price, stock, status) from
-- evaluating the trigger at all; the WHEN clause then skips a write that names
-- a desi column but keeps its value, so only real changes are logged.
DROP TRIGGER IF EXISTS trg_log_variant_desi_change ON product_variants;
CREATE TRIGGER trg_log_variant_desi_change
  AFTER UPDATE OF dimensional_weight_override, synced_dimensional_weight ON product_variants
  FOR EACH ROW
  WHEN (OLD.dimensional_weight_override IS DISTINCT FROM NEW.dimensional_weight_override
        OR OLD.synced_dimensional_weight IS DISTINCT FROM NEW.synced_dimensional_weight)
  EXECUTE FUNCTION public.log_variant_desi_change();

-- --- guard_cost_link_purchase_source ----------------------------------------
-- One purchase source per variant (cost entry redesign, spec 5.4): a variant's
-- purchase cost (COGS) comes either from its quick amount (the link to its own
-- LISTING_OWN profile) or from SHARED COGS profiles, never from both. Only a link to
-- a SHARED COGS profile has a quantity: a quick amount is already the cost of the
-- whole variant, and an extra expense never has one. Refused, with check_violation:
--   (a) a link to a LISTING_OWN profile on any variant but its owner;
--   (b) a link to a LISTING_OWN profile on a variant that already links a SHARED
--       COGS profile, archived or not;
--   (c) a link to a SHARED COGS profile on a variant that already links a
--       LISTING_OWN profile;
--   (d) a quantity other than 1 on a link to any profile but a SHARED COGS one.
-- A SHARED non-COGS link (an extra expense) next to a quick amount is allowed.
--
-- The cost writers take the store cost lock and delete the other source first,
-- so no service write ever reaches these refusals; the trigger is the backstop
-- for operator scripts and future writers. It does not lock: two concurrent
-- transactions that each insert one source do not see each other's row, so
-- only writers serialized by the store cost lock (or running one after the
-- other) are covered. A profile's role cannot change: the update request has
-- no type field.
--
-- The probes read product_variant_cost_profiles through its
-- (product_variant_id, profile_id) unique index and cost_profiles by primary
-- key. The row itself is excluded (l.id <> NEW.id), so an UPDATE that re-points
-- a link does not see its own old version. The function stays VOLATILE (the
-- default): its queries then also see the rows an earlier row of the same
-- multi-row INSERT wrote. The messages carry no ids.
--
-- Not SECURITY DEFINER: its only job is to deny, so it runs with the caller's
-- privileges (the API and the worker write as the service role; `authenticated`
-- has no write policy on product_variant_cost_profiles). The empty search_path
-- is safe because every object is schema-qualified.
CREATE OR REPLACE FUNCTION public.guard_cost_link_purchase_source()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  profile_scope text;
  profile_type text;
  profile_owner uuid;
BEGIN
  SELECT p.scope::text, p.type::text, p.owner_variant_id
    INTO profile_scope, profile_type, profile_owner
    FROM public.cost_profiles p
   WHERE p.id = NEW.profile_id;

  IF NEW.quantity <> 1 AND NOT (profile_scope = 'SHARED' AND profile_type = 'COGS') THEN
    RAISE EXCEPTION 'only a shared purchase cost link takes a quantity other than 1'
      USING ERRCODE = 'check_violation';
  END IF;

  -- A SHARED non-COGS profile (or a missing one, which the foreign key refuses)
  -- needs no probe.
  IF profile_scope = 'LISTING_OWN' THEN
    IF profile_owner IS DISTINCT FROM NEW.product_variant_id THEN
      RAISE EXCEPTION 'an own cost profile links only to its owner variant'
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (
      SELECT 1
        FROM public.product_variant_cost_profiles l
        JOIN public.cost_profiles p ON p.id = l.profile_id
       WHERE l.product_variant_id = NEW.product_variant_id
         AND l.id <> NEW.id
         AND p.scope::text = 'SHARED'
         AND p.type::text = 'COGS'
    ) THEN
      RAISE EXCEPTION 'a variant with a shared purchase cost profile cannot take a quick amount'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF profile_scope = 'SHARED' AND profile_type = 'COGS' THEN
    IF EXISTS (
      SELECT 1
        FROM public.product_variant_cost_profiles l
        JOIN public.cost_profiles p ON p.id = l.profile_id
       WHERE l.product_variant_id = NEW.product_variant_id
         AND l.id <> NEW.id
         AND p.scope::text = 'LISTING_OWN'
    ) THEN
      RAISE EXCEPTION 'a variant with a quick amount cannot take a shared purchase cost profile'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- UPDATE OF keeps an update of any other column (an operator script backdating
-- attached_at, for example) from running it: only a write that names the
-- variant or the profile can change which purchase sources a variant has, and only
-- one that names the profile or the quantity can put a quantity on the wrong link.
DROP TRIGGER IF EXISTS trg_guard_cost_link_purchase_source ON product_variant_cost_profiles;
CREATE TRIGGER trg_guard_cost_link_purchase_source
  BEFORE INSERT OR UPDATE OF product_variant_id, profile_id, quantity
  ON product_variant_cost_profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_cost_link_purchase_source();

-- --- reject_admin_audit_log_change ------------------------------------------
-- admin_audit_logs is append-only (spec 6.9): a row records who did what to
-- which platform value and why, and must never be rewritten or removed. RLS and
-- the privilege revokes in rls-policies.sql only stop the client roles; Prisma
-- connects as postgres, which bypasses both, so this trigger is what stops an
-- application bug (or a hand-written query) from changing history.
--
-- Row-level BEFORE UPDATE OR DELETE: every changed or deleted row is refused,
-- through any role and any connection. TRUNCATE does not fire row triggers and
-- stays possible on purpose for the owning role (the test truncate helper,
-- `pnpm db:reset:clean`, migrations); the client roles and service_role do not
-- hold the TRUNCATE privilege.
--
-- Not SECURITY DEFINER: its only job is to deny, so it runs with the caller's
-- privileges, never as postgres. The empty search_path is safe because the body
-- references no object.
CREATE OR REPLACE FUNCTION public.reject_admin_audit_log_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'admin audit log is append-only'
    USING ERRCODE = '42501',
          HINT = 'Rows of admin_audit_logs are never updated or deleted; record a new row instead.';
END;
$$;

DROP TRIGGER IF EXISTS trg_reject_admin_audit_log_change ON admin_audit_logs;
CREATE TRIGGER trg_reject_admin_audit_log_change
  BEFORE UPDATE OR DELETE ON admin_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION public.reject_admin_audit_log_change();
