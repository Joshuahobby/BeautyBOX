-- Phase 2: the owner of a closed shop applies for a new shop with the same sign-in (DR-223).
--
-- Additive and compatible with the running build (DR-037): one nullable column, and the rule "one membership per
-- sign-in" becomes "one current membership per sign-in". The running build never writes the column, so for it
-- every membership is current and the rule is the one it had: its look-ups by auth_user_id find the same single
-- row, and a second membership for a sign-in is still refused, now by the partial unique index below.
--
-- Once a build that uses the column has superseded a membership, a build from before this migration must not run
-- again: it would read whichever of the sign-in's rows the database returns first. docs/DEPLOYMENT.md has the count
-- to read before a rollback.
--
-- seller_memberships is a small table, so the lock is short; taken with NOWAIT, on contention the migration rolls
-- back at once with 55P03 and can be retried.
LOCK TABLE commerce.seller_memberships IN ACCESS EXCLUSIVE MODE NOWAIT;

-- Set when the owner of a closed shop starts a new application: this membership then only opens the closed shop's
-- money and statements, read only, and the sign-in's current membership is the new shop's.
ALTER TABLE commerce.seller_memberships ADD COLUMN superseded_at timestamptz(3);

DROP INDEX commerce.seller_memberships_auth_user_id_key;

-- One current membership per sign-in. Prisma cannot express a partial unique index, so it lives here.
CREATE UNIQUE INDEX seller_memberships_auth_user_id_current_key
  ON commerce.seller_memberships (auth_user_id) WHERE superseded_at IS NULL;

-- Every membership of a sign-in, current and superseded (the earlier shops a seller can still read).
CREATE INDEX seller_memberships_auth_user_id_idx ON commerce.seller_memberships (auth_user_id);
