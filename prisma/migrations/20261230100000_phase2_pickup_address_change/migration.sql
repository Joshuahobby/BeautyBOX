-- Phase 2: a seller asks to move the shop's pickup address (DR-213).
--
-- Additive only (DR-037): one new table, no change to an existing one, and the running build does not know
-- it. Runs in one transaction. A request waits here until BeautyBOX Operations confirms it. Only then is the
-- shop's one dispatch_locations row updated in place, so its stock, its open quotes' version check and its
-- history stay on the same row.

-- Acquire table locks up front with NOWAIT, in the lock order the running build follows (the owner's membership,
-- then the shop, then its location), so a sign-in, a shop save or a quote in flight can never form a lock cycle
-- with the foreign-key validation. On contention the migration rolls back at once with 55P03 and can be retried.
LOCK TABLE commerce.seller_memberships, commerce.sellers, commerce.dispatch_locations IN SHARE ROW EXCLUSIVE MODE NOWAIT;

CREATE TABLE commerce.dispatch_location_changes (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  seller_id uuid NOT NULL,
  location_id uuid NOT NULL,
  -- The location's version when the seller asked. A request is confirmed only against that version.
  base_version integer NOT NULL,
  label text NOT NULL,
  address_text text NOT NULL,
  lat numeric(9, 6) NOT NULL,
  lng numeric(9, 6) NOT NULL,
  state text NOT NULL DEFAULT 'PENDING',
  requested_by_membership_id uuid NOT NULL,
  decided_by_staff_id uuid,
  decision_note text,
  decided_at timestamptz(3),
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT dispatch_location_changes_pkey PRIMARY KEY (id),
  CONSTRAINT dispatch_location_changes_seller_id_fkey FOREIGN KEY (seller_id)
    REFERENCES commerce.sellers (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT dispatch_location_changes_location_id_fkey FOREIGN KEY (location_id)
    REFERENCES commerce.dispatch_locations (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT dispatch_location_changes_membership_fkey FOREIGN KEY (requested_by_membership_id)
    REFERENCES commerce.seller_memberships (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT dispatch_location_changes_state_check CHECK (state IN ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED')),
  CONSTRAINT dispatch_location_changes_coordinates CHECK (lat BETWEEN -90 AND 90 AND lng BETWEEN -180 AND 180),
  CONSTRAINT dispatch_location_changes_label_check CHECK (char_length(label) BETWEEN 2 AND 80),
  CONSTRAINT dispatch_location_changes_address_check CHECK (char_length(address_text) BETWEEN 5 AND 240),
  CONSTRAINT dispatch_location_changes_note_check CHECK (decision_note IS NULL OR char_length(decision_note) BETWEEN 1 AND 300),
  -- Somebody at BeautyBOX decided an approved or rejected request, and a rejection says why.
  CONSTRAINT dispatch_location_changes_decided_check CHECK (
    (state IN ('APPROVED', 'REJECTED')) = (decided_by_staff_id IS NOT NULL)
    AND (state IN ('APPROVED', 'REJECTED')) = (decided_at IS NOT NULL)
  ),
  CONSTRAINT dispatch_location_changes_rejection_note_check CHECK (state <> 'REJECTED' OR decision_note IS NOT NULL),
  CONSTRAINT dispatch_location_changes_version_check CHECK (version >= 1 AND base_version >= 1)
);

-- One open request per shop: a second one waits until the first is decided or cancelled.
CREATE UNIQUE INDEX dispatch_location_changes_one_pending ON commerce.dispatch_location_changes (seller_id) WHERE state = 'PENDING';
-- The staff queue, oldest first, and a shop's own history.
CREATE INDEX dispatch_location_changes_state_created_at_id_idx ON commerce.dispatch_location_changes (state, created_at, id);
CREATE INDEX dispatch_location_changes_seller_id_created_at_idx ON commerce.dispatch_location_changes (seller_id, created_at DESC);

-- A request's location must belong to its shop.
CREATE FUNCTION commerce.dispatch_location_changes_tenant_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  loc_seller uuid;
  member_seller uuid;
BEGIN
  SELECT seller_id INTO loc_seller FROM commerce.dispatch_locations WHERE id = NEW.location_id;
  SELECT seller_id INTO member_seller FROM commerce.seller_memberships WHERE id = NEW.requested_by_membership_id;
  -- Missing parents are rejected by the foreign keys.
  IF loc_seller <> NEW.seller_id OR member_seller <> NEW.seller_id THEN
    RAISE EXCEPTION 'A pickup address change must name its own shop''s location and member' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER dispatch_location_changes_tenant_guard
  BEFORE INSERT OR UPDATE OF seller_id, location_id, requested_by_membership_id ON commerce.dispatch_location_changes
  FOR EACH ROW EXECUTE FUNCTION commerce.dispatch_location_changes_tenant_guard();

-- ---------------------------------------------------------------- runtime privileges (DR-009)

-- Leave the schema owner's default privileges unchanged. Requests are kept, never deleted.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'beautybox_runtime') THEN
    GRANT SELECT, INSERT, UPDATE ON commerce.dispatch_location_changes TO beautybox_runtime;
    REVOKE DELETE, TRUNCATE ON commerce.dispatch_location_changes FROM beautybox_runtime;
  END IF;
END $$;
