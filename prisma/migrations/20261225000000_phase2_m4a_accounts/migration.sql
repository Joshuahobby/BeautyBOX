-- Phase 2 Milestone 4a, Task 1: shopper accounts (DR-199, DR-200, DR-201).
-- The accounts switch, and the tables behind optional shopper sign-in: profiles, sessions, e-mailed
-- codes, order claims, saved addresses, favourites and the reservations that keep a sign-in identity
-- from being granted again while it is being deleted.
--
-- Runs in one transaction (DR-037). The new settings column has a constant default and the new tables
-- are unknown to the live M3c build, so that build keeps reading and writing exactly as before.

-- Acquire table locks up front with NOWAIT so a settings save, an order or a product write in flight
-- can never form a lock cycle with ALTER TABLE or foreign-key validation. On contention, the migration
-- rolls back immediately with 55P03 and can be retried cleanly.
LOCK TABLE commerce.settings_versions IN ACCESS EXCLUSIVE MODE NOWAIT;
LOCK TABLE commerce.orders, commerce.products IN SHARE ROW EXCLUSIVE MODE NOWAIT;

-- ---------------------------------------------------------------- settings_versions

-- Off by default: without it there is no sign-in page, no account API and no change to guest checkout.
ALTER TABLE commerce.settings_versions
  ADD COLUMN shopper_accounts_enabled boolean NOT NULL DEFAULT false;

-- ---------------------------------------------------------------- customer_profiles

-- One verified e-mail address is one account. Deleting an account clears every personal field and
-- keeps the row, because order claims point at it.
CREATE TABLE commerce.customer_profiles (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  email text,
  display_name text,
  google_subject text,
  -- The Supabase user a Google sign-in created. Kept only so that deleting the account can delete it.
  supabase_user_id uuid,
  deleted_at timestamptz(3),
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT customer_profiles_pkey PRIMARY KEY (id),
  CONSTRAINT customer_profiles_email_check CHECK (
    email IS NULL OR (email = lower(btrim(email)) AND char_length(email) BETWEEN 3 AND 254)
  ),
  CONSTRAINT customer_profiles_display_name_check CHECK (display_name IS NULL OR char_length(display_name) BETWEEN 1 AND 80),
  CONSTRAINT customer_profiles_google_subject_check CHECK (google_subject IS NULL OR char_length(google_subject) BETWEEN 1 AND 255),
  CONSTRAINT customer_profiles_version_check CHECK (version >= 1),
  -- An active account has its address; a deleted one names nobody.
  CONSTRAINT customer_profiles_deleted_check CHECK (
    (deleted_at IS NULL AND email IS NOT NULL)
    OR (deleted_at IS NOT NULL AND email IS NULL AND display_name IS NULL AND google_subject IS NULL AND supabase_user_id IS NULL)
  )
);
CREATE UNIQUE INDEX customer_profiles_active_email_key ON commerce.customer_profiles (email) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX customer_profiles_google_subject_key ON commerce.customer_profiles (google_subject);
CREATE INDEX customer_profiles_supabase_user_id_idx ON commerce.customer_profiles (supabase_user_id) WHERE supabase_user_id IS NOT NULL;

-- ---------------------------------------------------------------- customer_sessions

-- The bb_account cookie holds a random token; only its keyed hash is stored.
CREATE TABLE commerce.customer_sessions (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL,
  token_hash text NOT NULL,
  method text NOT NULL,
  expires_at timestamptz(3) NOT NULL,
  revoked_at timestamptz(3),
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT customer_sessions_pkey PRIMARY KEY (id),
  CONSTRAINT customer_sessions_customer_id_fkey FOREIGN KEY (customer_id)
    REFERENCES commerce.customer_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT customer_sessions_method_check CHECK (method IN ('EMAIL_CODE', 'GOOGLE'))
);
CREATE UNIQUE INDEX customer_sessions_token_hash_key ON commerce.customer_sessions (token_hash);
CREATE INDEX customer_sessions_customer_id_idx ON commerce.customer_sessions (customer_id);
CREATE INDEX customer_sessions_expires_at_idx ON commerce.customer_sessions (expires_at);
-- For clearing sessions that were ended early; open ones are not in it.
CREATE INDEX customer_sessions_revoked_at_idx ON commerce.customer_sessions (revoked_at) WHERE revoked_at IS NOT NULL;

-- ---------------------------------------------------------------- customer_codes

-- A 6-digit code, stored only as a keyed hash and bound to one purpose and one browser.
CREATE TABLE commerce.customer_codes (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  purpose text NOT NULL,
  email text NOT NULL,
  browser_hash text NOT NULL,
  customer_id uuid,
  order_id uuid,
  code_mac text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  expires_at timestamptz(3) NOT NULL,
  consumed_at timestamptz(3),
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT customer_codes_pkey PRIMARY KEY (id),
  CONSTRAINT customer_codes_customer_id_fkey FOREIGN KEY (customer_id)
    REFERENCES commerce.customer_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT customer_codes_order_id_fkey FOREIGN KEY (order_id)
    REFERENCES commerce.orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT customer_codes_purpose_check CHECK (purpose IN ('SIGN_IN', 'CLAIM_ORDER', 'DELETE_ACCOUNT', 'CONNECT_GOOGLE')),
  CONSTRAINT customer_codes_attempts_check CHECK (attempts BETWEEN 0 AND 5)
);
CREATE INDEX customer_codes_browser_hash_purpose_idx ON commerce.customer_codes (browser_hash, purpose, created_at DESC);
CREATE INDEX customer_codes_customer_id_idx ON commerce.customer_codes (customer_id);
CREATE INDEX customer_codes_order_id_idx ON commerce.customer_codes (order_id);
CREATE INDEX customer_codes_expires_at_idx ON commerce.customer_codes (expires_at);

-- ---------------------------------------------------------------- order_claims

-- An order joins an account only through a claim (DR-200). A claim ends; it is never deleted.
CREATE TABLE commerce.order_claims (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  proof text NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_at timestamptz(3),
  revoked_reason text,

  CONSTRAINT order_claims_pkey PRIMARY KEY (id),
  CONSTRAINT order_claims_order_id_fkey FOREIGN KEY (order_id)
    REFERENCES commerce.orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT order_claims_customer_id_fkey FOREIGN KEY (customer_id)
    REFERENCES commerce.customer_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT order_claims_proof_check CHECK (proof IN ('GUEST_SESSION', 'ORDER_SESSION', 'EMAIL_CODE', 'CHECKOUT')),
  CONSTRAINT order_claims_revoked_check CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL))
);
-- The first claim wins; once it ends the order can be claimed again.
CREATE UNIQUE INDEX order_claims_one_active_per_order_key ON commerce.order_claims (order_id) WHERE revoked_at IS NULL;
-- Order history, the newest first.
CREATE INDEX order_claims_customer_active_idx ON commerce.order_claims (customer_id, created_at DESC, id) WHERE revoked_at IS NULL;
-- The active claim of an order, or else the one that ended last, whenever it is paid.
CREATE INDEX order_claims_order_id_revoked_at_idx ON commerce.order_claims (order_id, revoked_at);

-- ---------------------------------------------------------------- customer_addresses

CREATE TABLE commerce.customer_addresses (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL,
  label text NOT NULL,
  recipient_name text NOT NULL,
  recipient_phone text NOT NULL,
  lat numeric(9, 6) NOT NULL,
  lng numeric(9, 6) NOT NULL,
  landmark text,
  instructions text,
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT customer_addresses_pkey PRIMARY KEY (id),
  CONSTRAINT customer_addresses_customer_id_fkey FOREIGN KEY (customer_id)
    REFERENCES commerce.customer_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT customer_addresses_point_check CHECK (lat BETWEEN -90 AND 90 AND lng BETWEEN -180 AND 180)
);
CREATE INDEX customer_addresses_customer_id_idx ON commerce.customer_addresses (customer_id);
CREATE UNIQUE INDEX customer_addresses_one_default_key ON commerce.customer_addresses (customer_id) WHERE is_default;

-- ---------------------------------------------------------------- customer_favorites

CREATE TABLE commerce.customer_favorites (
  customer_id uuid NOT NULL,
  product_id uuid NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT customer_favorites_pkey PRIMARY KEY (customer_id, product_id),
  CONSTRAINT customer_favorites_customer_id_fkey FOREIGN KEY (customer_id)
    REFERENCES commerce.customer_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT customer_favorites_product_id_fkey FOREIGN KEY (product_id)
    REFERENCES commerce.products (id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX customer_favorites_product_id_idx ON commerce.customer_favorites (product_id);

-- ---------------------------------------------------------------- identity_deletion_reservations

-- While a row is PENDING its Supabase user is about to be deleted, so no seller or staff membership may
-- be granted to it (DR-201). A closed row may drop the user id and keep only the keyed e-mail hash.
CREATE TABLE commerce.identity_deletion_reservations (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  supabase_user_id uuid,
  email_hash text NOT NULL,
  state text NOT NULL DEFAULT 'PENDING',
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT identity_deletion_reservations_pkey PRIMARY KEY (id),
  CONSTRAINT identity_deletion_reservations_state_check CHECK (state IN ('PENDING', 'DONE', 'KEPT_MEMBERSHIP')),
  CONSTRAINT identity_deletion_reservations_attempts_check CHECK (attempts >= 0),
  CONSTRAINT identity_deletion_reservations_pending_check CHECK (state <> 'PENDING' OR supabase_user_id IS NOT NULL)
);
CREATE UNIQUE INDEX identity_deletion_reservations_supabase_user_id_key ON commerce.identity_deletion_reservations (supabase_user_id);
CREATE INDEX identity_deletion_reservations_email_hash_idx ON commerce.identity_deletion_reservations (email_hash) WHERE state = 'PENDING';
CREATE INDEX identity_deletion_reservations_next_attempt_at_idx ON commerce.identity_deletion_reservations (next_attempt_at) WHERE state = 'PENDING';

-- ---------------------------------------------------------------- runtime privileges (DR-009)

-- Rows that are only a sign-in aid or a shopper's own list are deleted; profiles, claims and
-- reservations end but stay. Leave the schema owner's default privileges unchanged.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'beautybox_runtime') THEN
    GRANT SELECT, INSERT, UPDATE ON commerce.customer_profiles, commerce.order_claims,
      commerce.identity_deletion_reservations TO beautybox_runtime;
    REVOKE DELETE, TRUNCATE ON commerce.customer_profiles, commerce.order_claims,
      commerce.identity_deletion_reservations FROM beautybox_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON commerce.customer_sessions, commerce.customer_codes,
      commerce.customer_addresses, commerce.customer_favorites TO beautybox_runtime;
    REVOKE TRUNCATE ON commerce.customer_sessions, commerce.customer_codes,
      commerce.customer_addresses, commerce.customer_favorites FROM beautybox_runtime;
  END IF;
END $$;
