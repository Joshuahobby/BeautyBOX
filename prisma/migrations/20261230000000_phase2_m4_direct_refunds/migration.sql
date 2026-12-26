-- Phase 2 M4, DR-208: a record that BeautyBOX has paid a shopper directly what the payment could no longer
-- refund (a SHORTFALL_PLATFORM obligation). Additive: one new append-only table. It moves no money.

SET LOCAL lock_timeout = '5s';

CREATE TABLE commerce.direct_refund_payments (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  obligation_id uuid NOT NULL,
  amount_rwf bigint NOT NULL,
  reference text NOT NULL,
  note text NOT NULL,
  recorded_by_staff_id uuid NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  CONSTRAINT direct_refund_payments_pkey PRIMARY KEY (id),
  CONSTRAINT direct_refund_payments_obligation_id_fkey FOREIGN KEY (obligation_id)
    REFERENCES commerce.refund_obligations (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT direct_refund_payments_amount_check CHECK (amount_rwf > 0),
  CONSTRAINT direct_refund_payments_reference_check CHECK (char_length(btrim(reference)) BETWEEN 1 AND 120),
  CONSTRAINT direct_refund_payments_note_check CHECK (char_length(btrim(note)) BETWEEN 1 AND 500)
);
-- Each amount is paid once.
CREATE UNIQUE INDEX direct_refund_payments_obligation_id_key ON commerce.direct_refund_payments (obligation_id);

-- Only what BeautyBOX pays itself, and exactly that amount.
CREATE FUNCTION commerce.direct_refund_payment_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, commerce AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM commerce.refund_obligations o
    WHERE o.id = NEW.obligation_id AND o.source = 'SHORTFALL_PLATFORM' AND o.amount_rwf = NEW.amount_rwf
  ) THEN
    RAISE EXCEPTION 'a direct refund payment must pay the whole of a platform shortfall' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER direct_refund_payment_guard BEFORE INSERT ON commerce.direct_refund_payments
  FOR EACH ROW EXECUTE FUNCTION commerce.direct_refund_payment_guard();
CREATE TRIGGER direct_refund_payments_append_only BEFORE UPDATE OR DELETE ON commerce.direct_refund_payments
  FOR EACH ROW EXECUTE FUNCTION commerce.forbid_mutation();

-- The schema owner's default privileges grant more than an append-only table needs (DR-009).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'beautybox_runtime') THEN
    GRANT SELECT, INSERT ON commerce.direct_refund_payments TO beautybox_runtime;
    REVOKE UPDATE, DELETE, TRUNCATE ON commerce.direct_refund_payments FROM beautybox_runtime;
  END IF;
END $$;
