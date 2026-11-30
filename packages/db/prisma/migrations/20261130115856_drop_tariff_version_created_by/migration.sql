-- Owner decision Q1 (option B): the admin who entered a tariff version is recorded
-- only in admin_audit_logs. Nothing ever wrote created_by, so the drop loses no
-- data; refuse to run if a database says otherwise rather than discard it.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "shipping_tariff_versions" WHERE "created_by" IS NOT NULL)
     OR EXISTS (SELECT 1 FROM "micro_export_return_fee_tier_versions" WHERE "created_by" IS NOT NULL) THEN
    RAISE EXCEPTION 'a tariff version row has created_by set; move it to admin_audit_logs by hand before dropping the column';
  END IF;
END $$;

-- AlterTable
ALTER TABLE "micro_export_return_fee_tier_versions" DROP COLUMN "created_by";

-- AlterTable
ALTER TABLE "shipping_tariff_versions" DROP COLUMN "created_by";
