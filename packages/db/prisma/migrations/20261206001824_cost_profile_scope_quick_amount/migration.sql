-- CreateEnum
CREATE TYPE "CostProfileScope" AS ENUM ('SHARED', 'LISTING_OWN');

-- DropIndex
DROP INDEX "cost_profiles_store_id_archived_at_idx";

-- AlterTable
ALTER TABLE "cost_profile_versions" ALTER COLUMN "name" DROP NOT NULL;

-- AlterTable
ALTER TABLE "cost_profiles" ADD COLUMN     "owner_variant_id" UUID,
ADD COLUMN     "scope" "CostProfileScope" NOT NULL DEFAULT 'SHARED',
ALTER COLUMN "name" DROP NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "cost_profiles_owner_variant_id_key" ON "cost_profiles"("owner_variant_id");

-- CreateIndex
CREATE INDEX "cost_profiles_store_id_scope_archived_at_idx" ON "cost_profiles"("store_id", "scope", "archived_at");

-- AddForeignKey
ALTER TABLE "cost_profiles" ADD CONSTRAINT "cost_profiles_owner_variant_id_fkey" FOREIGN KEY ("owner_variant_id") REFERENCES "product_variants"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Mirror of supabase/sql/check-constraints.sql (applied again by apply-policies,
-- which drops and re-adds it), so the shape holds from the moment the columns
-- exist. A SHARED profile has a name and no owner variant; a LISTING_OWN profile
-- (a quick amount) is always COGS. An own profile whose owner variant was deleted
-- (owner_variant_id set to NULL) stays valid. Every existing row is SHARED with a
-- name and no owner, so the add passes.
ALTER TABLE "cost_profiles" ADD CONSTRAINT "cost_profiles_scope_shape_check" CHECK ((scope = 'SHARED' AND name IS NOT NULL AND owner_variant_id IS NULL) OR (scope = 'LISTING_OWN' AND type::text = 'COGS'));
