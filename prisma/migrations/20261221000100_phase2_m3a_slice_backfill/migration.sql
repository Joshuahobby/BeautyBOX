-- Phase 2 Milestone 3a, Task 3: seller slices for every past order revision, and a deferred
-- check so an order revision can never lack its slices again.
--
-- Additive only (DR-037). The live M2c build writes every order line and its slices in one
-- transaction (startPayment, writeRevisionSlices), so the deferred check below refuses only rows
-- that build never writes. No CONCURRENTLY; one transaction under hosted:migrate. Runs after
-- 20261221000000_phase2_m3a_financial_core: the slices inserted here take their commission from
-- its vendor_orders_fill_commission trigger (first-party shop: 0 bps).

-- DR-156 state mapping, as syncFirstPartySlices applies it to a current slice:
--   AWAITING_PAYMENT -> AWAITING_PAYMENT     PAID, PREPARING -> ACCEPTED
--   ON_HOLD -> ON_HOLD     DISPATCHED -> IN_TRANSIT     DELIVERED -> DELIVERED
--   CANCELLED -> CANCELLED_BEFORE_PICKUP
-- A slice past acceptance (ACCEPTED, IN_TRANSIT, DELIVERED) gets accepted_at = paid_at, or the
-- backfill time when an old order has no paid_at, so M2a's vendor_orders_accepted_at check holds.
-- A revision that is no longer the order's current one gets AWAITING_PAYMENT and is marked
-- superseded now, as writeRevisionSlices does for the revisions it replaces; so is a slice of an
-- older revision that is still live.
--
-- Re-runnable: the INSERT only adds slices for a revision that has none, and the UPDATE only
-- touches slices of an older revision that are not yet superseded. Written as plain
-- statements so the integration test can replay exactly this text.

-- Begin slice backfill
DO $$
BEGIN
  -- Every slice that can be written below belongs to the shop's own seller (0 bps). A third-party
  -- line cannot be given a commission here, so the migration stops and the slice is filled by hand.
  IF EXISTS (
    SELECT 1
      FROM commerce.order_lines ol
      JOIN commerce.variants v ON v.id = ol.variant_id
      JOIN commerce.products p ON p.id = v.product_id
      JOIN commerce.sellers s ON s.id = p.seller_id
     WHERE s.type = 'THIRD_PARTY'
       AND NOT EXISTS (
         SELECT 1 FROM commerce.vendor_orders vo
          WHERE vo.order_id = ol.order_id AND vo.snapshot_revision = ol.snapshot_revision)
  ) THEN
    RAISE EXCEPTION 'An order revision without slices has a line of a third-party seller; stop and slice it by hand';
  END IF;
END $$;

INSERT INTO commerce.vendor_orders
  (order_id, snapshot_revision, seller_id, seller_type, slice_index, reference, state,
   subtotal_rwf, line_count, accepted_at, superseded_at)
SELECT g.order_id,
       g.snapshot_revision,
       g.seller_id,
       s.type,
       -- The order's own seller is slice 1, the others follow by seller id (planSlices).
       row_number() OVER (
         PARTITION BY g.order_id, g.snapshot_revision
         ORDER BY (g.seller_id <> o.seller_id), g.seller_id
       )::int,
       o.reference || '-R' || g.snapshot_revision || '-' || row_number() OVER (
         PARTITION BY g.order_id, g.snapshot_revision
         ORDER BY (g.seller_id <> o.seller_id), g.seller_id
       ),
       CASE WHEN g.snapshot_revision < o.snapshot_revision THEN 'AWAITING_PAYMENT'::commerce."VendorOrderState"
            ELSE CASE o.state
              WHEN 'AWAITING_PAYMENT' THEN 'AWAITING_PAYMENT'
              WHEN 'PAID' THEN 'ACCEPTED'
              WHEN 'PREPARING' THEN 'ACCEPTED'
              WHEN 'ON_HOLD' THEN 'ON_HOLD'
              WHEN 'DISPATCHED' THEN 'IN_TRANSIT'
              WHEN 'DELIVERED' THEN 'DELIVERED'
              WHEN 'CANCELLED' THEN 'CANCELLED_BEFORE_PICKUP'
            END::commerce."VendorOrderState"
       END,
       g.subtotal_rwf,
       g.line_count,
       CASE WHEN g.snapshot_revision = o.snapshot_revision AND o.state IN ('PAID', 'PREPARING', 'DISPATCHED', 'DELIVERED')
            THEN COALESCE(o.paid_at, now()) END,
       CASE WHEN g.snapshot_revision < o.snapshot_revision THEN now() END
  FROM (
    SELECT ol.order_id, ol.snapshot_revision, p.seller_id,
           SUM(ol.line_total_rwf)::bigint AS subtotal_rwf, COUNT(*)::int AS line_count
      FROM commerce.order_lines ol
      JOIN commerce.variants v ON v.id = ol.variant_id
      JOIN commerce.products p ON p.id = v.product_id
     GROUP BY ol.order_id, ol.snapshot_revision, p.seller_id
  ) g
  JOIN commerce.orders o ON o.id = g.order_id
  JOIN commerce.sellers s ON s.id = g.seller_id
 WHERE NOT EXISTS (
         SELECT 1 FROM commerce.vendor_orders vo
          WHERE vo.order_id = g.order_id AND vo.snapshot_revision = g.snapshot_revision);

-- A live slice of a revision the order has moved past is superseded, as writeRevisionSlices does.
UPDATE commerce.vendor_orders vo
   SET superseded_at = now(), version = vo.version + 1
  FROM commerce.orders o
 WHERE o.id = vo.order_id
   AND vo.snapshot_revision < o.snapshot_revision
   AND vo.superseded_at IS NULL;
-- End slice backfill

-- A revision's order lines must have their seller's slice by the end of the transaction that wrote
-- them. Deferred, because the checkout writes the lines first and the slices after them.
CREATE FUNCTION commerce.order_lines_require_slice() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM commerce.variants v
      JOIN commerce.products p ON p.id = v.product_id
      JOIN commerce.vendor_orders vo ON vo.seller_id = p.seller_id
     WHERE v.id = NEW.variant_id
       AND vo.order_id = NEW.order_id
       AND vo.snapshot_revision = NEW.snapshot_revision
  ) THEN
    RAISE EXCEPTION 'Order line % of revision % has no vendor order slice for its seller', NEW.id, NEW.snapshot_revision
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER order_lines_have_slice
  AFTER INSERT ON commerce.order_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION commerce.order_lines_require_slice();
