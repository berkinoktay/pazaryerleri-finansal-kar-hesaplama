-- CreateEnum
CREATE TYPE "ProfitRule" AS ENUM ('PURCHASE_COST_REQUIRED');

-- CreateTable
CREATE TABLE "profit_rule_cutovers" (
    "rule" "ProfitRule" NOT NULL,
    "effective_from" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "profit_rule_cutovers_pkey" PRIMARY KEY ("rule")
);

-- Close the table to the client roles until apply-policies adds the read policy:
-- RLS with no policy denies every row. `prisma migrate deploy` and
-- `pnpm db:apply-policies` are separate steps (same reasoning as
-- 20261129201610_platform_admin_and_audit_log). No row is inserted here: a rule
-- without a row is not in force, and the row is written only at release.
ALTER TABLE "profit_rule_cutovers" ENABLE ROW LEVEL SECURITY;
