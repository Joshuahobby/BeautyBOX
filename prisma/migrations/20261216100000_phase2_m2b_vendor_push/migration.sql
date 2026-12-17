-- DR-037. Settings written by M2a during a rollback keep seller push off.
ALTER TABLE commerce.settings_versions
  ADD COLUMN vendor_push_enabled boolean NOT NULL DEFAULT false;

-- Existing sellers signed up with a password. A linked identity never opts them in.
-- The constant default fills every existing row with PASSWORD (no table rewrite).
-- Begin sign-up method
ALTER TABLE commerce.seller_memberships
  ADD COLUMN signup_method text DEFAULT 'PASSWORD',
  ADD CONSTRAINT seller_memberships_signup_method
    CHECK (signup_method IS NULL OR signup_method IN ('PASSWORD', 'GOOGLE'));
-- End sign-up method

-- Composite keys make the seller part of every link, including both ends of
-- a delivery. An ownership change must never move an existing subscription.
CREATE UNIQUE INDEX seller_memberships_id_seller_id_key
  ON commerce.seller_memberships (id, seller_id);
CREATE UNIQUE INDEX vendor_notifications_id_seller_id_key
  ON commerce.vendor_notifications (id, seller_id);

CREATE TABLE commerce.vendor_push_enrollments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id uuid NOT NULL REFERENCES commerce.sellers (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  membership_id uuid NOT NULL,
  device_hash text NOT NULL,
  -- Ciphertext. Cleared when the enrolment is revoked or the endpoint is gone.
  subscription text,
  user_agent_family text,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  last_seen_at timestamptz(3) NOT NULL DEFAULT now(),
  revoked_at timestamptz(3),
  CONSTRAINT vendor_push_enrollments_device_hash_format
    CHECK (device_hash COLLATE "C" ~ '^[A-Za-z0-9_-]{43}$'),
  CONSTRAINT vendor_push_enrollments_active_subscription
    CHECK (revoked_at IS NOT NULL OR subscription IS NOT NULL),
  FOREIGN KEY (membership_id, seller_id)
    REFERENCES commerce.seller_memberships (id, seller_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  UNIQUE (id, seller_id),
  UNIQUE (membership_id, device_hash)
);
CREATE INDEX vendor_push_enrollments_seller_id_revoked_at_idx
  ON commerce.vendor_push_enrollments (seller_id, revoked_at);

CREATE TABLE commerce.vendor_push_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id uuid NOT NULL,
  enrollment_id uuid NOT NULL,
  notification_intent_id uuid NOT NULL,
  state text NOT NULL,
  http_status integer,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  CONSTRAINT vendor_push_deliveries_state CHECK (state IN ('SENT', 'GONE', 'FAILED')),
  FOREIGN KEY (enrollment_id, seller_id)
    REFERENCES commerce.vendor_push_enrollments (id, seller_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (notification_intent_id, seller_id)
    REFERENCES commerce.vendor_notifications (id, seller_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  UNIQUE (enrollment_id, notification_intent_id)
);
CREATE INDEX vendor_push_deliveries_notification_intent_id_seller_id_idx
  ON commerce.vendor_push_deliveries (notification_intent_id, seller_id);

-- DR-009. The worker records outcomes and revocations without removing history.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'beautybox_runtime') THEN
    GRANT SELECT, INSERT, UPDATE ON commerce.vendor_push_enrollments, commerce.vendor_push_deliveries TO beautybox_runtime;
    REVOKE DELETE, TRUNCATE ON commerce.vendor_push_enrollments, commerce.vendor_push_deliveries FROM beautybox_runtime;
  END IF;
END $$;
