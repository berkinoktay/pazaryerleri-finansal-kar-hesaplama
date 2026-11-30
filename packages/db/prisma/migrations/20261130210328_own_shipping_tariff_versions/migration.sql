-- The seller's own shipping tariff becomes versioned (A project PR-6a): every
-- change writes a new own_shipping_tariff_versions row and a full copy of its
-- own_shipping_tariff_rows, so an order can later be priced from the version in
-- force at the end of its business day. The unversioned own_shipping_tariffs
-- table is dropped. Nothing ever wrote it (there was no upload path), so the
-- drop loses no data; refuse to run if a database says otherwise rather than
-- discard a seller's tariff.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "own_shipping_tariffs") THEN
    RAISE EXCEPTION 'own_shipping_tariffs has rows; move them into own_shipping_tariff_versions / own_shipping_tariff_rows by hand before dropping the table';
  END IF;
END $$;

-- DropForeignKey
ALTER TABLE "own_shipping_tariffs" DROP CONSTRAINT "own_shipping_tariffs_store_id_fkey";

-- DropTable
DROP TABLE "own_shipping_tariffs";

-- CreateTable
CREATE TABLE "own_shipping_tariff_versions" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "store_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "title" TEXT,
    "effective_from" TIMESTAMP(3) NOT NULL DEFAULT timezone('utc'::text, now()),
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "own_shipping_tariff_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "own_shipping_tariff_rows" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "store_id" UUID NOT NULL,
    "version_id" UUID NOT NULL,
    "desi" INTEGER NOT NULL,
    "price_net" DECIMAL(10,2) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "own_shipping_tariff_rows_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "own_shipping_tariff_versions_organization_id_idx" ON "own_shipping_tariff_versions"("organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "own_shipping_tariff_versions_store_id_version_key" ON "own_shipping_tariff_versions"("store_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "own_shipping_tariff_versions_id_organization_id_store_id_key" ON "own_shipping_tariff_versions"("id", "organization_id", "store_id");

-- CreateIndex
CREATE INDEX "own_shipping_tariff_rows_organization_id_idx" ON "own_shipping_tariff_rows"("organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "own_shipping_tariff_rows_version_id_desi_key" ON "own_shipping_tariff_rows"("version_id", "desi");

-- AddForeignKey
ALTER TABLE "own_shipping_tariff_versions" ADD CONSTRAINT "own_shipping_tariff_versions_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "own_shipping_tariff_rows" ADD CONSTRAINT "own_shipping_tariff_rows_version_id_organization_id_store__fkey" FOREIGN KEY ("version_id", "organization_id", "store_id") REFERENCES "own_shipping_tariff_versions"("id", "organization_id", "store_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Close both tables to the client roles until apply-policies adds the read
-- policies: RLS with no policy denies every row. `prisma migrate deploy` and
-- `pnpm db:apply-policies` are separate steps (same reasoning as
-- 20261129201610_platform_admin_and_audit_log).
ALTER TABLE "own_shipping_tariff_versions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "own_shipping_tariff_rows" ENABLE ROW LEVEL SECURITY;

-- Mirror of supabase/sql/check-constraints.sql (applied again by apply-policies,
-- which drops and re-adds them), so the bounds hold from the moment the tables
-- exist. A desi tier is at least 1; a net price is never negative.
ALTER TABLE "own_shipping_tariff_rows" ADD CONSTRAINT "own_shipping_tariff_rows_desi_positive_check" CHECK (desi >= 1);

ALTER TABLE "own_shipping_tariff_rows" ADD CONSTRAINT "own_shipping_tariff_rows_price_net_nonneg_check" CHECK (price_net >= 0);
