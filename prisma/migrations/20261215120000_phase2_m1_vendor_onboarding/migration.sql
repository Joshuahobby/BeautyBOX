-- PostgreSQL only allows use of the new job labels after this transaction commits.
ALTER TYPE "commerce"."JobType" ADD VALUE IF NOT EXISTS 'VENDOR_NOTIFICATION_SEND';
ALTER TYPE "commerce"."JobType" ADD VALUE IF NOT EXISTS 'KYC_PURGE';

-- CONTRACT #1. M0's per-seller active dispatch index remains in force.
DROP INDEX IF EXISTS "commerce"."sellers_one_active";
DROP INDEX IF EXISTS "commerce"."dispatch_locations_one_active";

ALTER TABLE "commerce"."sellers"
  ADD COLUMN "onboarding_step" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "resubmit_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "last_submitted_at" TIMESTAMPTZ(3),
  ADD COLUMN "draft_dispatch" JSONB,
  -- The name on the seller's ID or certificate, compared with the payout account holder.
  ADD COLUMN "kyc_holder_name" TEXT,
  ADD CONSTRAINT sellers_kyc_holder_name CHECK (kyc_holder_name IS NULL OR char_length(kyc_holder_name) BETWEEN 2 AND 100),
  ADD CONSTRAINT sellers_slug_format CHECK (
    slug IS NULL OR (char_length(slug) BETWEEN 3 AND 60 AND slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$')
  ),
  ADD CONSTRAINT sellers_onboarding_step CHECK (onboarding_step BETWEEN 1 AND 4),
  ADD CONSTRAINT sellers_resubmit_nonnegative CHECK (resubmit_count >= 0);

ALTER TABLE "commerce"."seller_kyc_documents"
  ADD COLUMN "artifact_pages" INTEGER,
  ADD CONSTRAINT seller_kyc_documents_pages CHECK (artifact_pages IS NULL OR artifact_pages BETWEEN 1 AND 10);

ALTER TABLE "commerce"."settings_versions"
  ADD CONSTRAINT settings_same_day_cutoff_format CHECK (
    same_day_cutoff_kigali ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
  );

ALTER TABLE "commerce"."vendor_notifications"
  ADD CONSTRAINT vendor_notifications_state_check CHECK (state IN ('QUEUED', 'SENDING', 'SENT', 'FAILED', 'UNKNOWN')),
  ADD CONSTRAINT vendor_notifications_channel_check CHECK (channel = 'EMAIL');

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'beautybox_runtime') THEN
    REVOKE TRUNCATE ON commerce.sellers, commerce.dispatch_locations, commerce.seller_memberships,
      commerce.seller_kyc_documents, commerce.step_up_challenges, commerce.vendor_notifications
      FROM beautybox_runtime;
  END IF;
END $$;
