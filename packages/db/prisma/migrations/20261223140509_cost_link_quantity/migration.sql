-- A cost link has a quantity: how many pieces of a purchase cost profile one
-- unit of the variant contains. The removal log keeps the quantity of each closed
-- period, and an order item pins the quantity next to the profile version:
-- snapshot_cost_pins ([{ versionId, quantity }]) replaces
-- snapshot_cost_profile_version_ids. Every existing link, removal row and pin gets
-- quantity 1, which is what they meant until now, so no order's cost changes.
--
-- Hand-edited from Prisma's output, which drops the old column before anything is
-- copied out of it. Prisma sends the file as one multi-statement query, which
-- Postgres runs as ONE transaction, so a failure anywhere leaves nothing applied.
-- No BEGIN/COMMIT on purpose: with them a failed check below still rolls back, but
-- `prisma migrate deploy` reports only "current transaction is aborted" and hides
-- the message.
--
-- Apply together with supabase/sql (`pnpm db:deploy`): the installed
-- log_cost_link_removal does not write the new NOT NULL column, so until
-- triggers.sql replaces it every direct delete of a link fails.

-- AlterTable: the CHECK mirrors supabase/sql/check-constraints.sql, which
-- apply-policies drops and re-adds. The same holds for the two CHECKs below.
ALTER TABLE "product_variant_cost_profiles" ADD COLUMN "quantity" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "product_variant_cost_profiles" ADD CONSTRAINT "product_variant_cost_profiles_quantity_positive_check"
  CHECK (quantity > 0);

-- AlterTable: the default only fills the existing rows. It is dropped so that a
-- writer that forgets the quantity fails instead of logging 1.
ALTER TABLE "cost_link_removals" ADD COLUMN "quantity" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "cost_link_removals" ALTER COLUMN "quantity" DROP DEFAULT;
ALTER TABLE "cost_link_removals" ADD CONSTRAINT "cost_link_removals_quantity_positive_check"
  CHECK (quantity > 0);

-- AlterTable
ALTER TABLE "order_items" ADD COLUMN "snapshot_cost_pins" JSONB NOT NULL DEFAULT '[]';

-- Backfill: each pinned version id becomes a pin with quantity 1. A NULL or empty
-- array keeps the '[]' default. COLLATE "C" is the byte order the application
-- sorts pins in.
UPDATE "order_items" oi
   SET "snapshot_cost_pins" = (
     SELECT jsonb_agg(jsonb_build_object('versionId', v::text, 'quantity', 1)
                      ORDER BY v::text COLLATE "C")
       FROM unnest(oi."snapshot_cost_profile_version_ids") AS v)
 WHERE cardinality(oi."snapshot_cost_profile_version_ids") > 0;

-- The old column is the only record of a closed order's cost versions, so the
-- backfill is proven row by row before the column goes: the same version ids, and
-- quantity 1 on every pin. unnest of a NULL or empty array yields no row, so both
-- sides are '{}' there.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM "order_items" oi
     WHERE (SELECT COALESCE(array_agg(p->>'versionId' ORDER BY p->>'versionId' COLLATE "C"), '{}')
              FROM jsonb_array_elements(oi."snapshot_cost_pins") AS p)
           IS DISTINCT FROM
           (SELECT COALESCE(array_agg(v::text ORDER BY v::text COLLATE "C"), '{}')
              FROM unnest(oi."snapshot_cost_profile_version_ids") AS v)
        OR EXISTS (SELECT 1
                     FROM jsonb_array_elements(oi."snapshot_cost_pins") AS p
                    WHERE p->'quantity' IS DISTINCT FROM '1'::jsonb)
  ) THEN
    RAISE EXCEPTION 'snapshot_cost_pins backfill does not match snapshot_cost_profile_version_ids';
  END IF;
END $$;

ALTER TABLE "order_items" ADD CONSTRAINT "order_items_snapshot_cost_pins_array_check"
  CHECK (jsonb_typeof(snapshot_cost_pins) = 'array');

-- AlterTable
ALTER TABLE "order_items" DROP COLUMN "snapshot_cost_profile_version_ids";
