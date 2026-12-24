-- An extra expense is charged for every unit sold or once per order
-- (charge_basis, on the profile and on every version). Every existing row becomes
-- PER_UNIT, which is what it meant until now, so no order's cost changes.
--
-- Hand-edited from Prisma's output, which has no CHECK syntax. Prisma sends the
-- file as one multi-statement query, which Postgres runs as ONE transaction, so a
-- failure anywhere leaves nothing applied. No BEGIN/COMMIT on purpose: with them
-- `prisma migrate deploy` hides the message of a failed statement.

-- CreateEnum
CREATE TYPE "CostChargeBasis" AS ENUM ('PER_UNIT', 'PER_ORDER');

-- AlterEnum: a value added inside a transaction cannot be used in the same one, so
-- this file must not mention it again. No cutover row is inserted: a rule without a
-- row is not in force, and the row is written only at release.
ALTER TYPE "ProfitRule" ADD VALUE 'PER_ORDER_EXPENSE';

-- AlterTable
ALTER TABLE "cost_profiles" ADD COLUMN "charge_basis" "CostChargeBasis" NOT NULL DEFAULT 'PER_UNIT';

-- AlterTable
ALTER TABLE "cost_profile_versions" ADD COLUMN "charge_basis" "CostChargeBasis" NOT NULL DEFAULT 'PER_UNIT';

-- A purchase cost is always per unit. The CHECKs mirror
-- supabase/sql/check-constraints.sql, which apply-policies drops and re-adds.
ALTER TABLE "cost_profiles" ADD CONSTRAINT "cost_profiles_charge_basis_check"
  CHECK (type::text <> 'COGS' OR charge_basis::text = 'PER_UNIT');
ALTER TABLE "cost_profile_versions" ADD CONSTRAINT "cost_profile_versions_charge_basis_check"
  CHECK (type::text <> 'COGS' OR charge_basis::text = 'PER_UNIT');
