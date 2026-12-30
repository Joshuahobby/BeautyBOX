-- Phase 2: the owner of an approved shop pauses it and opens it again (DR-214).
--
-- Additive only (DR-037): one nullable column and a check on it. The running build never reads or writes the
-- column. A shop with owner_paused_at set is paused by its owner (is_paused is true as well, so every shopper
-- read hides it). It may still hand over orders that are already paid; a shop paused any other way may not.
-- sellers is a small table, so the lock is short; taken with NOWAIT, on contention the migration rolls back at
-- once with 55P03 and can be retried.
LOCK TABLE commerce.sellers IN ACCESS EXCLUSIVE MODE NOWAIT;

ALTER TABLE commerce.sellers ADD COLUMN owner_paused_at timestamptz(3);

-- Paused by the owner means paused: a writer that clears is_paused must clear this too.
ALTER TABLE commerce.sellers
  ADD CONSTRAINT sellers_owner_paused_check CHECK (owner_paused_at IS NULL OR is_paused);
