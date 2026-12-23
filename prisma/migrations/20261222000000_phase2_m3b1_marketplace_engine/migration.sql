-- Phase 2 Milestone 3b-1, Task 1: the marketplace engine schema.
-- The pilot visibility flag, bag and spread limits, the make-up of a multi-shop delivery fee,
-- the shopper's choice after a large cancellation, and two new tables: delivery_quote_legs and
-- fulfillment_stops. It also applies CONTRACT #2: an order may have more than one fulfillment.
--
-- Runs in one transaction (DR-037). Every new column is nullable or has a constant default, so
-- the live M3a build keeps inserting without them. That build already addresses a fulfillment by
-- (order_id, sequence = 1), which tests/integration/phase2-m0-fulfillment-compat.test.ts proves
-- without the index dropped below.

CREATE TYPE "commerce"."FulfillmentStopState" AS ENUM ('PENDING_PACK', 'READY_FOR_PICKUP', 'COLLECTED', 'CANCELLED');
CREATE TYPE "commerce"."ShopperChoiceState" AS ENUM ('PENDING', 'DELIVER_REMAINING', 'CANCEL_REST', 'AUTO_CANCELLED');

-- Acquire table locks up front with NOWAIT so an in-flight M3a guest or staff payment can never
-- form a lock cycle with ALTER TABLE or foreign-key validation. On contention, the migration
-- rolls back immediately with 55P03 and can be retried cleanly.
LOCK TABLE
  commerce.orders,
  commerce.vendor_orders,
  commerce.fulfillments,
  commerce.delivery_quotes,
  commerce.sellers,
  commerce.settings_versions
IN ACCESS EXCLUSIVE MODE NOWAIT;
LOCK TABLE commerce.dispatch_locations IN SHARE ROW EXCLUSIVE MODE NOWAIT;

-- The live tables are altered in the DR-011 lock order the running build also follows: orders,
-- vendor_orders, fulfillments, then sellers. A payment start updates its quote after its order
-- and slices, so delivery_quotes comes after them.

-- ---------------------------------------------------------------- orders

ALTER TABLE commerce.orders
  ADD COLUMN primary_delivery_rwf bigint,
  ADD COLUMN extra_stop_delivery_rwf bigint,
  ADD COLUMN extra_stop_rate_rwf_snapshot bigint,
  ADD COLUMN is_delivery_overridden boolean NOT NULL DEFAULT false,
  ADD COLUMN estimated_delivery_window text,
  ADD COLUMN complaint_payout_hold_active boolean NOT NULL DEFAULT false,
  ADD COLUMN shopper_choice_state "commerce"."ShopperChoiceState",
  ADD COLUMN shopper_choice_deadline_at timestamptz(3),
  ADD COLUMN shopper_choice_responded_at timestamptz(3),
  ADD CONSTRAINT orders_delivery_parts_nonnegative CHECK (
    primary_delivery_rwf >= 0 AND extra_stop_delivery_rwf >= 0 AND extra_stop_rate_rwf_snapshot >= 0
  );

-- ---------------------------------------------------------------- vendor_orders

ALTER TABLE commerce.vendor_orders
  ADD COLUMN sla_nudge_sent_at timestamptz(3),
  ADD COLUMN sla_alert_sent_at timestamptz(3),
  ADD COLUMN ready_for_pickup_at timestamptz(3),
  ADD COLUMN picked_up_at timestamptz(3),
  ADD COLUMN earnings_skipped_at timestamptz(3);

-- M2a's vendor_orders_sla_open_idx already indexes (sla_deadline_at, id)
-- WHERE state IN ('PAID_PENDING_ACCEPT', 'ACCEPTED'), so no duplicate index is added here.

-- ---------------------------------------------------------------- fulfillments (CONTRACT #2)

-- fulfillments_order_id_sequence_key stays: it keeps one row per sequence and serves reads by order.
ALTER TABLE commerce.fulfillments
  ADD COLUMN held_at_hub boolean NOT NULL DEFAULT false,
  ADD COLUMN split_reason text;
DROP INDEX IF EXISTS commerce.fulfillments_order_id_key;

-- ---------------------------------------------------------------- delivery_quotes

ALTER TABLE commerce.delivery_quotes
  ADD COLUMN primary_band_fee_rwf bigint,
  ADD COLUMN extra_stop_fee_rwf bigint,
  ADD COLUMN extra_stop_rate_rwf bigint,
  ADD CONSTRAINT delivery_quotes_parts_nonnegative CHECK (
    primary_band_fee_rwf >= 0 AND extra_stop_fee_rwf >= 0 AND extra_stop_rate_rwf >= 0
  );

-- ---------------------------------------------------------------- sellers, settings_versions

-- The pilot gate: a third-party shop stays hidden until an ADMIN makes it visible. First-party
-- shops ignore the flag, so BeautyBOX Official needs no backfill.
ALTER TABLE commerce.sellers
  ADD COLUMN visible_to_shoppers boolean NOT NULL DEFAULT false;

ALTER TABLE commerce.settings_versions
  ADD COLUMN max_inter_vendor_spread_km integer NOT NULL DEFAULT 12,
  ADD COLUMN max_bag_total_units integer NOT NULL DEFAULT 20,
  ADD COLUMN max_bag_bulky_items integer NOT NULL DEFAULT 2,
  ADD CONSTRAINT settings_max_inter_vendor_spread_km_range CHECK (max_inter_vendor_spread_km BETWEEN 1 AND 50),
  ADD CONSTRAINT settings_max_bag_total_units_range CHECK (max_bag_total_units BETWEEN 1 AND 200),
  ADD CONSTRAINT settings_max_bag_bulky_items_range CHECK (max_bag_bulky_items BETWEEN 0 AND 20);

-- ---------------------------------------------------------------- delivery_quote_legs

-- One seller's pickup leg of a quote: the origin it was measured from and that leg's own band fee.
CREATE TABLE commerce.delivery_quote_legs (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  quote_id uuid NOT NULL,
  seller_id uuid NOT NULL,
  origin_location_id uuid NOT NULL,
  origin_version integer NOT NULL,
  origin_lat numeric(9, 6) NOT NULL,
  origin_lng numeric(9, 6) NOT NULL,
  distance_metres integer,
  leg_band_fee_rwf bigint NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT delivery_quote_legs_pkey PRIMARY KEY (id),
  CONSTRAINT delivery_quote_legs_quote_id_fkey FOREIGN KEY (quote_id)
    REFERENCES commerce.delivery_quotes (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT delivery_quote_legs_seller_id_fkey FOREIGN KEY (seller_id)
    REFERENCES commerce.sellers (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT delivery_quote_legs_origin_location_id_fkey FOREIGN KEY (origin_location_id)
    REFERENCES commerce.dispatch_locations (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT delivery_quote_legs_distance_nonnegative CHECK (distance_metres >= 0),
  CONSTRAINT delivery_quote_legs_fee_nonnegative CHECK (leg_band_fee_rwf >= 0)
);
CREATE UNIQUE INDEX delivery_quote_legs_quote_id_seller_id_key ON commerce.delivery_quote_legs (quote_id, seller_id);

-- A quote leg's origin location must belong to its seller.
CREATE FUNCTION commerce.delivery_quote_legs_tenant_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  loc_seller uuid;
BEGIN
  SELECT seller_id INTO loc_seller FROM commerce.dispatch_locations WHERE id = NEW.origin_location_id;
  -- Missing parents are rejected by the foreign keys.
  IF loc_seller <> NEW.seller_id THEN
    RAISE EXCEPTION 'A delivery quote leg origin location must belong to its seller' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER delivery_quote_legs_tenant_guard
  BEFORE INSERT OR UPDATE OF seller_id, origin_location_id ON commerce.delivery_quote_legs
  FOR EACH ROW EXECUTE FUNCTION commerce.delivery_quote_legs_tenant_guard();

-- ---------------------------------------------------------------- fulfillment_stops

-- One shop pickup on a rider trip. The rider's 4-digit code is kept as a keyed hash, with an
-- encrypted copy that is cleared once the stop is collected. Five wrong guesses lock it.
CREATE TABLE commerce.fulfillment_stops (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL,
  fulfillment_id uuid NOT NULL,
  vendor_order_id uuid NOT NULL,
  sequence integer NOT NULL,
  state "commerce"."FulfillmentStopState" NOT NULL DEFAULT 'PENDING_PACK',
  pickup_code_hash text,
  pickup_code_encrypted text,
  pickup_code_attempts integer NOT NULL DEFAULT 0,
  pickup_code_locked_at timestamptz(3),
  ready_at timestamptz(3),
  collected_at timestamptz(3),
  collected_by_actor_type "commerce"."ActorType",
  collected_by_actor_id text,
  override_reason text,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT fulfillment_stops_pkey PRIMARY KEY (id),
  CONSTRAINT fulfillment_stops_order_id_fkey FOREIGN KEY (order_id)
    REFERENCES commerce.orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT fulfillment_stops_fulfillment_id_fkey FOREIGN KEY (fulfillment_id)
    REFERENCES commerce.fulfillments (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT fulfillment_stops_vendor_order_id_fkey FOREIGN KEY (vendor_order_id)
    REFERENCES commerce.vendor_orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT fulfillment_stops_sequence_positive CHECK (sequence >= 1),
  CONSTRAINT fulfillment_stops_pickup_code_attempts_range CHECK (pickup_code_attempts BETWEEN 0 AND 5)
);
CREATE UNIQUE INDEX fulfillment_stops_fulfillment_id_sequence_key ON commerce.fulfillment_stops (fulfillment_id, sequence);
CREATE UNIQUE INDEX fulfillment_stops_one_active_per_vendor_order ON commerce.fulfillment_stops (vendor_order_id)
  WHERE state <> 'CANCELLED';
-- Every command locks an order's stops in ascending id order (DR-011).
CREATE INDEX fulfillment_stops_order_id_id_idx ON commerce.fulfillment_stops (order_id, id);

-- Also on update: a split moves a stop to another trip of the same order.
CREATE FUNCTION commerce.fulfillment_stops_tenant_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  trip_order uuid;
  slice_order uuid;
BEGIN
  SELECT order_id INTO trip_order FROM commerce.fulfillments WHERE id = NEW.fulfillment_id;
  SELECT order_id INTO slice_order FROM commerce.vendor_orders WHERE id = NEW.vendor_order_id;
  -- Missing parents are rejected by the foreign keys.
  IF trip_order <> NEW.order_id OR slice_order <> NEW.order_id THEN
    RAISE EXCEPTION 'A stop, its fulfillment and its vendor order must belong to the same order' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER fulfillment_stops_tenant_guard
  BEFORE INSERT OR UPDATE OF order_id, fulfillment_id, vendor_order_id ON commerce.fulfillment_stops
  FOR EACH ROW EXECUTE FUNCTION commerce.fulfillment_stops_tenant_guard();

-- ---------------------------------------------------------------- runtime privileges (DR-009)

-- Leave the schema owner's default privileges unchanged.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'beautybox_runtime') THEN
    GRANT SELECT, INSERT, UPDATE ON commerce.delivery_quote_legs, commerce.fulfillment_stops TO beautybox_runtime;
    REVOKE DELETE, TRUNCATE ON commerce.delivery_quote_legs, commerce.fulfillment_stops FROM beautybox_runtime;
  END IF;
END $$;
