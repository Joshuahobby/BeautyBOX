-- M2b bundles belong to the first-party shop. Stop before changing any rows
-- if an existing relationship cannot be represented by the new tenant keys.
DO $$
DECLARE
  shop_id uuid;
BEGIN
  LOCK TABLE commerce.inventory_lots, commerce.bundle_items IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (
    SELECT 1 FROM commerce.inventory_lots l
    JOIN commerce.variants v ON v.id = l.variant_id
    JOIN commerce.products p ON p.id = v.product_id
    JOIN commerce.dispatch_locations d ON d.id = l.location_id
    WHERE p.seller_id <> d.seller_id
  ) THEN
    RAISE EXCEPTION 'Existing inventory lot has different product and location sellers';
  END IF;

  SELECT id INTO shop_id FROM commerce.sellers
    WHERE type = 'FIRST_PARTY' ORDER BY is_active DESC, created_at, id LIMIT 1;
  IF EXISTS (
    SELECT 1 FROM commerce.bundle_items i
    JOIN commerce.products p ON p.id = i.product_id
    WHERE p.seller_id IS DISTINCT FROM shop_id
  ) THEN
    RAISE EXCEPTION 'Existing bundle item does not belong to the first-party seller';
  END IF;
END $$;

ALTER TABLE commerce.products
  ADD COLUMN created_by_membership_id uuid REFERENCES commerce.seller_memberships (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD COLUMN moderation_submitted_at timestamptz(3),
  ADD COLUMN moderation_checks jsonb,
  ADD UNIQUE (id, seller_id);

CREATE FUNCTION commerce.products_third_party_moderation() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF (NEW.moderation_state = 'NOT_REQUIRED'
      OR (NEW.publish_state = 'PUBLISHED' AND NEW.moderation_state <> 'APPROVED'))
     AND EXISTS (SELECT 1 FROM commerce.sellers WHERE id = NEW.seller_id AND type = 'THIRD_PARTY') THEN
    RAISE EXCEPTION 'Third-party products require moderation and approval before publication'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER products_third_party_moderation
  BEFORE INSERT OR UPDATE ON commerce.products
  FOR EACH ROW EXECUTE FUNCTION commerce.products_third_party_moderation();

ALTER TABLE commerce.inventory_lots
  ADD COLUMN is_vendor_managed boolean NOT NULL DEFAULT false;

CREATE FUNCTION commerce.inventory_lots_tenant_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  product_seller uuid;
  location_seller uuid;
  third_party boolean;
BEGIN
  SELECT p.seller_id, d.seller_id, s.type = 'THIRD_PARTY'
    INTO product_seller, location_seller, third_party
    FROM commerce.variants v
    JOIN commerce.products p ON p.id = v.product_id
    JOIN commerce.sellers s ON s.id = p.seller_id
    JOIN commerce.dispatch_locations d ON d.id = NEW.location_id
    WHERE v.id = NEW.variant_id;
  -- Missing parents are rejected by the existing foreign keys.
  IF product_seller <> location_seller THEN
    RAISE EXCEPTION 'Lot product and location must belong to the same seller' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.is_vendor_managed := COALESCE(NEW.is_vendor_managed, false);
  END IF;
  IF third_party AND (NEW.supplier_id IS NOT NULL OR NEW.ownership <> 'OWNED' OR NOT NEW.is_vendor_managed) THEN
    RAISE EXCEPTION 'Third-party lots must be vendor-managed, owned and without a supplier' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

-- Include the flag itself so an update cannot clear it on a vendor lot.
CREATE TRIGGER inventory_lots_tenant_guard
  BEFORE INSERT OR UPDATE OF variant_id, location_id, supplier_id, ownership, is_vendor_managed
  ON commerce.inventory_lots
  FOR EACH ROW EXECUTE FUNCTION commerce.inventory_lots_tenant_guard();

ALTER TABLE commerce.offers ADD COLUMN created_by_membership_id uuid
  REFERENCES commerce.seller_memberships (id) ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE commerce.bundles
  ADD COLUMN seller_id uuid REFERENCES commerce.sellers (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD COLUMN created_by_membership_id uuid REFERENCES commerce.seller_memberships (id) ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE commerce.bundle_items ADD COLUMN seller_id uuid;

-- DR-037. Both M2b staff inserts omit seller_id. Explicit sellers must survive
-- unchanged so the composite foreign keys also check client-supplied IDs.
CREATE FUNCTION commerce.bundles_fill_seller() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.seller_id IS NULL THEN
    SELECT id INTO NEW.seller_id FROM commerce.sellers
      WHERE type = 'FIRST_PARTY' ORDER BY is_active DESC, created_at, id LIMIT 1;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER bundles_fill_seller
  BEFORE INSERT ON commerce.bundles
  FOR EACH ROW EXECUTE FUNCTION commerce.bundles_fill_seller();

CREATE FUNCTION commerce.bundle_items_fill_seller() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.seller_id IS NULL THEN
    SELECT seller_id INTO NEW.seller_id FROM commerce.bundles WHERE id = NEW.bundle_id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER bundle_items_fill_seller
  BEFORE INSERT ON commerce.bundle_items
  FOR EACH ROW EXECUTE FUNCTION commerce.bundle_items_fill_seller();

UPDATE commerce.bundles SET seller_id = (
  SELECT id FROM commerce.sellers WHERE type = 'FIRST_PARTY' ORDER BY is_active DESC, created_at, id LIMIT 1
);
UPDATE commerce.bundle_items i SET seller_id = b.seller_id
  FROM commerce.bundles b WHERE b.id = i.bundle_id;

ALTER TABLE commerce.bundles ALTER COLUMN seller_id SET NOT NULL, ADD UNIQUE (id, seller_id);
-- Keep the original single-column keys for the M2b schema.
ALTER TABLE commerce.bundle_items
  ALTER COLUMN seller_id SET NOT NULL,
  ADD FOREIGN KEY (bundle_id, seller_id) REFERENCES commerce.bundles (id, seller_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD FOREIGN KEY (product_id, seller_id) REFERENCES commerce.products (id, seller_id) ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE commerce.vendor_product_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id uuid NOT NULL REFERENCES commerce.sellers (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  membership_id uuid NOT NULL,
  payload jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  submitted_at timestamptz(3),
  CONSTRAINT vendor_product_drafts_payload_size CHECK (pg_column_size(payload) <= 32768),
  FOREIGN KEY (membership_id, seller_id)
    REFERENCES commerce.seller_memberships (id, seller_id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX vendor_product_drafts_membership_id_seller_id_submitted_at_idx
  ON commerce.vendor_product_drafts (membership_id, seller_id, submitted_at);

-- DR-009. A submitted draft is marked, never deleted by the runtime.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'beautybox_runtime') THEN
    GRANT SELECT, INSERT, UPDATE ON commerce.vendor_product_drafts TO beautybox_runtime;
    REVOKE DELETE, TRUNCATE ON commerce.vendor_product_drafts FROM beautybox_runtime;
  END IF;
END $$;
