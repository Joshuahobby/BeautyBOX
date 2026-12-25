-- Phase 2 Milestone 4b: return requests (Task 6, DR-203) and verified reviews (Task 7, DR-204).
-- Two switches, off by default; the shopper's return request and its link to the staff return that
-- answers it; what a payout left behind; product and shop reviews, and reports about them.
--
-- Runs in one transaction (DR-037). New columns are nullable or have a constant default and the new
-- tables are unknown to the live M4a build, so that build keeps reading and writing exactly as before.
-- The ratings themselves stay in products.product_rating_* and sellers.shop_rating_* (M0).

-- Acquire table locks up front with NOWAIT, in the lock order the running build follows, so an order,
-- return, payout or settings save in flight can never form a lock cycle with ALTER TABLE or foreign-key
-- validation. On contention, the migration rolls back immediately with 55P03 and can be retried cleanly.
LOCK TABLE commerce.orders, commerce.vendor_orders, commerce.order_lines, commerce.products,
  commerce.customer_profiles, commerce.sellers IN SHARE ROW EXCLUSIVE MODE NOWAIT;
LOCK TABLE commerce.return_records, commerce.vendor_payouts, commerce.settings_versions IN ACCESS EXCLUSIVE MODE NOWAIT;

-- ---------------------------------------------------------------- settings_versions

-- Off by default: without them there is no return request and no review, and the shop is unchanged.
ALTER TABLE commerce.settings_versions
  ADD COLUMN return_requests_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN reviews_enabled boolean NOT NULL DEFAULT false;

-- ---------------------------------------------------------------- return_requests

-- What a shopper asked for. It moves no money: only a recorded return (return_records) does. The
-- 7-day window is measured at created_at. details and staff_message may hold personal data.
CREATE TABLE commerce.return_requests (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL,
  reason "commerce"."ReturnReason" NOT NULL,
  sealed boolean NOT NULL,
  details text NOT NULL,
  state text NOT NULL DEFAULT 'REQUESTED',
  staff_message text,
  decided_by_staff_id uuid,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT return_requests_pkey PRIMARY KEY (id),
  CONSTRAINT return_requests_order_id_fkey FOREIGN KEY (order_id)
    REFERENCES commerce.orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT return_requests_details_check CHECK (char_length(details) <= 500),
  CONSTRAINT return_requests_state_check CHECK (state IN ('REQUESTED', 'APPROVED', 'COMPLETED', 'DECLINED', 'CANCELLED')),
  CONSTRAINT return_requests_staff_message_check CHECK (staff_message IS NULL OR char_length(staff_message) BETWEEN 1 AND 300),
  -- Somebody at BeautyBOX approved or declined it. A return may be recorded without an approval first.
  CONSTRAINT return_requests_decided_check CHECK (state NOT IN ('APPROVED', 'DECLINED') OR decided_by_staff_id IS NOT NULL),
  CONSTRAINT return_requests_version_check CHECK (version >= 1)
);
-- The staff queue, oldest first, and the open requests a payout must respect.
CREATE INDEX return_requests_state_created_at_id_idx ON commerce.return_requests (state, created_at, id);
-- Also the target of return_records_return_request_fkey.
CREATE UNIQUE INDEX return_requests_id_order_id_key ON commerce.return_requests (id, order_id);
CREATE INDEX return_requests_order_id_idx ON commerce.return_requests (order_id);

CREATE TABLE commerce.return_request_lines (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL,
  order_line_id uuid NOT NULL,
  quantity integer NOT NULL,

  CONSTRAINT return_request_lines_pkey PRIMARY KEY (id),
  CONSTRAINT return_request_lines_request_id_fkey FOREIGN KEY (request_id)
    REFERENCES commerce.return_requests (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT return_request_lines_order_line_id_fkey FOREIGN KEY (order_line_id)
    REFERENCES commerce.order_lines (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT return_request_lines_quantity_positive CHECK (quantity >= 1)
);
CREATE UNIQUE INDEX return_request_lines_request_id_order_line_id_key ON commerce.return_request_lines (request_id, order_line_id);
CREATE INDEX return_request_lines_order_line_id_idx ON commerce.return_request_lines (order_line_id);

-- The number of units is limited by the application under the order lock; this guard only keeps a
-- request inside its own order.
CREATE FUNCTION commerce.return_request_lines_tenant_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  request_order uuid;
  line_order uuid;
  line_quantity integer;
BEGIN
  SELECT order_id INTO request_order FROM commerce.return_requests WHERE id = NEW.request_id;
  SELECT order_id, quantity INTO line_order, line_quantity FROM commerce.order_lines WHERE id = NEW.order_line_id;
  -- Missing parents are rejected by the foreign keys.
  IF line_order <> request_order THEN
    RAISE EXCEPTION 'A requested line must belong to the order of its return request' USING ERRCODE = '23514';
  END IF;
  IF NEW.quantity > line_quantity THEN
    RAISE EXCEPTION 'A return request cannot ask for more units than the order line has' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER return_request_lines_tenant_guard
  BEFORE INSERT OR UPDATE ON commerce.return_request_lines
  FOR EACH ROW EXECUTE FUNCTION commerce.return_request_lines_tenant_guard();

-- ---------------------------------------------------------------- return_records

-- The request a recorded return answers, when there was one. The pair keeps it on the same order.
ALTER TABLE commerce.return_records
  ADD COLUMN return_request_id uuid,
  ADD CONSTRAINT return_records_return_request_fkey FOREIGN KEY (return_request_id, order_id)
    REFERENCES commerce.return_requests (id, order_id) ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE INDEX return_records_return_request_id_idx ON commerce.return_records (return_request_id) WHERE return_request_id IS NOT NULL;

-- ---------------------------------------------------------------- vendor_payouts

-- What a payout left behind, for the earnings that return requests hold back (returns/holds.ts). A payout is
-- not tied to orders, so it records what each order had earned by then, and the most that can be left of those
-- earnings together: the matured balance after it, plus what comes back to that balance when an order that was
-- returned before its earning matured gets that earning after all. payout_number counts the shop's payouts, so
-- that their order never depends on a clock. The earnings, {vendor_order_id: RWF}, are JSON because they are
-- written once, with the payout, and only ever read together with it. All NULL on a payout of an earlier build.
ALTER TABLE commerce.vendor_payouts
  ADD COLUMN payout_number integer,
  ADD COLUMN balance_left_rwf bigint,
  ADD COLUMN earnings_counted jsonb,
  ADD CONSTRAINT vendor_payouts_left_behind_check CHECK (
    num_nonnulls(payout_number, balance_left_rwf, earnings_counted) = 0
    OR (num_nonnulls(payout_number, balance_left_rwf, earnings_counted) = 3
      AND payout_number > 0 AND balance_left_rwf >= 0 AND jsonb_typeof(earnings_counted) = 'object')
  );
CREATE UNIQUE INDEX vendor_payouts_seller_id_payout_number_key ON commerce.vendor_payouts (seller_id, payout_number);

-- ---------------------------------------------------------------- product_reviews, vendor_shop_reviews

-- One review per delivered order line, and one per shop's part of an order. Stars count while
-- rating_state is COUNTED and the shopper has not removed the review; the words are public only while
-- text_state is PUBLISHED.
--
-- A review is never deleted. Removing one clears its words and name and sets removed_at. The row stays,
-- so a review staff have hidden cannot come back by removing it and writing it again.
CREATE TABLE commerce.product_reviews (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  order_line_id uuid NOT NULL,
  product_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  stars integer NOT NULL,
  display_name text,
  body text,
  rating_state text NOT NULL DEFAULT 'COUNTED',
  text_state text NOT NULL DEFAULT 'NONE',
  -- Why staff should look at it, for example SELLER.
  flag text,
  removed_at timestamptz(3),
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT product_reviews_pkey PRIMARY KEY (id),
  CONSTRAINT product_reviews_order_line_id_fkey FOREIGN KEY (order_line_id)
    REFERENCES commerce.order_lines (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT product_reviews_product_id_fkey FOREIGN KEY (product_id)
    REFERENCES commerce.products (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT product_reviews_customer_id_fkey FOREIGN KEY (customer_id)
    REFERENCES commerce.customer_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT product_reviews_stars_check CHECK (stars BETWEEN 1 AND 5),
  CONSTRAINT product_reviews_display_name_check CHECK (display_name IS NULL OR char_length(display_name) BETWEEN 1 AND 40),
  CONSTRAINT product_reviews_body_check CHECK (body IS NULL OR char_length(body) BETWEEN 1 AND 1000),
  CONSTRAINT product_reviews_rating_state_check CHECK (rating_state IN ('COUNTED', 'HELD', 'HIDDEN')),
  CONSTRAINT product_reviews_text_state_check CHECK (text_state IN ('NONE', 'PENDING', 'PUBLISHED', 'HIDDEN')),
  CONSTRAINT product_reviews_text_check CHECK ((text_state = 'NONE') = (body IS NULL)),
  CONSTRAINT product_reviews_flag_check CHECK (flag IS NULL OR flag ~ '^[A-Z][A-Z_]{0,39}$'),
  CONSTRAINT product_reviews_removed_check CHECK (removed_at IS NULL OR (body IS NULL AND display_name IS NULL)),
  CONSTRAINT product_reviews_version_check CHECK (version >= 1)
);
CREATE UNIQUE INDEX product_reviews_order_line_id_key ON commerce.product_reviews (order_line_id);
CREATE INDEX product_reviews_customer_id_idx ON commerce.product_reviews (customer_id);
-- The recompute: the newest counted review of each customer.
CREATE INDEX product_reviews_product_customer_idx ON commerce.product_reviews (product_id, customer_id, created_at DESC, id DESC);
-- The public list, newest first.
CREATE INDEX product_reviews_public_idx ON commerce.product_reviews (product_id, created_at DESC, id DESC)
  WHERE rating_state = 'COUNTED' AND removed_at IS NULL;
-- The staff list, and its queue of reviews that wait for a check.
CREATE INDEX product_reviews_created_at_id_idx ON commerce.product_reviews (created_at DESC, id DESC);
CREATE INDEX product_reviews_waiting_idx ON commerce.product_reviews (created_at, id)
  WHERE (text_state = 'PENDING' OR rating_state = 'HELD') AND removed_at IS NULL;

CREATE TABLE commerce.vendor_shop_reviews (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  vendor_order_id uuid NOT NULL,
  seller_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  stars integer NOT NULL,
  display_name text,
  body text,
  rating_state text NOT NULL DEFAULT 'COUNTED',
  text_state text NOT NULL DEFAULT 'NONE',
  -- Why staff should look at it, for example SELLER.
  flag text,
  removed_at timestamptz(3),
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT vendor_shop_reviews_pkey PRIMARY KEY (id),
  CONSTRAINT vendor_shop_reviews_vendor_order_id_fkey FOREIGN KEY (vendor_order_id)
    REFERENCES commerce.vendor_orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT vendor_shop_reviews_seller_id_fkey FOREIGN KEY (seller_id)
    REFERENCES commerce.sellers (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT vendor_shop_reviews_customer_id_fkey FOREIGN KEY (customer_id)
    REFERENCES commerce.customer_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT vendor_shop_reviews_stars_check CHECK (stars BETWEEN 1 AND 5),
  CONSTRAINT vendor_shop_reviews_display_name_check CHECK (display_name IS NULL OR char_length(display_name) BETWEEN 1 AND 40),
  CONSTRAINT vendor_shop_reviews_body_check CHECK (body IS NULL OR char_length(body) BETWEEN 1 AND 1000),
  CONSTRAINT vendor_shop_reviews_rating_state_check CHECK (rating_state IN ('COUNTED', 'HELD', 'HIDDEN')),
  CONSTRAINT vendor_shop_reviews_text_state_check CHECK (text_state IN ('NONE', 'PENDING', 'PUBLISHED', 'HIDDEN')),
  CONSTRAINT vendor_shop_reviews_text_check CHECK ((text_state = 'NONE') = (body IS NULL)),
  CONSTRAINT vendor_shop_reviews_flag_check CHECK (flag IS NULL OR flag ~ '^[A-Z][A-Z_]{0,39}$'),
  CONSTRAINT vendor_shop_reviews_removed_check CHECK (removed_at IS NULL OR (body IS NULL AND display_name IS NULL)),
  CONSTRAINT vendor_shop_reviews_version_check CHECK (version >= 1)
);
CREATE UNIQUE INDEX vendor_shop_reviews_vendor_order_id_key ON commerce.vendor_shop_reviews (vendor_order_id);
CREATE INDEX vendor_shop_reviews_customer_id_idx ON commerce.vendor_shop_reviews (customer_id);
CREATE INDEX vendor_shop_reviews_seller_customer_idx ON commerce.vendor_shop_reviews (seller_id, customer_id, created_at DESC, id DESC);
CREATE INDEX vendor_shop_reviews_public_idx ON commerce.vendor_shop_reviews (seller_id, created_at DESC, id DESC)
  WHERE rating_state = 'COUNTED' AND removed_at IS NULL;
CREATE INDEX vendor_shop_reviews_created_at_id_idx ON commerce.vendor_shop_reviews (created_at DESC, id DESC);
CREATE INDEX vendor_shop_reviews_waiting_idx ON commerce.vendor_shop_reviews (created_at, id)
  WHERE (text_state = 'PENDING' OR rating_state = 'HELD') AND removed_at IS NULL;

-- A review counts for the product, or the shop, that was really sold on that order.
CREATE FUNCTION commerce.product_reviews_tenant_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  sold uuid;
BEGIN
  SELECT v.product_id INTO sold FROM commerce.order_lines l JOIN commerce.variants v ON v.id = l.variant_id WHERE l.id = NEW.order_line_id;
  -- Missing parents are rejected by the foreign keys.
  IF sold <> NEW.product_id THEN
    RAISE EXCEPTION 'A review must be about the product of its order line' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER product_reviews_tenant_guard
  BEFORE INSERT OR UPDATE OF order_line_id, product_id ON commerce.product_reviews
  FOR EACH ROW EXECUTE FUNCTION commerce.product_reviews_tenant_guard();

CREATE FUNCTION commerce.vendor_shop_reviews_tenant_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  sold_by uuid;
BEGIN
  SELECT seller_id INTO sold_by FROM commerce.vendor_orders WHERE id = NEW.vendor_order_id;
  -- Missing parents are rejected by the foreign keys.
  IF sold_by <> NEW.seller_id THEN
    RAISE EXCEPTION 'A shop review must be about the shop of its order part' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER vendor_shop_reviews_tenant_guard
  BEFORE INSERT OR UPDATE OF vendor_order_id, seller_id ON commerce.vendor_shop_reviews
  FOR EACH ROW EXECUTE FUNCTION commerce.vendor_shop_reviews_tenant_guard();

-- ---------------------------------------------------------------- review_reports

-- A visitor's report about one review. It hides nothing by itself; staff decide, which sets resolved_at.
CREATE TABLE commerce.review_reports (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  product_review_id uuid,
  shop_review_id uuid,
  reason text NOT NULL,
  -- A keyed hash of the visitor, never the visitor.
  reporter_hash text NOT NULL,
  resolved_at timestamptz(3),
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT review_reports_pkey PRIMARY KEY (id),
  CONSTRAINT review_reports_product_review_id_fkey FOREIGN KEY (product_review_id)
    REFERENCES commerce.product_reviews (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT review_reports_shop_review_id_fkey FOREIGN KEY (shop_review_id)
    REFERENCES commerce.vendor_shop_reviews (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT review_reports_one_review_check CHECK (num_nonnulls(product_review_id, shop_review_id) = 1),
  CONSTRAINT review_reports_reason_check CHECK (reason IN ('NOT_ABOUT_PRODUCT', 'OFFENSIVE', 'PRIVATE_INFORMATION', 'LOOKS_FAKE', 'OTHER')),
  CONSTRAINT review_reports_reporter_hash_check CHECK (char_length(reporter_hash) BETWEEN 1 AND 128)
);
CREATE UNIQUE INDEX review_reports_product_review_id_reporter_hash_key ON commerce.review_reports (product_review_id, reporter_hash);
CREATE UNIQUE INDEX review_reports_shop_review_id_reporter_hash_key ON commerce.review_reports (shop_review_id, reporter_hash);
-- The staff queue of reported reviews.
CREATE INDEX review_reports_open_idx ON commerce.review_reports (created_at, id) WHERE resolved_at IS NULL;

-- ---------------------------------------------------------------- runtime privileges (DR-009)

-- No DELETE on any of them. A return request and its lines stay with the order, whatever became of
-- them. A review is removed by clearing it, and a report is closed, not erased, so the same visitor
-- cannot report the same review again. Leave the schema owner's default privileges unchanged.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'beautybox_runtime') THEN
    GRANT SELECT, INSERT, UPDATE ON commerce.return_requests, commerce.return_request_lines, commerce.product_reviews,
      commerce.vendor_shop_reviews, commerce.review_reports TO beautybox_runtime;
    REVOKE DELETE, TRUNCATE ON commerce.return_requests, commerce.return_request_lines, commerce.product_reviews,
      commerce.vendor_shop_reviews, commerce.review_reports FROM beautybox_runtime;
  END IF;
END $$;
