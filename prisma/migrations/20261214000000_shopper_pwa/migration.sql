-- DR-144. Existing versions and the previous application keep every capability off.
ALTER TABLE commerce.settings_versions
  ADD COLUMN "pwa_install" boolean NOT NULL DEFAULT false,
  ADD COLUMN "pwa_browse" boolean NOT NULL DEFAULT false,
  ADD COLUMN "pwa_cart" boolean NOT NULL DEFAULT false,
  ADD COLUMN "pwa_recovery" boolean NOT NULL DEFAULT false,
  ADD COLUMN "pwa_push" boolean NOT NULL DEFAULT false;

ALTER TYPE commerce."JobType" ADD VALUE IF NOT EXISTS 'PUSH_SEND';

CREATE TABLE commerce.push_enrollments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES commerce.orders(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  device_hash text NOT NULL,
  subscription text,
  locale text NOT NULL CHECK (locale IN ('en', 'fr')),
  expires_at timestamptz(3) NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  UNIQUE (order_id, device_hash)
);
CREATE INDEX push_enrollments_device_hash_idx ON commerce.push_enrollments(device_hash);
CREATE INDEX push_enrollments_expires_at_idx ON commerce.push_enrollments(expires_at);

-- An in-flight lease lost after dispatch has an unknown outcome. Never send it twice.
CREATE TABLE commerce.push_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enrollment_id uuid NOT NULL REFERENCES commerce.push_enrollments(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  event text NOT NULL CHECK (event IN ('PAYMENT','CONFIRMED','DISPATCHED','DELIVERED','CANCELLED')),
  state text NOT NULL DEFAULT 'QUEUED' CHECK (state IN ('QUEUED','SENDING','ACCEPTED','STOPPED','UNKNOWN')),
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  UNIQUE (enrollment_id, event)
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'beautybox_runtime') THEN
    GRANT SELECT, INSERT, UPDATE ON commerce.push_enrollments, commerce.push_deliveries TO beautybox_runtime;
  END IF;
END $$;
