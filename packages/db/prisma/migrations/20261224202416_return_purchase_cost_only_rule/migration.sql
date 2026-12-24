-- AlterEnum: a value added inside a transaction cannot be used in the same one, so
-- this file must not mention it again. No cutover row is inserted: a rule without a
-- row is not in force, and the row is written only at release.
ALTER TYPE "ProfitRule" ADD VALUE 'RETURN_PURCHASE_COST_ONLY';
