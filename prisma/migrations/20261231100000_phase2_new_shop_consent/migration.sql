-- Phase 2: the owner of a shop BeautyBOX closed applies for a new shop only when BeautyBOX agrees (DR-224).
--
-- Additive only (DR-037): one nullable column and a check on it. The running build never reads or writes the
-- column. A closed shop with new_shop_allowed_at set is one whose owner BeautyBOX has agreed may apply for a new
-- shop (Seller Agreement 11.4); an administrator sets it and can take it back until the owner has applied. The
-- owner of a shop that closed it themselves needs no agreement, and the column stays empty for such a shop.
-- sellers is a small table, so the lock is short; taken with NOWAIT, on contention the migration rolls back at
-- once with 55P03 and can be retried.
LOCK TABLE commerce.sellers IN ACCESS EXCLUSIVE MODE NOWAIT;

ALTER TABLE commerce.sellers ADD COLUMN new_shop_allowed_at timestamptz(3);

-- Only a closed shop has an owner who could apply again, and a closed shop is never opened again.
ALTER TABLE commerce.sellers
  ADD CONSTRAINT sellers_new_shop_allowed_check CHECK (new_shop_allowed_at IS NULL OR status = 'CLOSED');
