-- A computed result can be far larger than any one input: a cost amount times a link
-- quantity times an ordered quantity, or that cost as a percent of a tiny sale. Only the
-- precision grows and the scale stays, so every stored value is already valid: Postgres
-- updates the catalog only and does not rewrite the tables or rebuild an index.

-- AlterTable
ALTER TABLE "order_profit_statements" ALTER COLUMN "sale_gross" SET DATA TYPE DECIMAL(24,2),
ALTER COLUMN "cost_gross" SET DATA TYPE DECIMAL(24,2),
ALTER COLUMN "vat_output" SET DATA TYPE DECIMAL(24,2),
ALTER COLUMN "vat_input" SET DATA TYPE DECIMAL(24,2),
ALTER COLUMN "vat_net" SET DATA TYPE DECIMAL(24,2),
ALTER COLUMN "vat_effective" SET DATA TYPE DECIMAL(24,2),
ALTER COLUMN "stoppage_gross" SET DATA TYPE DECIMAL(24,2),
ALTER COLUMN "net_profit" SET DATA TYPE DECIMAL(24,2),
ALTER COLUMN "sale_margin_pct" SET DATA TYPE DECIMAL(30,4),
ALTER COLUMN "cost_markup_pct" SET DATA TYPE DECIMAL(30,4);

-- AlterTable
ALTER TABLE "profit_line_allocations" ALTER COLUMN "amount_gross" SET DATA TYPE DECIMAL(24,2),
ALTER COLUMN "amount_vat" SET DATA TYPE DECIMAL(24,2);

-- AlterTable
ALTER TABLE "profit_lines" ALTER COLUMN "amount_gross" SET DATA TYPE DECIMAL(24,2),
ALTER COLUMN "amount_vat" SET DATA TYPE DECIMAL(24,2);
