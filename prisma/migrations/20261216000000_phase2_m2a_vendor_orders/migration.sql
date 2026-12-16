-- Phase 2 Milestone 2a: first-party order slices, primary seller fill and forward job types.
-- Additive only (DR-037). The live M1 build ignores everything here.

-- DR-158: job types that Milestone 3 enqueues. They are added now so a worker rolled back
-- from M3 to M2 still has a handler for them. Never referenced again in this file
-- (PostgreSQL 55P04: a new enum value cannot be used in the transaction that adds it).
ALTER TYPE "commerce"."JobType" ADD VALUE IF NOT EXISTS 'VENDOR_PUSH_SEND';
ALTER TYPE "commerce"."JobType" ADD VALUE IF NOT EXISTS 'MEDIA_PUBLIC_SYNC_BATCH';
ALTER TYPE "commerce"."JobType" ADD VALUE IF NOT EXISTS 'VENDOR_ORDER_SLA_CHECK';
ALTER TYPE "commerce"."JobType" ADD VALUE IF NOT EXISTS 'VENDOR_PAYOUT_EXECUTE';

CREATE TYPE "commerce"."VendorOrderState" AS ENUM (
  'AWAITING_PAYMENT', 'PAID_PENDING_ACCEPT', 'ACCEPTED', 'READY_FOR_PICKUP', 'PICKED_UP',
  'IN_TRANSIT', 'DELIVERED', 'CANCELLED_BEFORE_PICKUP', 'ON_HOLD'
);

CREATE TABLE "commerce"."vendor_orders" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "order_id" UUID NOT NULL,
    "snapshot_revision" INTEGER NOT NULL,
    "seller_id" UUID NOT NULL,
    "seller_type" "commerce"."SellerType" NOT NULL,
    "slice_index" INTEGER NOT NULL,
    "reference" TEXT NOT NULL,
    "state" "commerce"."VendorOrderState" NOT NULL DEFAULT 'AWAITING_PAYMENT',
    "subtotal_rwf" BIGINT NOT NULL,
    "line_count" INTEGER NOT NULL,
    "sla_deadline_at" TIMESTAMPTZ(3),
    "accepted_at" TIMESTAMPTZ(3),
    "superseded_at" TIMESTAMPTZ(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vendor_orders_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "vendor_orders_order_id_fkey" FOREIGN KEY ("order_id")
      REFERENCES "commerce"."orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "vendor_orders_seller_id_fkey" FOREIGN KEY ("seller_id")
      REFERENCES "commerce"."sellers"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT vendor_orders_slice_index_positive CHECK (slice_index >= 1),
    CONSTRAINT vendor_orders_subtotal_nonnegative CHECK (subtotal_rwf >= 0),
    CONSTRAINT vendor_orders_line_count_positive CHECK (line_count >= 1),
    CONSTRAINT vendor_orders_revision_positive CHECK (snapshot_revision >= 1),
    CONSTRAINT vendor_orders_reference_format CHECK (
      reference ~ '^BB-[2-9A-HJKMNP-TV-Z]{4}-[2-9A-HJKMNP-TV-Z]{4}-R[1-9][0-9]*-[1-9][0-9]*$'
    ),
    CONSTRAINT vendor_orders_accepted_at CHECK (state <> 'ACCEPTED' OR accepted_at IS NOT NULL)
);

CREATE UNIQUE INDEX "vendor_orders_reference_key" ON "commerce"."vendor_orders"("reference");
CREATE UNIQUE INDEX "vendor_orders_order_id_snapshot_revision_seller_id_key"
  ON "commerce"."vendor_orders"("order_id", "snapshot_revision", "seller_id");
CREATE UNIQUE INDEX "vendor_orders_order_id_snapshot_revision_slice_index_key"
  ON "commerce"."vendor_orders"("order_id", "snapshot_revision", "slice_index");
CREATE INDEX "vendor_orders_seller_id_state_created_at_id_idx"
  ON "commerce"."vendor_orders"("seller_id", "state", "created_at" DESC, "id");
CREATE INDEX vendor_orders_sla_open_idx ON commerce.vendor_orders (sla_deadline_at, id)
  WHERE state IN ('PAID_PENDING_ACCEPT', 'ACCEPTED');

-- The live M1 build inserts orders without primary_seller_id. This keeps the column filled
-- in the window between this migration and the M2a deploy.
CREATE FUNCTION commerce.orders_fill_primary_seller() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.primary_seller_id := COALESCE(NEW.primary_seller_id, NEW.seller_id);
  RETURN NEW;
END;
$$;

CREATE TRIGGER orders_fill_primary_seller
  BEFORE INSERT ON commerce.orders
  FOR EACH ROW EXECUTE FUNCTION commerce.orders_fill_primary_seller();

-- Begin backfill
UPDATE commerce.orders SET primary_seller_id = seller_id WHERE primary_seller_id IS NULL;
-- End backfill

-- DR-009. Leave the schema owner's default privileges unchanged.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'beautybox_runtime') THEN
    GRANT SELECT, INSERT, UPDATE ON commerce.vendor_orders TO beautybox_runtime;
    REVOKE DELETE, TRUNCATE ON commerce.vendor_orders FROM beautybox_runtime;
  END IF;
END $$;
