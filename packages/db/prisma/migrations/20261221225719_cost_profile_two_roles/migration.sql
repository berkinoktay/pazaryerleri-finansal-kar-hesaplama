-- Cost profiles have two roles: COGS (the product cost) and OTHER (an extra
-- expense). PACKAGING, SHIPPING, SOFTWARE and MARKETING become OTHER, and their
-- profit line types (COST_PACKAGING, COST_SHIPPING, COST_SOFTWARE,
-- COST_MARKETING) become COST_OTHER: same catalog group, same amounts.
--
-- Hand-edited from Prisma's output. Prisma emits one transaction per enum and
-- converts with a plain "type"::text cast, which fails on every row of a retired
-- label. Here everything runs in ONE transaction and each USING clause maps the
-- retired labels with a CASE, so a failure anywhere leaves nothing applied.
BEGIN;

-- AlterEnum: CostProfileType
CREATE TYPE "CostProfileType_new" AS ENUM ('COGS', 'OTHER');
-- The scope shape check compares type::text. It is dropped before the
-- conversion and re-added after it; the text mirrors
-- supabase/sql/check-constraints.sql, which apply-policies re-applies as well.
ALTER TABLE "cost_profiles" DROP CONSTRAINT IF EXISTS "cost_profiles_scope_shape_check";
ALTER TABLE "cost_profiles" ALTER COLUMN "type" TYPE "CostProfileType_new"
  USING (CASE WHEN "type"::text = 'COGS' THEN 'COGS' ELSE 'OTHER' END)::"CostProfileType_new";
ALTER TABLE "cost_profile_versions" ALTER COLUMN "type" TYPE "CostProfileType_new"
  USING (CASE WHEN "type"::text = 'COGS' THEN 'COGS' ELSE 'OTHER' END)::"CostProfileType_new";
ALTER TYPE "CostProfileType" RENAME TO "CostProfileType_old";
ALTER TYPE "CostProfileType_new" RENAME TO "CostProfileType";
DROP TYPE "public"."CostProfileType_old";
ALTER TABLE "cost_profiles" ADD CONSTRAINT "cost_profiles_scope_shape_check"
  CHECK ((scope = 'SHARED' AND name IS NOT NULL AND owner_variant_id IS NULL)
         OR (scope = 'LISTING_OWN' AND type::text = 'COGS'));

-- AlterEnum: ProfitLineType
CREATE TYPE "ProfitLineType_new" AS ENUM ('SALE', 'MARKETPLACE_DISCOUNT_CONTRIBUTION', 'SALE_RETURN', 'COST_COGS', 'COST_OTHER', 'COST_RETURN', 'COMMISSION', 'COMMISSION_REFUND', 'SHIPPING', 'RETURN_SHIPPING', 'SERVICE_FEE', 'PAYMENT_SERVICE_FEE', 'INTERNATIONAL_SERVICE_FEE', 'INTERNATIONAL_OPERATION_FEE', 'PENALTY', 'ADJUSTMENT_INCOME', 'ADJUSTMENT_EXPENSE', 'STOPPAGE', 'STOPPAGE_REFUND', 'SELLER_ORDER_EXPENSE');
ALTER TABLE "profit_lines" ALTER COLUMN "type" TYPE "ProfitLineType_new"
  USING (CASE WHEN "type"::text IN ('COST_PACKAGING', 'COST_SHIPPING', 'COST_SOFTWARE', 'COST_MARKETING')
              THEN 'COST_OTHER' ELSE "type"::text END)::"ProfitLineType_new";
ALTER TYPE "ProfitLineType" RENAME TO "ProfitLineType_old";
ALTER TYPE "ProfitLineType_new" RENAME TO "ProfitLineType";
DROP TYPE "public"."ProfitLineType_old";

-- The retired labels also sit inside profit_lines.inputs: profileType (written by
-- the seller cost lines) and returnOf (written by the cost return lines). Nothing
-- reads them today; they are rewritten so no retired label remains anywhere.
-- updated_at has no database default, so the statements write it themselves.
UPDATE "profit_lines" SET "inputs" = jsonb_set("inputs", '{profileType}', '"OTHER"'::jsonb), "updated_at" = now()
  WHERE "inputs"->>'profileType' IN ('PACKAGING', 'SHIPPING', 'SOFTWARE', 'MARKETING');
UPDATE "profit_lines" SET "inputs" = jsonb_set("inputs", '{returnOf}', '"COST_OTHER"'::jsonb), "updated_at" = now()
  WHERE "inputs"->>'returnOf' IN ('COST_PACKAGING', 'COST_SHIPPING', 'COST_SOFTWARE', 'COST_MARKETING');

COMMIT;
