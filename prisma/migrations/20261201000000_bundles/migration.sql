-- Additive for the build before this one (DR-037): it never writes a bundle saving, so its
-- order lines keep line_total = unit price × quantity, which the new check still accepts.

-- DR-075: bundles. A set of products sold together for less while live; staff create bundles
-- and can end them early (ended_at). Rows are never deleted, so a paid order's saving can
-- always be traced to its bundle.
CREATE TABLE "commerce"."bundles" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" TEXT NOT NULL,
    "percent_off" INTEGER NOT NULL,
    "starts_at" TIMESTAMPTZ(3) NOT NULL,
    "ends_at" TIMESTAMPTZ(3),
    "ended_at" TIMESTAMPTZ(3),
    "created_by" UUID,
    "data_origin" "commerce"."DataOrigin" NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bundles_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "bundles_percent_off_check" CHECK ("percent_off" BETWEEN 1 AND 90),
    CONSTRAINT "bundles_window_check" CHECK ("ends_at" IS NULL OR "ends_at" > "starts_at"),
    CONSTRAINT "bundles_name_check" CHECK (char_length("name") BETWEEN 1 AND 80)
);

CREATE TABLE "commerce"."bundle_items" (
    "bundle_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "bundle_items_pkey" PRIMARY KEY ("bundle_id", "product_id"),
    CONSTRAINT "bundle_items_position_check" CHECK ("position" BETWEEN 0 AND 9)
);

CREATE INDEX "bundle_items_product_id_idx" ON "commerce"."bundle_items"("product_id");

ALTER TABLE "commerce"."bundle_items" ADD CONSTRAINT "bundle_items_bundle_id_fkey"
    FOREIGN KEY ("bundle_id") REFERENCES "commerce"."bundles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "commerce"."bundle_items" ADD CONSTRAINT "bundle_items_product_id_fkey"
    FOREIGN KEY ("product_id") REFERENCES "commerce"."products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- An order line may carry a bundle saving; its total is the unit price × quantity less it.
ALTER TABLE "commerce"."order_lines" ADD COLUMN "bundle_saving_rwf" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "commerce"."order_lines" DROP CONSTRAINT order_lines_total;
ALTER TABLE "commerce"."order_lines"
  ADD CONSTRAINT order_lines_total CHECK (
    bundle_saving_rwf >= 0
    AND bundle_saving_rwf < unit_price_rwf * quantity
    AND line_total_rwf = unit_price_rwf * quantity - bundle_saving_rwf
  );
