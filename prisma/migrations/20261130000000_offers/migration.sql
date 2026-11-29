-- Additive only; the build before this one keeps working against it (DR-037).

-- DR-073: real offers. A time-boxed percentage off one product; the checkout charges the
-- offer price while it is live. Staff create offers and can end them early (ended_at);
-- rows are never deleted, so a paid order's price can always be traced to its offer.
CREATE TABLE "commerce"."offers" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "product_id" UUID NOT NULL,
    "campaign" TEXT NOT NULL,
    "percent_off" INTEGER NOT NULL,
    "starts_at" TIMESTAMPTZ(3) NOT NULL,
    "ends_at" TIMESTAMPTZ(3) NOT NULL,
    "ended_at" TIMESTAMPTZ(3),
    "created_by" UUID,
    "data_origin" "commerce"."DataOrigin" NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "offers_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "offers_percent_off_check" CHECK ("percent_off" BETWEEN 1 AND 90),
    CONSTRAINT "offers_window_check" CHECK ("ends_at" > "starts_at"),
    CONSTRAINT "offers_campaign_check" CHECK (char_length("campaign") BETWEEN 1 AND 80)
);

CREATE INDEX "offers_product_id_starts_at_ends_at_idx" ON "commerce"."offers"("product_id", "starts_at", "ends_at");

ALTER TABLE "commerce"."offers" ADD CONSTRAINT "offers_product_id_fkey"
    FOREIGN KEY ("product_id") REFERENCES "commerce"."products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
