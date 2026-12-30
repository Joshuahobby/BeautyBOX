-- Phase 2: BeautyBOX gives a shop notice that it will close it, and later closes it (DR-216).
--
-- Additive only (DR-037): one nullable column and a check on it. The running build never reads or writes the
-- column. A shop with close_notice_given_at set has been given notice (Seller Agreement 11.4); BeautyBOX may close
-- it once the notice period has run, and the date stays on a closed shop as the record. sellers is a small table,
-- so the lock is short; taken with NOWAIT, on contention the migration rolls back at once with 55P03 and can be
-- retried.
LOCK TABLE commerce.sellers IN ACCESS EXCLUSIVE MODE NOWAIT;

ALTER TABLE commerce.sellers ADD COLUMN close_notice_given_at timestamptz(3);

-- Notice is given to a shop that is trading, and what a notice leads to is a closed shop. A shop that was never
-- approved, or was sent back, has no notice.
ALTER TABLE commerce.sellers
  ADD CONSTRAINT sellers_close_notice_check CHECK (close_notice_given_at IS NULL OR status IN ('APPROVED', 'SUSPENDED', 'CLOSED'));
