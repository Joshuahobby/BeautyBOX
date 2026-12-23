import Link from "next/link";
import { Notice } from "@/components/ui/Notice";
import { ButtonLink } from "@/components/ui/Button";
import { missingLabel, SELLER_STATUS_LABEL, SELLER_STATUS_TONE } from "@/components/vendor/labels";
import { NoVendorAccess } from "@/components/vendor/NoVendorAccess";
import { ORDER_COPY, waitingOrdersLabel } from "@/components/vendor/order-labels";
import { VendorAlertsButton } from "@/components/vendor/VendorAlertsButton";
import styles from "@/components/vendor/Vendor.module.css";
import { getVendorOnboarding } from "@/modules/vendors/onboarding";
import { vendorMfaStatus } from "@/modules/vendors/mfa";
import { countWaitingVendorOrders } from "@/modules/vendors/orders";
import { vendorAppConfig } from "@/modules/vendors/push";
import { vendorWorkspaceAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

const BADGE = { ok: styles.badgeOk, warn: styles.badgeWarn, danger: styles.badgeDanger, plain: styles.badge } as const;

export default async function VendorOverviewPage() {
  const access = await vendorWorkspaceAccess();
  if (access.kind !== "OK") return <NoVendorAccess />;
  const [shop, mfa, app] = await Promise.all([getVendorOnboarding(access.vendor), vendorMfaStatus(access.vendor), vendorAppConfig()]);
  const editable = shop.status === "DRAFT" || shop.status === "REJECTED";
  // Only an approved shop has orders; they wait until the shop accepts them.
  const waitingOrders = shop.status === "APPROVED" ? await countWaitingVendorOrders(access.vendor) : 0;
  return (
    <div className={styles.stack}>
      <div className={styles.row}>
        <h1 className="page-title">{shop.shopName}</h1>
        <span className={BADGE[SELLER_STATUS_TONE[shop.status] ?? "plain"]}>{SELLER_STATUS_LABEL[shop.status] ?? shop.status}</span>
      </div>

      {shop.status === "REJECTED" ? (
        <Notice tone="warning" title="BeautyBOX asked for changes to your application" role="status" actions={<ButtonLink href="/sell">Update your application</ButtonLink>}>
          {shop.reviewNote ? <p>{shop.reviewNote}</p> : <p>Open your application to see what to fix, then send it again.</p>}
        </Notice>
      ) : null}
      {shop.status === "DRAFT" ? (
        <Notice title="Your application is not sent yet" actions={<ButtonLink href="/sell">Continue your application</ButtonLink>}>
          <p>Finish the four steps and send it for review. We save your progress as you go.</p>
        </Notice>
      ) : null}
      {shop.status === "PENDING_APPROVAL" ? (
        <Notice title="We are reviewing your application" role="status">
          <p>We will email you at {shop.contactEmail ?? "your account address"} when there is a decision. You cannot change the application while it is being reviewed.</p>
        </Notice>
      ) : null}
      {shop.status === "APPROVED" ? <Notice tone="success" title="Your shop is approved" role="status" /> : null}
      {waitingOrders > 0 ? (
        <Notice title={ORDER_COPY.waitingTitle} actions={<ButtonLink href="/vendor/orders">{ORDER_COPY.openOrders}</ButtonLink>}>
          <p className="tabular">{waitingOrdersLabel(waitingOrders)}</p>
        </Notice>
      ) : null}

      <section className={styles.fieldset} aria-labelledby="readiness-title">
        <h2 id="readiness-title" className="section-title">Application checklist</h2>
        {shop.readiness.complete ? (
          <p>Everything we need is in place.</p>
        ) : (
          <>
            <p>Still needed before you can send your application:</p>
            <ul className={styles.list}>
              {shop.readiness.missing.map((key) => (
                <li key={key}>{missingLabel(key)}</li>
              ))}
            </ul>
          </>
        )}
        {editable ? (
          <div>
            <ButtonLink href="/sell" variant="secondary">
              Open the application
            </ButtonLink>
          </div>
        ) : null}
      </section>

      <section className={styles.fieldset} aria-labelledby="security-title">
        <h2 id="security-title" className="section-title">Account security</h2>
        <p>
          <span className={mfa.sessionVerified ? styles.badgeOk : styles.badgeWarn}>
            {mfa.mfaState === "RECOVERY_PENDING"
              ? "Set up two-step verification again"
              : mfa.sessionVerified
                ? "Two-step verification is on"
                : "Two-step verification is not set up"}
          </span>
        </p>
        <p className={styles.lead}>Two-step verification protects your payouts with a code from an authenticator app on your phone.</p>
        <div>
          <Link href="/vendor/mfa" className={`label-text ${styles.actionLink}`}>
            {mfa.sessionVerified ? "Review two-step verification" : "Set up two-step verification"}
          </Link>
        </div>
      </section>

      {/* The whole section shows only while seller push is on and this browser can receive alerts. */}
      <VendorAlertsButton pushKey={app.pushKey} />
    </div>
  );
}
