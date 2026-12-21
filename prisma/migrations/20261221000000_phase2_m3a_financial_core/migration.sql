-- Phase 2 Milestone 3a, Task 1: the financial core schema.
-- Commission and hold columns on vendor_orders, effective delivery on orders, two seller
-- settings, and six new tables: refund_obligations, refund_allocations, return_records,
-- return_lines, vendor_ledger_entries and vendor_payouts.
--
-- Additive only (DR-037). The live M2c build keeps inserting vendor_orders without the
-- commission columns and orders without effective_delivery_rwf: BEFORE INSERT triggers fill
-- them. Every new trigger refuses only rows the M2c build never writes. No CONCURRENTLY; the
-- one index on a populated table is on refund_cases, which is small.
-- DR-043: commerce.enforce_refund_budget() is not changed here.

-- DR-158: values that M3b enqueues or M3a writes. Added now so a build rolled back to M2c
-- still accepts them. Never referenced again in this file (PostgreSQL 55P04: a new enum
-- value cannot be used in the transaction that adds it).
ALTER TYPE "commerce"."RefundCaseSource" ADD VALUE IF NOT EXISTS 'PARTIAL_CANCEL';
ALTER TYPE "commerce"."RefundCaseSource" ADD VALUE IF NOT EXISTS 'RETURN';
ALTER TYPE "commerce"."JobType" ADD VALUE IF NOT EXISTS 'ORDER_CHOICE_DEADLINE';
ALTER TYPE "commerce"."JobType" ADD VALUE IF NOT EXISTS 'VENDOR_PAYOUT_BATCH';

CREATE TYPE "commerce"."RefundObligationSource" AS ENUM (
  'PARTIAL_CANCEL', 'FULL_CANCEL', 'RETURN', 'OVERPAYMENT', 'MISMATCH', 'GOODWILL', 'SHORTFALL_PLATFORM'
);
CREATE TYPE "commerce"."ReturnReason" AS ENUM ('CHANGE_OF_MIND', 'FAULTY', 'DAMAGED', 'WRONG_ITEM', 'EXPIRED');
CREATE TYPE "commerce"."ReturnDisposition" AS ENUM ('RESTOCK', 'RETURN_TO_SELLER', 'WRITE_OFF');
CREATE TYPE "commerce"."LedgerEntryType" AS ENUM (
  'EARNING', 'RETURN_CLAWBACK', 'RETURN_COLLECTION_FEE', 'RETURN_DELIVERY_REFUND',
  'PAYOUT_DEBIT', 'PAYOUT_REVERSAL', 'MANUAL_ADJUSTMENT'
);
CREATE TYPE "commerce"."PayoutState" AS ENUM ('DRAFT', 'PROCESSING', 'PAID', 'NEEDS_REVIEW', 'FAILED', 'CANCELLED');
CREATE TYPE "commerce"."PayoutAdapter" AS ENUM ('MANUAL_FINANCE', 'PAWAPAY_PAYOUT');

-- The live tables are altered in the DR-011 lock order the running build also follows: orders,
-- then vendor_orders, then sellers. Altering them in another order could deadlock with a live
-- payment start that holds an order and waits on its slices.

-- ---------------------------------------------------------------- orders

-- What the shopper still owes for delivery after slice cancellations. Only the slice-cancel
-- command (Task 7) sets it below delivery_rwf.
ALTER TABLE commerce.orders
  ADD COLUMN effective_delivery_rwf bigint,
  ADD CONSTRAINT orders_effective_delivery_bounds CHECK (effective_delivery_rwf BETWEEN 0 AND delivery_rwf);

-- DR-037. The M2c build neither sets nor knows effective_delivery_rwf, and it rewrites
-- delivery_rwf on an unpaid order (a staff fee override, and a new payment attempt after a
-- verified failure). So an insert without a value takes delivery_rwf, and an update that changes
-- delivery_rwf without itself changing effective_delivery_rwf moves the effective fee with it.
-- An update that sets effective_delivery_rwf explicitly keeps that value.
CREATE FUNCTION commerce.orders_fill_effective_delivery() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.effective_delivery_rwf := COALESCE(NEW.effective_delivery_rwf, NEW.delivery_rwf);
  ELSIF NEW.delivery_rwf IS DISTINCT FROM OLD.delivery_rwf
    AND NEW.effective_delivery_rwf IS NOT DISTINCT FROM OLD.effective_delivery_rwf THEN
    NEW.effective_delivery_rwf := NEW.delivery_rwf;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER orders_fill_effective_delivery
  BEFORE INSERT OR UPDATE OF delivery_rwf ON commerce.orders
  FOR EACH ROW EXECUTE FUNCTION commerce.orders_fill_effective_delivery();

-- Begin delivery backfill
UPDATE commerce.orders SET effective_delivery_rwf = delivery_rwf WHERE effective_delivery_rwf IS NULL;
-- End delivery backfill

-- ---------------------------------------------------------------- vendor_orders

-- The commission columns are nullable so the M2c build's inserts stay valid; the fill trigger
-- below sets all four together, and the backfill fills the rows that exist today.
ALTER TABLE commerce.vendor_orders
  ADD COLUMN commission_bps integer,
  ADD COLUMN commission_rwf bigint,
  ADD COLUMN vendor_net_rwf bigint,
  ADD COLUMN commission_rule text,
  ADD COLUMN leg_delivery_rwf bigint,
  ADD COLUMN delivered_confirmed_at timestamptz(3),
  ADD COLUMN payout_hold_hours_snapshot integer,
  ADD COLUMN cancelled_at timestamptz(3),
  ADD COLUMN cancellation_reason text,
  ADD CONSTRAINT vendor_orders_commission_bps_range CHECK (commission_bps BETWEEN 0 AND 5000),
  ADD CONSTRAINT vendor_orders_commission_complete CHECK (
    (commission_bps IS NULL) = (commission_rwf IS NULL)
    AND (commission_rwf IS NULL) = (vendor_net_rwf IS NULL)
    AND (vendor_net_rwf IS NULL) = (commission_rule IS NULL)
  ),
  ADD CONSTRAINT vendor_orders_commission_formula CHECK (
    commission_rule <> 'LR1' OR commission_rwf = (subtotal_rwf * commission_bps + 5000) / 10000
  ),
  ADD CONSTRAINT vendor_orders_commission_sums_to_subtotal CHECK (commission_rwf + vendor_net_rwf = subtotal_rwf),
  ADD CONSTRAINT vendor_orders_leg_delivery_nonnegative CHECK (leg_delivery_rwf >= 0),
  ADD CONSTRAINT vendor_orders_payout_hold_hours_range CHECK (payout_hold_hours_snapshot BETWEEN 0 AND 720);

-- DR-037. The M2c build inserts slices without commission. An explicit commission_bps is kept,
-- and the CHECKs above then require the other three columns to agree with it.
CREATE FUNCTION commerce.vendor_orders_fill_commission() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  kind commerce."SellerType";
  override_bps integer;
  bps integer;
BEGIN
  IF NEW.commission_bps IS NOT NULL THEN
    RETURN NEW;
  END IF;
  SELECT type, commission_bps_override INTO kind, override_bps FROM commerce.sellers WHERE id = NEW.seller_id;
  -- A missing seller is rejected by the foreign key.
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  IF kind = 'FIRST_PARTY' THEN
    bps := 0;
  ELSE
    bps := override_bps;
    IF bps IS NULL THEN
      SELECT default_commission_bps INTO bps FROM commerce.settings_versions ORDER BY version DESC LIMIT 1;
    END IF;
    IF bps IS NULL THEN
      RAISE EXCEPTION 'No commission for third-party seller %: no override and no settings version', NEW.seller_id
        USING ERRCODE = '23514';
    END IF;
  END IF;
  NEW.commission_bps := bps;
  NEW.commission_rwf := (NEW.subtotal_rwf * bps + 5000) / 10000;
  NEW.vendor_net_rwf := NEW.subtotal_rwf - NEW.commission_rwf;
  NEW.commission_rule := 'LR1';
  RETURN NEW;
END;
$$;

CREATE TRIGGER vendor_orders_fill_commission
  BEFORE INSERT ON commerce.vendor_orders
  FOR EACH ROW EXECUTE FUNCTION commerce.vendor_orders_fill_commission();

-- R2. Every slice that exists today belongs to the first-party shop: 0 bps, so the seller net is
-- the whole subtotal. A third-party slice cannot be filled with 0, so the migration stops.
-- Begin commission backfill
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM commerce.vendor_orders v
    JOIN commerce.sellers s ON s.id = v.seller_id
    WHERE v.commission_bps IS NULL AND s.type = 'THIRD_PARTY'
  ) THEN
    RAISE EXCEPTION 'A vendor order without commission belongs to a third-party seller; stop and fill it by hand';
  END IF;
END $$;
UPDATE commerce.vendor_orders v
   SET commission_bps = 0, commission_rwf = 0, vendor_net_rwf = v.subtotal_rwf, commission_rule = 'LR1'
  FROM commerce.sellers s
 WHERE s.id = v.seller_id AND s.type = 'FIRST_PARTY' AND v.commission_bps IS NULL;
-- End commission backfill

-- ---------------------------------------------------------------- sellers

-- "Faster payout" (DR-171). negative_balance_since is set while the seller owes BeautyBOX money.
ALTER TABLE commerce.sellers
  ADD COLUMN fast_payout_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN negative_balance_since timestamptz(3);

-- ---------------------------------------------------------------- refund_cases

-- Begin open-case guard
DO $$
BEGIN
  LOCK TABLE commerce.refund_cases IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (
    SELECT receipt_id FROM commerce.refund_cases
    WHERE state = 'OPEN' AND receipt_id IS NOT NULL
    GROUP BY receipt_id HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'A payment receipt has more than one open refund case; close or merge them first';
  END IF;
END $$;
-- End open-case guard
CREATE UNIQUE INDEX refund_cases_one_open_per_receipt ON commerce.refund_cases (receipt_id) WHERE state = 'OPEN';

-- ---------------------------------------------------------------- return_records, return_lines

-- One staff-recorded return. Append-only: a recorded return is never edited or deleted. Its units
-- stay returned, so a mistake is corrected with a ledger adjustment, not by recording them again.
CREATE TABLE commerce.return_records (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL,
  receipt_id uuid NOT NULL,
  reason "commerce"."ReturnReason" NOT NULL,
  sealed_attested boolean NOT NULL,
  disposition "commerce"."ReturnDisposition" NOT NULL,
  collection_fee_rwf bigint NOT NULL,
  delivery_refund_rwf bigint NOT NULL DEFAULT 0,
  refund_rwf bigint NOT NULL,
  outside_window_reason text,
  recorded_by_staff_id uuid NOT NULL,
  idempotency_key text NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT return_records_pkey PRIMARY KEY (id),
  CONSTRAINT return_records_order_id_fkey FOREIGN KEY (order_id)
    REFERENCES commerce.orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT return_records_receipt_id_fkey FOREIGN KEY (receipt_id)
    REFERENCES commerce.payment_receipts (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT return_records_collection_fee_nonnegative CHECK (collection_fee_rwf >= 0),
  CONSTRAINT return_records_delivery_refund_nonnegative CHECK (delivery_refund_rwf >= 0),
  CONSTRAINT return_records_refund_nonnegative CHECK (refund_rwf >= 0)
);
CREATE UNIQUE INDEX return_records_idempotency_key_key ON commerce.return_records (idempotency_key);
CREATE INDEX return_records_order_id_idx ON commerce.return_records (order_id);

-- Units of an order line are numbered 1..quantity. A return takes a contiguous range of them,
-- and no unit is returned twice.
CREATE TABLE commerce.return_lines (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  return_record_id uuid NOT NULL,
  order_line_id uuid NOT NULL,
  vendor_order_id uuid NOT NULL,
  quantity integer NOT NULL,
  first_unit integer NOT NULL,
  last_unit integer NOT NULL,
  net_rwf bigint NOT NULL,
  commission_rwf bigint NOT NULL,

  CONSTRAINT return_lines_pkey PRIMARY KEY (id),
  CONSTRAINT return_lines_return_record_id_fkey FOREIGN KEY (return_record_id)
    REFERENCES commerce.return_records (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT return_lines_order_line_id_fkey FOREIGN KEY (order_line_id)
    REFERENCES commerce.order_lines (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT return_lines_vendor_order_id_fkey FOREIGN KEY (vendor_order_id)
    REFERENCES commerce.vendor_orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT return_lines_amounts_nonnegative CHECK (net_rwf >= 0 AND commission_rwf >= 0),
  CONSTRAINT return_lines_quantity_positive CHECK (quantity >= 1),
  CONSTRAINT return_lines_unit_range CHECK (first_unit >= 1 AND quantity = last_unit - first_unit + 1)
);
CREATE INDEX return_lines_order_line_id_return_record_id_idx ON commerce.return_lines (order_line_id, return_record_id);
CREATE INDEX return_lines_return_record_id_idx ON commerce.return_lines (return_record_id);
CREATE INDEX return_lines_vendor_order_id_idx ON commerce.return_lines (vendor_order_id);

CREATE FUNCTION commerce.return_records_tenant_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  receipt_order uuid;
BEGIN
  SELECT order_id INTO receipt_order FROM commerce.payment_receipts WHERE id = NEW.receipt_id;
  -- Missing parents are rejected by the foreign keys.
  IF FOUND AND receipt_order <> NEW.order_id THEN
    RAISE EXCEPTION 'A return and its receipt must belong to the same order' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER return_records_tenant_guard
  BEFORE INSERT ON commerce.return_records
  FOR EACH ROW EXECUTE FUNCTION commerce.return_records_tenant_guard();

CREATE FUNCTION commerce.return_lines_tenant_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  record_order uuid;
  line_order uuid;
  line_revision integer;
  line_quantity integer;
  line_seller uuid;
  slice_order uuid;
  slice_revision integer;
  slice_seller uuid;
BEGIN
  SELECT order_id INTO record_order FROM commerce.return_records WHERE id = NEW.return_record_id;
  SELECT l.order_id, l.snapshot_revision, l.quantity, p.seller_id
    INTO line_order, line_revision, line_quantity, line_seller
    FROM commerce.order_lines l
    JOIN commerce.variants v ON v.id = l.variant_id
    JOIN commerce.products p ON p.id = v.product_id
    WHERE l.id = NEW.order_line_id;
  SELECT order_id, snapshot_revision, seller_id INTO slice_order, slice_revision, slice_seller
    FROM commerce.vendor_orders WHERE id = NEW.vendor_order_id;
  -- Missing parents are rejected by the foreign keys.
  IF record_order IS NULL OR line_order IS NULL OR slice_order IS NULL THEN
    RETURN NEW;
  END IF;
  IF line_order <> record_order OR slice_order <> record_order OR slice_revision <> line_revision THEN
    RAISE EXCEPTION 'A returned line, its vendor order and its return must belong to the same order revision'
      USING ERRCODE = '23514';
  END IF;
  IF line_seller <> slice_seller THEN
    RAISE EXCEPTION 'A returned line must belong to its vendor order''s seller' USING ERRCODE = '23514';
  END IF;
  IF NEW.last_unit > line_quantity THEN
    RAISE EXCEPTION 'Returned units must lie within the order line''s quantity' USING ERRCODE = '23514';
  END IF;
  -- Race-safe only when the caller serialises returns of the order first: Task 8's acceptReturn
  -- must lock the order (and its lines) before it inserts. Two concurrent inserts that skip that
  -- lock cannot see each other's uncommitted rows here, and both would pass.
  IF EXISTS (
    SELECT 1 FROM commerce.return_lines r
    WHERE r.order_line_id = NEW.order_line_id AND r.first_unit <= NEW.last_unit AND r.last_unit >= NEW.first_unit
  ) THEN
    RAISE EXCEPTION 'A unit of this order line was already returned' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER return_lines_tenant_guard
  BEFORE INSERT ON commerce.return_lines
  FOR EACH ROW EXECUTE FUNCTION commerce.return_lines_tenant_guard();

CREATE TRIGGER return_records_append_only BEFORE UPDATE OR DELETE ON commerce.return_records
  FOR EACH ROW EXECUTE FUNCTION commerce.forbid_mutation();
CREATE TRIGGER return_lines_append_only BEFORE UPDATE OR DELETE ON commerce.return_lines
  FOR EACH ROW EXECUTE FUNCTION commerce.forbid_mutation();

-- ---------------------------------------------------------------- refund_obligations

-- What a refund case owes the shopper, and for what. vendor_clawback_rwf + platform_funded_rwf
-- is the exact split of who funds it; the rest is the shopper's own money coming back.
CREATE TABLE commerce.refund_obligations (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  case_id uuid NOT NULL,
  order_id uuid NOT NULL,
  receipt_id uuid NOT NULL,
  vendor_order_id uuid,
  return_record_id uuid,
  source "commerce"."RefundObligationSource" NOT NULL,
  amount_rwf bigint NOT NULL,
  vendor_clawback_rwf bigint NOT NULL DEFAULT 0,
  platform_funded_rwf bigint NOT NULL DEFAULT 0,
  dedupe_key text NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT refund_obligations_pkey PRIMARY KEY (id),
  CONSTRAINT refund_obligations_case_id_fkey FOREIGN KEY (case_id)
    REFERENCES commerce.refund_cases (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT refund_obligations_order_id_fkey FOREIGN KEY (order_id)
    REFERENCES commerce.orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT refund_obligations_receipt_id_fkey FOREIGN KEY (receipt_id)
    REFERENCES commerce.payment_receipts (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT refund_obligations_vendor_order_id_fkey FOREIGN KEY (vendor_order_id)
    REFERENCES commerce.vendor_orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT refund_obligations_return_record_id_fkey FOREIGN KEY (return_record_id)
    REFERENCES commerce.return_records (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT refund_obligations_amount_positive CHECK (amount_rwf > 0),
  CONSTRAINT refund_obligations_split CHECK (
    vendor_clawback_rwf >= 0 AND platform_funded_rwf >= 0 AND vendor_clawback_rwf + platform_funded_rwf <= amount_rwf
  )
);
CREATE UNIQUE INDEX refund_obligations_dedupe_key_key ON commerce.refund_obligations (dedupe_key);
CREATE INDEX refund_obligations_case_id_id_idx ON commerce.refund_obligations (case_id, id);
CREATE INDEX refund_obligations_receipt_id_id_idx ON commerce.refund_obligations (receipt_id, id);

CREATE FUNCTION commerce.refund_obligations_tenant_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  case_order uuid;
  case_receipt uuid;
  receipt_order uuid;
  slice_order uuid;
  record_order uuid;
BEGIN
  -- Missing parents are rejected by the foreign keys, so only found rows are compared.
  SELECT order_id, receipt_id INTO case_order, case_receipt FROM commerce.refund_cases WHERE id = NEW.case_id;
  SELECT order_id INTO receipt_order FROM commerce.payment_receipts WHERE id = NEW.receipt_id;
  IF NEW.vendor_order_id IS NOT NULL THEN
    SELECT order_id INTO slice_order FROM commerce.vendor_orders WHERE id = NEW.vendor_order_id;
  END IF;
  IF NEW.return_record_id IS NOT NULL THEN
    SELECT order_id INTO record_order FROM commerce.return_records WHERE id = NEW.return_record_id;
  END IF;
  -- A case with no receipt cannot carry a receipt-bearing obligation (IS DISTINCT FROM catches
  -- the NULL that <> would let through); a missing case still falls through to its foreign key.
  IF case_order <> NEW.order_id OR receipt_order <> NEW.order_id
     OR (case_order IS NOT NULL AND case_receipt IS DISTINCT FROM NEW.receipt_id)
     OR slice_order <> NEW.order_id OR record_order <> NEW.order_id THEN
    RAISE EXCEPTION 'A refund obligation, its case, receipt, vendor order and return must belong to the same order'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER refund_obligations_tenant_guard
  BEFORE INSERT ON commerce.refund_obligations
  FOR EACH ROW EXECUTE FUNCTION commerce.refund_obligations_tenant_guard();

CREATE TRIGGER refund_obligations_append_only BEFORE UPDATE OR DELETE ON commerce.refund_obligations
  FOR EACH ROW EXECUTE FUNCTION commerce.forbid_mutation();

-- ---------------------------------------------------------------- refund_allocations

-- How much of a refund pays which obligation: intended when the refund is created, verified
-- once when the provider confirms it, released once when the refund fails or is rejected.
CREATE TABLE commerce.refund_allocations (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  refund_id uuid NOT NULL,
  obligation_id uuid NOT NULL,
  intended_amount_rwf bigint NOT NULL,
  verified_amount_rwf bigint,
  released_at timestamptz(3),
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT refund_allocations_pkey PRIMARY KEY (id),
  CONSTRAINT refund_allocations_refund_id_fkey FOREIGN KEY (refund_id)
    REFERENCES commerce.refunds (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT refund_allocations_obligation_id_fkey FOREIGN KEY (obligation_id)
    REFERENCES commerce.refund_obligations (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT refund_allocations_intended_positive CHECK (intended_amount_rwf > 0),
  CONSTRAINT refund_allocations_verified_range CHECK (verified_amount_rwf BETWEEN 0 AND intended_amount_rwf)
);
CREATE UNIQUE INDEX refund_allocations_refund_id_obligation_id_key ON commerce.refund_allocations (refund_id, obligation_id);
CREATE INDEX refund_allocations_obligation_id_refund_id_idx ON commerce.refund_allocations (obligation_id, refund_id);

CREATE FUNCTION commerce.refund_allocations_tenant_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  refund_receipt uuid;
  obligation_receipt uuid;
BEGIN
  SELECT receipt_id INTO refund_receipt FROM commerce.refunds WHERE id = NEW.refund_id;
  SELECT receipt_id INTO obligation_receipt FROM commerce.refund_obligations WHERE id = NEW.obligation_id;
  -- Missing parents are rejected by the foreign keys.
  IF refund_receipt <> obligation_receipt THEN
    RAISE EXCEPTION 'A refund can only pay obligations on the same receipt' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER refund_allocations_tenant_guard
  BEFORE INSERT ON commerce.refund_allocations
  FOR EACH ROW EXECUTE FUNCTION commerce.refund_allocations_tenant_guard();

-- verified_amount_rwf goes from NULL to a value in 0..intended once; released_at goes from NULL
-- to a time once. Each may happen without the other (DR-043: a provider success reported after
-- a release still records its evidence). Every other change is refused.
CREATE FUNCTION commerce.refund_allocations_settle_once() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.refund_id <> OLD.refund_id OR NEW.obligation_id <> OLD.obligation_id
     OR NEW.intended_amount_rwf <> OLD.intended_amount_rwf OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'A refund allocation''s identity and intended amount are immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.verified_amount_rwf IS DISTINCT FROM OLD.verified_amount_rwf
     AND (OLD.verified_amount_rwf IS NOT NULL OR NEW.verified_amount_rwf < 0
          OR NEW.verified_amount_rwf > OLD.intended_amount_rwf) THEN
    RAISE EXCEPTION 'A refund allocation''s verified amount is set once, between 0 and the intended amount'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.released_at IS DISTINCT FROM OLD.released_at AND OLD.released_at IS NOT NULL THEN
    RAISE EXCEPTION 'A refund allocation''s release time is set once' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER refund_allocations_settle_once BEFORE UPDATE ON commerce.refund_allocations
  FOR EACH ROW EXECUTE FUNCTION commerce.refund_allocations_settle_once();
CREATE TRIGGER refund_allocations_no_delete BEFORE DELETE ON commerce.refund_allocations
  FOR EACH ROW EXECUTE FUNCTION commerce.forbid_mutation();

-- ---------------------------------------------------------------- vendor_payouts

CREATE TABLE commerce.vendor_payouts (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  seller_id uuid NOT NULL,
  state "commerce"."PayoutState" NOT NULL DEFAULT 'DRAFT',
  adapter "commerce"."PayoutAdapter" NOT NULL DEFAULT 'MANUAL_FINANCE',
  amount_rwf bigint NOT NULL,
  destination_version integer NOT NULL,
  destination_masked text NOT NULL,
  destination_snapshot_encrypted text NOT NULL,
  created_by_staff_id uuid NOT NULL,
  approved_by_staff_id uuid,
  solo_approval_note text,
  approved_at timestamptz(3),
  provider_reference text,
  failure_note text,
  resolved_at timestamptz(3),
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT vendor_payouts_pkey PRIMARY KEY (id),
  CONSTRAINT vendor_payouts_seller_id_fkey FOREIGN KEY (seller_id)
    REFERENCES commerce.sellers (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT vendor_payouts_amount_positive CHECK (amount_rwf > 0),
  CONSTRAINT vendor_payouts_destination_version_positive CHECK (destination_version >= 1),
  -- A creator approving their own payout needs the audited solo note (one-approver launch).
  CONSTRAINT vendor_payouts_approver_differs CHECK (
    approved_by_staff_id IS NULL OR approved_by_staff_id <> created_by_staff_id OR solo_approval_note IS NOT NULL
  )
);
CREATE INDEX vendor_payouts_state_created_at_id_idx ON commerce.vendor_payouts (state, created_at, id);
CREATE INDEX vendor_payouts_seller_id_created_at_idx ON commerce.vendor_payouts (seller_id, created_at);
CREATE UNIQUE INDEX vendor_payouts_one_outstanding_per_seller ON commerce.vendor_payouts (seller_id)
  WHERE state IN ('DRAFT', 'PROCESSING', 'NEEDS_REVIEW');

-- Payouts are for third-party sellers. The amount, destination snapshot and creator never
-- change, and a payout in a final state (PAID, FAILED, CANCELLED) never changes state again.
CREATE FUNCTION commerce.vendor_payouts_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  kind commerce."SellerType";
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id <> OLD.id OR NEW.seller_id <> OLD.seller_id OR NEW.amount_rwf <> OLD.amount_rwf
       OR NEW.adapter <> OLD.adapter OR NEW.destination_version <> OLD.destination_version
       OR NEW.destination_masked <> OLD.destination_masked
       OR NEW.destination_snapshot_encrypted <> OLD.destination_snapshot_encrypted
       OR NEW.created_by_staff_id <> OLD.created_by_staff_id OR NEW.created_at <> OLD.created_at THEN
      RAISE EXCEPTION 'A payout''s seller, amount, destination and creator are immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.state IN ('PAID', 'FAILED', 'CANCELLED') AND NEW.state <> OLD.state THEN
      RAISE EXCEPTION 'A payout in a final state cannot change state' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  SELECT type INTO kind FROM commerce.sellers WHERE id = NEW.seller_id;
  -- A missing seller is rejected by the foreign key.
  IF FOUND AND kind <> 'THIRD_PARTY' THEN
    RAISE EXCEPTION 'Payouts are for third-party sellers only' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER vendor_payouts_guard
  BEFORE INSERT OR UPDATE ON commerce.vendor_payouts
  FOR EACH ROW EXECUTE FUNCTION commerce.vendor_payouts_guard();

-- ---------------------------------------------------------------- vendor_ledger_entries

-- The seller's money, append-only. Credits are positive and debits negative; each type has its
-- own dedupe-key prefix and the links its key names.
CREATE TABLE commerce.vendor_ledger_entries (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  seller_id uuid NOT NULL,
  type "commerce"."LedgerEntryType" NOT NULL,
  amount_rwf bigint NOT NULL,
  available_at timestamptz(3) NOT NULL,
  vendor_order_id uuid,
  return_record_id uuid,
  vendor_payout_id uuid,
  dedupe_key text NOT NULL,
  note text,
  created_by_staff_id uuid,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT vendor_ledger_entries_pkey PRIMARY KEY (id),
  CONSTRAINT vendor_ledger_entries_seller_id_fkey FOREIGN KEY (seller_id)
    REFERENCES commerce.sellers (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT vendor_ledger_entries_vendor_order_id_fkey FOREIGN KEY (vendor_order_id)
    REFERENCES commerce.vendor_orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT vendor_ledger_entries_return_record_id_fkey FOREIGN KEY (return_record_id)
    REFERENCES commerce.return_records (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT vendor_ledger_entries_vendor_payout_id_fkey FOREIGN KEY (vendor_payout_id)
    REFERENCES commerce.vendor_payouts (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT vendor_ledger_entries_amount_sign CHECK (
    CASE type
      WHEN 'EARNING' THEN amount_rwf > 0
      WHEN 'PAYOUT_REVERSAL' THEN amount_rwf > 0
      WHEN 'MANUAL_ADJUSTMENT' THEN amount_rwf <> 0
      ELSE amount_rwf < 0
    END
  ),
  CONSTRAINT vendor_ledger_entries_dedupe_key_type CHECK (
    dedupe_key LIKE CASE type
      WHEN 'EARNING' THEN 'earning:%'
      WHEN 'RETURN_CLAWBACK' THEN 'clawback:%'
      WHEN 'RETURN_COLLECTION_FEE' THEN 'return-fee:%'
      WHEN 'RETURN_DELIVERY_REFUND' THEN 'return-delivery:%'
      WHEN 'PAYOUT_DEBIT' THEN 'payout-debit:%'
      WHEN 'PAYOUT_REVERSAL' THEN 'payout-reversal:%'
      ELSE 'adjustment:%'
    END
  ),
  CONSTRAINT vendor_ledger_entries_links CHECK (
    CASE type
      WHEN 'EARNING' THEN vendor_order_id IS NOT NULL
      WHEN 'RETURN_CLAWBACK' THEN vendor_order_id IS NOT NULL AND return_record_id IS NOT NULL
      WHEN 'RETURN_COLLECTION_FEE' THEN vendor_order_id IS NOT NULL AND return_record_id IS NOT NULL
      WHEN 'RETURN_DELIVERY_REFUND' THEN vendor_order_id IS NOT NULL AND return_record_id IS NOT NULL
      WHEN 'PAYOUT_DEBIT' THEN vendor_payout_id IS NOT NULL
      WHEN 'PAYOUT_REVERSAL' THEN vendor_payout_id IS NOT NULL
      ELSE true
    END
    -- A linked return is checked against the seller through its vendor order, so a return link
    -- needs a vendor order on every entry type, MANUAL_ADJUSTMENT included.
    AND (return_record_id IS NULL OR vendor_order_id IS NOT NULL)
  )
);
CREATE UNIQUE INDEX vendor_ledger_entries_dedupe_key_key ON commerce.vendor_ledger_entries (dedupe_key);
CREATE INDEX vendor_ledger_entries_seller_id_available_at_id_idx ON commerce.vendor_ledger_entries (seller_id, available_at, id);
CREATE INDEX vendor_ledger_entries_vendor_order_id_type_idx ON commerce.vendor_ledger_entries (vendor_order_id, type);
CREATE INDEX vendor_ledger_entries_vendor_payout_id_idx ON commerce.vendor_ledger_entries (vendor_payout_id);
CREATE INDEX vendor_ledger_entries_return_record_id_idx ON commerce.vendor_ledger_entries (return_record_id);

-- Spec §4.3.A item 5: only THIRD_PARTY sellers have a ledger, and every linked row belongs to
-- the entry's seller (a return through its vendor order's order).
CREATE FUNCTION commerce.vendor_ledger_tenant_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  kind commerce."SellerType";
  slice_seller uuid;
  slice_order uuid;
  payout_seller uuid;
  record_order uuid;
BEGIN
  SELECT type INTO kind FROM commerce.sellers WHERE id = NEW.seller_id;
  -- Missing parents are rejected by the foreign keys, so only found rows are compared.
  IF FOUND AND kind <> 'THIRD_PARTY' THEN
    RAISE EXCEPTION 'Ledger entries are for third-party sellers only' USING ERRCODE = '23514';
  END IF;
  IF NEW.vendor_order_id IS NOT NULL THEN
    SELECT seller_id, order_id INTO slice_seller, slice_order FROM commerce.vendor_orders WHERE id = NEW.vendor_order_id;
    IF slice_seller <> NEW.seller_id THEN
      RAISE EXCEPTION 'Ledger entry and vendor order belong to different sellers' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.vendor_payout_id IS NOT NULL THEN
    SELECT seller_id INTO payout_seller FROM commerce.vendor_payouts WHERE id = NEW.vendor_payout_id;
    IF payout_seller <> NEW.seller_id THEN
      RAISE EXCEPTION 'Ledger entry and payout belong to different sellers' USING ERRCODE = '23514';
    END IF;
  END IF;
  -- vendor_ledger_entries_links requires a vendor order whenever a return is linked.
  IF NEW.return_record_id IS NOT NULL AND slice_order IS NOT NULL THEN
    SELECT order_id INTO record_order FROM commerce.return_records WHERE id = NEW.return_record_id;
    IF record_order <> slice_order THEN
      RAISE EXCEPTION 'The ledger entry''s return belongs to another order than its vendor order' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER vendor_ledger_tenant_guard
  BEFORE INSERT ON commerce.vendor_ledger_entries
  FOR EACH ROW EXECUTE FUNCTION commerce.vendor_ledger_tenant_guard();

CREATE TRIGGER vendor_ledger_entries_append_only BEFORE UPDATE OR DELETE ON commerce.vendor_ledger_entries
  FOR EACH ROW EXECUTE FUNCTION commerce.forbid_mutation();

-- ---------------------------------------------------------------- runtime privileges (DR-009)

-- Leave the schema owner's default privileges unchanged. Those grant table-wide UPDATE, so the
-- append-only tables first lose it; UPDATE (id) is then granted back for row locks only
-- (SELECT ... FOR UPDATE), as on payment_receipts. The triggers still refuse every real update.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'beautybox_runtime') THEN
    GRANT SELECT, INSERT ON commerce.refund_obligations, commerce.refund_allocations, commerce.return_records,
      commerce.return_lines, commerce.vendor_ledger_entries, commerce.vendor_payouts TO beautybox_runtime;
    REVOKE UPDATE ON commerce.refund_obligations, commerce.refund_allocations, commerce.return_records,
      commerce.return_lines, commerce.vendor_ledger_entries FROM beautybox_runtime;
    GRANT UPDATE (id) ON commerce.refund_obligations, commerce.refund_allocations, commerce.return_records,
      commerce.return_lines, commerce.vendor_ledger_entries TO beautybox_runtime;
    GRANT UPDATE (verified_amount_rwf, released_at) ON commerce.refund_allocations TO beautybox_runtime;
    GRANT UPDATE ON commerce.vendor_payouts TO beautybox_runtime;
    REVOKE DELETE, TRUNCATE ON commerce.refund_obligations, commerce.refund_allocations, commerce.return_records,
      commerce.return_lines, commerce.vendor_ledger_entries, commerce.vendor_payouts FROM beautybox_runtime;
  END IF;
END $$;
