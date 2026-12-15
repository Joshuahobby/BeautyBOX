-- Phase 2 M0 expansion. The migration runner owns the transaction.
CREATE TYPE "commerce"."SellerType" AS ENUM ('FIRST_PARTY', 'THIRD_PARTY');
CREATE TYPE "commerce"."SellerStatus" AS ENUM ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'SUSPENDED', 'CLOSED');
CREATE TYPE "commerce"."SellerEntityType" AS ENUM ('REGISTERED_BUSINESS', 'INDIVIDUAL');
CREATE TYPE "commerce"."SellerRole" AS ENUM ('OWNER');
CREATE TYPE "commerce"."VendorMfaState" AS ENUM ('OPTIONAL', 'VERIFIED_REQUIRED', 'RECOVERY_PENDING');
CREATE TYPE "commerce"."ProductModerationState" AS ENUM ('NOT_REQUIRED', 'PENDING_REVIEW', 'APPROVED', 'REJECTED', 'SUSPENDED');
CREATE TYPE "commerce"."KycDocType" AS ENUM ('RDB_CERTIFICATE', 'TIN_CERTIFICATE', 'NATIONAL_ID', 'PASSPORT');
CREATE TYPE "commerce"."KycDocStatus" AS ENUM ('QUARANTINED', 'REVIEW_READY', 'APPROVED', 'REJECTED', 'SUPERSEDED', 'PURGED');
ALTER TYPE "commerce"."ActorType" ADD VALUE 'VENDOR';
ALTER TYPE "commerce"."MediaPurpose" ADD VALUE 'VENDOR_KYC';
ALTER TYPE "commerce"."MediaPurpose" ADD VALUE 'SHOP_BRANDING';

ALTER TABLE "commerce"."sellers"
  ADD COLUMN "agreement_accepted_at" TIMESTAMPTZ(3),
  ADD COLUMN "agreement_accepted_by_auth_user_id" UUID,
  ADD COLUMN "agreement_version" TEXT,
  ADD COLUMN "banner_storage_key" TEXT,
  ADD COLUMN "bio" TEXT,
  ADD COLUMN "business_tin_encrypted" TEXT,
  ADD COLUMN "commission_bps_override" INTEGER,
  ADD COLUMN "contact_email" TEXT,
  ADD COLUMN "contact_phone_encrypted" TEXT,
  ADD COLUMN "contact_phone_masked" TEXT,
  ADD COLUMN "entity_type" "commerce"."SellerEntityType",
  ADD COLUMN "is_paused" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "logo_storage_key" TEXT,
  ADD COLUMN "neighborhood" TEXT,
  ADD COLUMN "pause_reason" TEXT,
  ADD COLUMN "payout_account_holder_name" TEXT,
  ADD COLUMN "payout_account_updated_at" TIMESTAMPTZ(3),
  ADD COLUMN "payout_destination_encrypted" TEXT,
  ADD COLUMN "payout_destination_masked" TEXT,
  ADD COLUMN "payout_destination_verified_at" TIMESTAMPTZ(3),
  ADD COLUMN "payout_destination_version" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "payout_hold_active" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "payout_method" TEXT,
  ADD COLUMN "review_note" TEXT,
  ADD COLUMN "reviewed_at" TIMESTAMPTZ(3),
  ADD COLUMN "reviewed_by_staff_id" UUID,
  ADD COLUMN "shop_rating_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "shop_rating_sum" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "slug" TEXT,
  ADD COLUMN "status" "commerce"."SellerStatus" NOT NULL DEFAULT 'APPROVED',
  ADD COLUMN "trusted_auto_publish" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "type" "commerce"."SellerType" NOT NULL DEFAULT 'FIRST_PARTY',
  ADD COLUMN "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "commerce"."settings_versions"
  ADD COLUMN "default_commission_bps" INTEGER NOT NULL DEFAULT 1000,
  ADD COLUMN "extra_stop_delivery_rwf" INTEGER NOT NULL DEFAULT 1000,
  ADD COLUMN "marketplace_enabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "max_vendors_per_order" INTEGER NOT NULL DEFAULT 4,
  ADD COLUMN "min_payout_rwf" INTEGER NOT NULL DEFAULT 5000,
  ADD COLUMN "new_vendor_payout_hold_hours" INTEGER NOT NULL DEFAULT 168,
  ADD COLUMN "same_day_cutoff_kigali" TEXT NOT NULL DEFAULT '16:30',
  ADD COLUMN "shop_closing_buffer_minutes" INTEGER NOT NULL DEFAULT 60,
  ADD COLUMN "trusted_payout_hold_hours" INTEGER NOT NULL DEFAULT 48,
  ADD COLUMN "vendor_accept_sla_minutes" INTEGER NOT NULL DEFAULT 30,
  ADD COLUMN "vendor_signup_enabled" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "commerce"."products"
  ADD COLUMN "moderated_at" TIMESTAMPTZ(3),
  ADD COLUMN "moderated_by_staff_id" UUID,
  ADD COLUMN "moderation_note" TEXT,
  ADD COLUMN "moderation_state" "commerce"."ProductModerationState" NOT NULL DEFAULT 'NOT_REQUIRED',
  ADD COLUMN "product_rating_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "product_rating_sum" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "commerce"."orders"
  ADD COLUMN "primary_seller_id" UUID;

ALTER TABLE "commerce"."fulfillments"
  ADD COLUMN "delivered_confirmed_at" TIMESTAMPTZ(3),
  ADD COLUMN "sequence" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "commerce"."media_uploads"
  ADD COLUMN "created_by_auth_user_id" UUID,
  ADD COLUMN "seller_id" UUID,
  ALTER COLUMN "created_by_staff_id" DROP NOT NULL;

CREATE TABLE "commerce"."seller_memberships" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "seller_id" UUID NOT NULL,
    "auth_user_id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "display_name" TEXT NOT NULL,
    "role" "commerce"."SellerRole" NOT NULL DEFAULT 'OWNER',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "mfa_state" "commerce"."VendorMfaState" NOT NULL DEFAULT 'OPTIONAL',
    "credential_epoch" INTEGER NOT NULL DEFAULT 1,
    "role_version" INTEGER NOT NULL DEFAULT 1,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "seller_memberships_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "commerce"."seller_kyc_documents" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "seller_id" UUID NOT NULL,
    "doc_type" "commerce"."KycDocType" NOT NULL,
    "status" "commerce"."KycDocStatus" NOT NULL DEFAULT 'QUARANTINED',
    "quarantine_storage_key" TEXT,
    "reviewed_storage_key" TEXT,
    "artifact_digest_sha256" TEXT,
    "mime_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "uploaded_by_auth_user_id" UUID NOT NULL,
    "reviewed_by_staff_id" UUID,
    "reviewed_at" TIMESTAMPTZ(3),
    "rejection_reason" TEXT,
    "purged_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "seller_kyc_documents_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "commerce"."step_up_challenges" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "actor_auth_user_id" UUID NOT NULL,
    "session_id" TEXT NOT NULL,
    "credential_epoch" INTEGER NOT NULL,
    "seller_id" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "resource_id" TEXT,
    "expected_version" INTEGER,
    "channel" TEXT NOT NULL DEFAULT 'EMAIL',
    "code_mac" TEXT NOT NULL,
    "bound_payload_hash" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "consumed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "step_up_challenges_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "commerce"."vendor_notifications" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "seller_id" UUID NOT NULL,
    "event_type" TEXT NOT NULL,
    "dedupe_key" TEXT NOT NULL,
    "channel" TEXT NOT NULL DEFAULT 'EMAIL',
    "recipient_email" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'QUEUED',
    "sent_at" TIMESTAMPTZ(3),
    "failed_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vendor_notifications_pkey" PRIMARY KEY ("id")
);

-- Keep the Phase 1 uniqueness rules during the rollback window (DR-037).
CREATE UNIQUE INDEX "seller_memberships_auth_user_id_key" ON "commerce"."seller_memberships"("auth_user_id");
CREATE INDEX "seller_memberships_seller_id_idx" ON "commerce"."seller_memberships"("seller_id");
CREATE INDEX "seller_kyc_documents_seller_id_status_idx" ON "commerce"."seller_kyc_documents"("seller_id", "status");
CREATE INDEX "seller_kyc_documents_reviewed_by_staff_id_idx" ON "commerce"."seller_kyc_documents"("reviewed_by_staff_id");
CREATE INDEX "step_up_challenges_seller_id_idx" ON "commerce"."step_up_challenges"("seller_id");
CREATE UNIQUE INDEX "vendor_notifications_dedupe_key_key" ON "commerce"."vendor_notifications"("dedupe_key");
CREATE INDEX "vendor_notifications_seller_id_created_at_idx" ON "commerce"."vendor_notifications"("seller_id", "created_at" DESC);
CREATE UNIQUE INDEX "sellers_slug_key" ON "commerce"."sellers"("slug");
CREATE INDEX "sellers_reviewed_by_staff_id_idx" ON "commerce"."sellers"("reviewed_by_staff_id");
CREATE INDEX "products_moderated_by_staff_id_idx" ON "commerce"."products"("moderated_by_staff_id");
CREATE INDEX "products_seller_id_publish_state_moderation_state_updated_a_idx" ON "commerce"."products"("seller_id", "publish_state", "moderation_state", "updated_at" DESC, "id");
CREATE INDEX "orders_primary_seller_id_idx" ON "commerce"."orders"("primary_seller_id");
CREATE UNIQUE INDEX "fulfillments_order_id_sequence_key" ON "commerce"."fulfillments"("order_id", "sequence");
CREATE INDEX "media_uploads_seller_id_idx" ON "commerce"."media_uploads"("seller_id");

ALTER TABLE "commerce"."sellers"
  ADD CONSTRAINT "sellers_reviewed_by_staff_id_fkey" FOREIGN KEY ("reviewed_by_staff_id")
  REFERENCES "commerce"."staff_members"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "commerce"."seller_memberships"
  ADD CONSTRAINT "seller_memberships_seller_id_fkey" FOREIGN KEY ("seller_id")
  REFERENCES "commerce"."sellers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "commerce"."seller_kyc_documents"
  ADD CONSTRAINT "seller_kyc_documents_seller_id_fkey" FOREIGN KEY ("seller_id")
  REFERENCES "commerce"."sellers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "commerce"."seller_kyc_documents"
  ADD CONSTRAINT "seller_kyc_documents_reviewed_by_staff_id_fkey" FOREIGN KEY ("reviewed_by_staff_id")
  REFERENCES "commerce"."staff_members"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "commerce"."step_up_challenges"
  ADD CONSTRAINT "step_up_challenges_seller_id_fkey" FOREIGN KEY ("seller_id")
  REFERENCES "commerce"."sellers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "commerce"."vendor_notifications"
  ADD CONSTRAINT "vendor_notifications_seller_id_fkey" FOREIGN KEY ("seller_id")
  REFERENCES "commerce"."sellers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "commerce"."products"
  ADD CONSTRAINT "products_moderated_by_staff_id_fkey" FOREIGN KEY ("moderated_by_staff_id")
  REFERENCES "commerce"."staff_members"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "commerce"."orders"
  ADD CONSTRAINT "orders_primary_seller_id_fkey" FOREIGN KEY ("primary_seller_id")
  REFERENCES "commerce"."sellers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "commerce"."media_uploads"
  ADD CONSTRAINT "media_uploads_seller_id_fkey" FOREIGN KEY ("seller_id")
  REFERENCES "commerce"."sellers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE UNIQUE INDEX dispatch_locations_one_active_per_seller
  ON commerce.dispatch_locations (seller_id) WHERE is_active;
CREATE INDEX step_up_challenges_active_idx
  ON commerce.step_up_challenges (actor_auth_user_id, action, expires_at) WHERE consumed_at IS NULL;

ALTER TABLE commerce.media_uploads
  ADD CONSTRAINT media_uploads_exclusive_actor CHECK (
    (created_by_staff_id IS NOT NULL AND created_by_auth_user_id IS NULL AND seller_id IS NULL)
    OR (created_by_staff_id IS NULL AND created_by_auth_user_id IS NOT NULL AND seller_id IS NOT NULL)
  );

ALTER TABLE commerce.sellers
  ADD CONSTRAINT sellers_commission_range CHECK (
    commission_bps_override IS NULL OR commission_bps_override BETWEEN 0 AND 5000
  ),
  ADD CONSTRAINT sellers_rating_nonnegative CHECK (shop_rating_sum >= 0 AND shop_rating_count >= 0);

ALTER TABLE commerce.products
  ADD CONSTRAINT products_rating_nonnegative CHECK (product_rating_sum >= 0 AND product_rating_count >= 0);

ALTER TABLE commerce.settings_versions
  ADD CONSTRAINT settings_marketplace_bounds CHECK (
    default_commission_bps BETWEEN 0 AND 5000
    AND extra_stop_delivery_rwf >= 0
    AND max_vendors_per_order BETWEEN 1 AND 8
    AND vendor_accept_sla_minutes BETWEEN 5 AND 240
    AND trusted_payout_hold_hours BETWEEN 0 AND 720
    AND new_vendor_payout_hold_hours BETWEEN trusted_payout_hold_hours AND 720
    AND min_payout_rwf >= 1000
    AND shop_closing_buffer_minutes BETWEEN 15 AND 240
  );

ALTER TABLE commerce.seller_kyc_documents
  ADD CONSTRAINT seller_kyc_documents_size CHECK (size_bytes > 0 AND size_bytes <= 10485760);

ALTER TABLE commerce.step_up_challenges
  ADD CONSTRAINT step_up_challenges_attempts CHECK (attempts BETWEEN 0 AND 5),
  ADD CONSTRAINT step_up_challenges_channel CHECK (channel IN ('EMAIL'));

-- Begin backfill
UPDATE commerce.sellers
SET slug = 'beautybox', type = 'FIRST_PARTY', status = 'APPROVED'
WHERE slug IS NULL AND id = (
  SELECT seller_id FROM commerce.dispatch_locations ORDER BY created_at ASC LIMIT 1
);

UPDATE commerce.orders SET primary_seller_id = seller_id WHERE primary_seller_id IS NULL;
-- End backfill

-- DR-009. Leave the schema owner's default privileges unchanged.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'beautybox_runtime') THEN
    GRANT SELECT, INSERT, UPDATE ON commerce.seller_memberships, commerce.seller_kyc_documents,
      commerce.step_up_challenges, commerce.vendor_notifications TO beautybox_runtime;
    REVOKE DELETE ON commerce.seller_memberships, commerce.seller_kyc_documents,
      commerce.step_up_challenges, commerce.vendor_notifications FROM beautybox_runtime;
  END IF;
END $$;
