-- DR-099: at most one set-aside (PARKED) cart per guest session.
CREATE UNIQUE INDEX IF NOT EXISTS carts_one_parked_per_session
    ON "commerce"."carts" ("guest_session_id")
    WHERE "state" = 'PARKED';
