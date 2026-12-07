-- DR-099: Buy Now checks out only the chosen item. The shopper's other cart lines are set
-- aside in a PARKED cart for the same guest session and come back after payment or when
-- the shopper moves them back. Additive: older builds never read or write PARKED carts.
-- The new value is used by the next migration, which runs in its own transaction.
ALTER TYPE "commerce"."CartState" ADD VALUE IF NOT EXISTS 'PARKED';
