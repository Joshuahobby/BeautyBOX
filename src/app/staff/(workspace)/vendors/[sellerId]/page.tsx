import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionDialog } from "@/components/staff/ActionDialog";
import { CloseShopDialog } from "@/components/staff/CloseShopDialog";
import { formatKigaliDate, MARKETPLACE_OFF_NOTE, visibilityAction } from "@/components/staff/marketplace-labels";
import { VendorCommercialDialog, VendorKycDocuments, VendorStatementDownload } from "@/components/staff/VendorDetailClient";
import { Notice } from "@/components/ui/Notice";
import { ENTITY_TYPE_LABEL, missingLabel, PAYOUT_METHOD_LABEL, percentFromBasisPoints, SELLER_STATUS_LABEL, SELLER_STATUS_TONE } from "@/components/vendor/labels";
import { approvalDocuments } from "@/lib/vendor-review";
import { describeHours } from "@/lib/weekly-hours";
import { formatKigaliDateTime } from "@/messages";
import { listStatementMonths } from "@/modules/ledger/statements";
import { formatRwf } from "@/modules/shared/money";
import { currentSettings } from "@/modules/settings/settings";
import { DomainError } from "@/modules/shared/errors";
import { can } from "@/modules/staff/capabilities";
import { getStaffPickupAddress } from "@/modules/staff/pickup-address";
import { canViewKycHolderName, getStaffVendorDetail, kycPageBytes } from "@/modules/staff/vendors";
import { CLOSE_NOTICE_DAYS } from "@/modules/vendors/close-shop";
import { staffPageAccess } from "@/server/staff-page";
import styles from "@/components/staff/Vendors.module.css";
import local from "@/components/staff/Marketplace.module.css";

export const dynamic = "force-dynamic";

const BADGE = { ok: styles.badgeOk, warn: styles.badgeWarn, danger: styles.badgeDanger, plain: styles.badge } as const;

export default async function VendorDetailPage({ params }: { params: Promise<{ sellerId: string }> }) {
  const access = await staffPageAccess("vendors.read");
  if (access.kind === "NONE") return null;
  if (access.kind === "FORBIDDEN") return <Notice tone="warning" title="Your role does not include seller shops." />;
  const { sellerId } = await params;
  const detail = await getStaffVendorDetail(access.staff, sellerId).catch((cause: unknown) => {
    if (cause instanceof DomainError && cause.code === "NOT_FOUND") notFound();
    throw cause;
  });
  const role = access.staff.role;
  const pageBytes = detail.canViewKyc ? await kycPageBytes(access.staff, detail.sellerId, detail.kycDocuments.map((doc) => doc.docId)) : {};
  const documents = detail.kycDocuments.map((doc) => ({ ...doc, pageBytes: pageBytes[doc.docId] ?? null }));
  const canApprove = can(role, "vendors.approve");
  const canConfigure = can(role, "vendors.configureCommercial");
  const canResetMfa = can(role, "staff.manage");
  // Only an administrator gives or withdraws BeautyBOX's consent for the owner of a closed shop to apply again (DR-224).
  const canGiveNewShopConsent = can(role, "vendors.close");
  const statementMonths = can(role, "payouts.read") ? await listStatementMonths(detail.sellerId) : null;
  // Pilot visibility and payout verification (Phase 2 M3b-2, spec §7.0 and §7.3).
  const { marketplaceEnabled } = await currentSettings();
  const visibility = canConfigure ? visibilityAction(detail, marketplaceEnabled) : null;
  const payoutToVerify = can(role, "payouts.execute") && (detail.status === "APPROVED" || detail.status === "CLOSED") && detail.payoutDestinationVerifiedAt === null ? detail.payout : null;
  // A request to move the pickup address, with what is still waiting to be collected from the old one (DR-213).
  const pickup = await getStaffPickupAddress(access.staff, detail.sellerId);
  const pickupDecision = (value: "APPROVE" | "REJECT") => ({
    endpoint: `/staff/vendors/${detail.sellerId}/pickup-address/${pickup.pending!.id}/decision`,
    staticBody: { expectedVersion: pickup.pending!.version, decision: value },
  });
  const where = (place: { label: string; addressText: string; lat: number; lng: number }) => `${place.label}, ${place.addressText} (pin ${place.lat}, ${place.lng})`;
  const gaps = detail.readiness.missing.map(missingLabel);
  const approveWarnings = [
    gaps.length ? `Still missing: ${gaps.join(", ")}.` : "",
    detail.holderNameMismatch ? "The name on the documents and the name on the payout account are different." : "",
  ].filter(Boolean);
  const decision = (value: "APPROVE" | "REJECT" | "SUSPEND" | "RESUME") => ({
    endpoint: `/staff/vendors/${detail.sellerId}/decision`,
    staticBody: { expectedVersion: detail.version, decision: value },
  });

  return (
    <div className={styles.workspace}>
      <Link href="/staff/vendors" className={styles.back}>
        Back to seller shops
      </Link>
      <div className={styles.titleRow}>
        <h1 className="page-title">{detail.shopName}</h1>
        <span className={BADGE[SELLER_STATUS_TONE[detail.status] ?? "plain"]}>{SELLER_STATUS_LABEL[detail.status] ?? detail.status}</span>
        {detail.isPaused ? <span className={styles.badgeWarn}>Orders paused</span> : null}
        {detail.payoutHoldActive ? <span className={styles.badgeWarn}>Payout hold active</span> : null}
      </div>

      {detail.reviewNote && (detail.status === "REJECTED" || detail.status === "SUSPENDED") ? (
        <Notice tone="warning" title="Last note sent to the seller">
          <p>{detail.reviewNote}</p>
        </Notice>
      ) : null}
      {detail.payoutHoldActive ? (
        <Notice tone="warning" title="Payouts to this seller are on hold">
          <p>No payout is released until the hold is lifted. A two-step verification reset places this hold.</p>
        </Notice>
      ) : null}
      {detail.pauseReason ? (
        <Notice tone="warning" title={detail.status === "CLOSED" ? "Why the shop was closed" : "Why orders are paused"}>
          <p>{detail.pauseReason}</p>
        </Notice>
      ) : null}
      {detail.earlierShops.length > 0 ? (
        <Notice tone="info" title={detail.earlierShops.length === 1 ? "The owner had a shop on BeautyBOX before" : "The owner had shops on BeautyBOX before"}>
          <ul>
            {detail.earlierShops.map((shop) => (
              <li key={shop.sellerId}>
                <Link href={`/staff/vendors/${shop.sellerId}`}>{shop.name}</Link>
                {shop.closeReason ? `: ${shop.closeReason.replace(/\.$/, "")}.` : shop.closedByShop ? ": closed by the owner." : ": closed by BeautyBOX."}
                {` The owner applied again on ${formatKigaliDateTime(shop.until)}.`}
              </li>
            ))}
          </ul>
        </Notice>
      ) : null}
      {detail.laterShop ? (
        <Notice tone="info" title="The owner has applied with a new shop">
          <p>
            The owner now signs in for <Link href={`/staff/vendors/${detail.laterShop.sellerId}`}>{detail.laterShop.name}</Link> ({SELLER_STATUS_LABEL[detail.laterShop.status] ?? detail.laterShop.status}) and can still read this shop&apos;s money and statements. Reset two-step verification from that shop&apos;s page.
          </p>
        </Notice>
      ) : null}
      {detail.negativeBalanceSince ? (
        <Notice tone="warning" title="Shop owes BeautyBOX money">
          <p>
            Balance has been below zero since {formatKigaliDateTime(detail.negativeBalanceSince)}. Faster payout is removed when money is owed for more than 14 days.
          </p>
        </Notice>
      ) : null}

      <section className={styles.panel} aria-labelledby="vendor-summary">
        <h2 id="vendor-summary">Shop</h2>
        <dl className={styles.facts}>
          <div><dt>Shop web link</dt><dd>{detail.slug ?? "Not chosen yet"}</dd></div>
          <div><dt>Type of seller</dt><dd>{detail.entityType ? ENTITY_TYPE_LABEL[detail.entityType] : "Not chosen yet"}</dd></div>
          <div><dt>Area</dt><dd>{detail.neighborhood ?? "Not chosen yet"}</dd></div>
          <div><dt>Contact email</dt><dd>{detail.contactEmail ?? "None"}</dd></div>
          <div><dt>Contact phone</dt><dd>{detail.contactPhoneMasked ?? "Not set"}</dd></div>
          <div><dt>Business TIN</dt><dd>{detail.businessTinMasked ?? "Not set"}</dd></div>
          <div><dt>Dispatch location</dt><dd>{detail.dispatch ? `${detail.dispatch.label}, ${detail.dispatch.addressText}` : "Not set"}</dd></div>
          <div><dt>Opening hours</dt><dd>{detail.dispatch?.hours ? describeHours(detail.dispatch.hours) : "Not set"}</dd></div>
          <div>
            <dt>Visible to shoppers</dt>
            <dd>
              {detail.visibleToShoppers ? "On" : "Off"}
              {marketplaceEnabled ? null : <span className={local.factNote}>{MARKETPLACE_OFF_NOTE}</span>}
            </dd>
          </div>
          <div><dt>Payout</dt><dd>{detail.payout ? `${PAYOUT_METHOD_LABEL[detail.payout.method] ?? "Payout"} to ${detail.payout.destinationMasked}, ${detail.payout.accountHolderName}` : "Not set"}</dd></div>
          <div>
            <dt>Payout destination verification</dt>
            <dd>{detail.payoutDestinationVerifiedAt ? `Verified ${formatKigaliDate(detail.payoutDestinationVerifiedAt)}` : "Not verified yet"}</dd>
          </div>
          <div>
            <dt>Seller agreement</dt>
            <dd>{detail.agreement ? `Version ${detail.agreement.version}, accepted ${formatKigaliDateTime(detail.agreement.acceptedAt)}` : "Not accepted"}</dd>
          </div>
          <div><dt>Application sent</dt><dd>{detail.lastSubmittedAt ? formatKigaliDateTime(detail.lastSubmittedAt) : "Not sent yet"}</dd></div>
          <div><dt>Commission</dt><dd>{detail.commissionBpsOverride === null ? "Standard rate" : `${percentFromBasisPoints(detail.commissionBpsOverride)} for this shop`}</dd></div>
          <div><dt>Products approved without review</dt><dd>{detail.trustedAutoPublish ? "On" : "Off"}</dd></div>
          <div><dt>Faster payout (48 hours after delivery)</dt><dd>{detail.fastPayoutEnabled ? "On" : "Off"}</dd></div>
        </dl>
        {detail.bio ? <p>{detail.bio}</p> : null}
      </section>

      {pickup.pending ? (
        <section className={styles.panel} aria-labelledby="vendor-pickup-change">
          <h2 id="vendor-pickup-change">Pickup address change</h2>
          <p>
            The shop asked on {formatKigaliDateTime(pickup.pending.createdAt)} to move its pickup address, with an e-mailed code.
            The old address stays in use until you confirm. Confirming makes every delivery quote made from the old pin stop working.
          </p>
          <dl className={styles.facts}>
            <div><dt>Now</dt><dd>{pickup.current ? where(pickup.current) : "None"}</dd></div>
            <div><dt>Asked for</dt><dd>{where(pickup.pending)}</dd></div>
            <div><dt>Paid orders not yet collected</dt><dd>{pickup.openOrders}</dd></div>
          </dl>
          {pickup.openOrders > 0 ? (
            <Notice tone="warning" title="Orders are waiting to be collected">
              <p>Check with the shop where those orders are before you confirm: a rider will collect new orders from the new address.</p>
            </Notice>
          ) : null}
          {pickup.pending.stale ? (
            <Notice tone="warning" title="The pickup address changed after this request">
              <p>It was asked against an older version of the address, so it cannot be confirmed. Send it back and ask the shop to ask again.</p>
            </Notice>
          ) : null}
          {canApprove ? (
            <div className={styles.actions}>
              {pickup.pending.stale ? null : (
                <ActionDialog
                  triggerLabel="Confirm new address"
                  triggerVariant="primary"
                  title={`Confirm the new pickup address for ${detail.shopName}`}
                  summary={["The shop's pickup address becomes the new one at once. The seller is told by e-mail."]}
                  {...pickupDecision("APPROVE")}
                  fields={[{ name: "reason", label: "What you checked", kind: "textarea" }]}
                  confirmLabel="Confirm new address"
                />
              )}
              <ActionDialog
                triggerLabel="Send back"
                title={`Send back the pickup address request from ${detail.shopName}`}
                summary={["The shop keeps its current address and sees your reason in the seller app."]}
                {...pickupDecision("REJECT")}
                fields={[{ name: "reason", label: "Why it cannot be confirmed", kind: "textarea" }]}
                confirmLabel="Send back"
              />
            </div>
          ) : null}
        </section>
      ) : null}

      <section className={styles.panel} aria-labelledby="vendor-trusted-guide">
        <div className={styles.docHead}>
          <h2 id="vendor-trusted-guide">Trusted guide</h2>
          <span className={detail.trustedGuide.meetsGuide ? styles.badgeOk : styles.badge}>
            {detail.trustedGuide.meetsGuide ? "Meets guide" : "Below guide"}
          </span>
        </div>
        <p>Trusted guide: 60 days selling, 20 delivered orders, under 5% returned, no product paused in the last 30 days</p>
        <dl className={styles.facts}>
          <div><dt>Days selling</dt><dd>{detail.trustedGuide.daysSelling}</dd></div>
          <div><dt>Delivered orders</dt><dd>{detail.trustedGuide.deliveredOrders}</dd></div>
          <div><dt>Returned</dt><dd>{detail.trustedGuide.returnedPercent}%</dd></div>
          <div><dt>Product paused in the last 30 days</dt><dd>{detail.trustedGuide.pausedInLast30Days ? "Yes" : "No"}</dd></div>
        </dl>
      </section>

      <section className={styles.panel} aria-labelledby="vendor-names">
        <h2 id="vendor-names">Names to compare</h2>
        {detail.holderNameMismatch ? (
          <Notice tone="warning" title="These two names are different">
            <p>Check the documents before approving. A payout to an account in another name can be delayed or go to the wrong person.</p>
          </Notice>
        ) : null}
        <dl className={styles.facts}>
          {canViewKycHolderName(role) ? <div><dt>Name on ID or RDB certificate</dt><dd>{detail.kycHolderName ?? "Not set"}</dd></div> : null}
          <div><dt>Name on the payout account</dt><dd>{detail.payout?.accountHolderName ?? "Not set"}</dd></div>
        </dl>
      </section>

      <section className={styles.panel} aria-labelledby="vendor-readiness">
        <h2 id="vendor-readiness">Ready to approve?</h2>
        {gaps.length === 0 ? (
          <p>Everything an approval needs is in place.</p>
        ) : (
          <>
            <p>Still missing:</p>
            <ul>
              {gaps.map((label) => (
                <li key={label}>{label}</li>
              ))}
            </ul>
          </>
        )}
      </section>

      {detail.canViewKyc ? (
        <section className={styles.panel} aria-labelledby="vendor-documents">
          <h2 id="vendor-documents">Identity and business documents</h2>
          <VendorKycDocuments sellerId={detail.sellerId} documents={documents} />
        </section>
      ) : (
        <section className={styles.panel} aria-labelledby="vendor-documents">
          <h2 id="vendor-documents">Identity and business documents</h2>
          <p>Your role cannot open identity documents.</p>
        </section>
      )}

      {statementMonths ? (
        <section className={styles.panel} aria-labelledby="vendor-statements">
          <h2 id="vendor-statements">Monthly statements</h2>
          <VendorStatementDownload sellerId={detail.sellerId} months={statementMonths} />
        </section>
      ) : null}

      <section className={styles.panel} aria-labelledby="vendor-actions">
        <h2 id="vendor-actions">Decisions</h2>
        <div className={styles.actions}>
          {canApprove && detail.status === "PENDING_APPROVAL" ? (
            <>
              <ActionDialog
                triggerLabel="Approve shop"
                triggerVariant="primary"
                title={`Approve ${detail.shopName}`}
                summary={["The seller is told by email and can start adding products."]}
                warning={approveWarnings.join(" ") || undefined}
                endpoint={`/staff/vendors/${detail.sellerId}/decision`}
                staticBody={{ expectedVersion: detail.version, decision: "APPROVE", documents: approvalDocuments(detail.kycDocuments) }}
                fields={[{ name: "reason", label: "Reason", kind: "textarea" }]}
                confirmLabel="Approve shop"
              />
              <ActionDialog
                triggerLabel="Send back for changes"
                title={`Send ${detail.shopName} back`}
                summary={["The seller sees your reason and can fix the application and send it again. Say what to fix."]}
                {...decision("REJECT")}
                fields={[{ name: "reason", label: "What the seller should change", kind: "textarea" }]}
                confirmLabel="Send back"
              />
            </>
          ) : null}
          {canApprove && detail.status === "APPROVED" ? (
            <ActionDialog
              triggerLabel="Pause shop"
              title={`Pause ${detail.shopName}`}
              summary={["The shop and its products are hidden from customers until you resume it."]}
              {...decision("SUSPEND")}
              fields={[{ name: "reason", label: "Reason", kind: "textarea" }]}
              confirmLabel="Pause shop"
            />
          ) : null}
          {canApprove && detail.status === "SUSPENDED" ? (
            <ActionDialog
              triggerLabel="Resume shop"
              triggerVariant="primary"
              title={`Resume ${detail.shopName}`}
              summary={["The shop and its approved products become visible to customers again."]}
              {...decision("RESUME")}
              fields={[{ name: "reason", label: "Reason", kind: "textarea" }]}
              confirmLabel="Resume shop"
            />
          ) : null}
          {visibility ? (
            <ActionDialog
              triggerLabel={visibility.triggerLabel}
              title={visibility.title}
              summary={visibility.summary}
              warning={visibility.warning}
              endpoint={`/staff/vendors/${detail.sellerId}/visibility`}
              staticBody={{ expectedVersion: detail.version, visible: visibility.visible }}
              fields={[{ name: "reason", label: "Reason", kind: "textarea", help: "Recorded in the shop's history." }]}
              confirmLabel={visibility.confirmLabel}
            />
          ) : null}
          {payoutToVerify ? (
            <ActionDialog
              alert
              triggerLabel="Verify payout destination"
              title={`Verify the payout destination of ${detail.shopName}`}
              summary={[
                `${detail.shopName} · ${PAYOUT_METHOD_LABEL[payoutToVerify.method] ?? "Payout"} to ${payoutToVerify.destinationMasked} · account name ${payoutToVerify.accountHolderName}`,
                "Once verified, payouts to this shop can be sent to this destination. If the seller changes it, it must be verified again.",
              ]}
              warning="First confirm the account name and number with the seller outside this app, for example by calling the shop on a number you already know. Do not type the number or any ID number in the reason."
              endpoint={`/staff/vendors/${detail.sellerId}/payout-destination/verify`}
              staticBody={{ expectedVersion: detail.version, expectedDestinationVersion: detail.payoutDestinationVersion }}
              fields={[{ name: "reason", label: "How you confirmed it", kind: "textarea" }]}
              confirmLabel="Verify destination"
              successMessage={`Payout destination of ${detail.shopName} verified.`}
            />
          ) : null}
          {canConfigure ? (
            <VendorCommercialDialog
              sellerId={detail.sellerId}
              version={detail.version}
              commissionBpsOverride={detail.commissionBpsOverride}
              trustedAutoPublish={detail.trustedAutoPublish}
              fastPayoutEnabled={detail.fastPayoutEnabled}
              trustedGuide={detail.trustedGuide}
            />
          ) : null}
          {canResetMfa && !detail.laterShop ? (
            <ActionDialog
              triggerLabel="Reset two-step verification"
              title={`Reset two-step verification for ${detail.shopName}`}
              summary={["The seller must set up two-step verification again before using the seller workspace."]}
              warning="Only do this after you have confirmed the seller's identity another way."
              endpoint={`/staff/vendors/${detail.sellerId}/mfa-reset`}
              fields={[{ name: "reason", label: "Reason", kind: "textarea" }]}
              confirmLabel="Reset verification"
            />
          ) : null}
        </div>
        {!canApprove && !canConfigure && !canResetMfa && !payoutToVerify ? <p>Your role can view this shop but not change it.</p> : null}
        {canApprove && detail.status === "CLOSED" ? <p>This shop is closed for good. A closed shop is never opened again.</p> : null}
        {canApprove && !["PENDING_APPROVAL", "APPROVED", "SUSPENDED", "CLOSED"].includes(detail.status) ? <p>No decision is available while the seller is {detail.status === "DRAFT" ? "still preparing the application" : "making changes"}.</p> : null}
      </section>

      {detail.close ? (
        <section className={styles.panel} aria-labelledby="vendor-close">
          <h2 id="vendor-close">Close this shop</h2>
          <p>
            Closing is final. The shop and its products are hidden from shoppers at once, its identity documents are deleted 90 days later,
            and it is never opened again. What BeautyBOX owes the shop is paid to its payout account, once Finance has checked
            it: the owner can still add or change that account after the shop is closed. Seller Agreement 11.4: BeautyBOX closes a shop after {CLOSE_NOTICE_DAYS} days&apos;
            notice, or at once for a serious breach, a product that is not allowed, fraud, or when the law or a regulator requires it.
          </p>
          <dl className={styles.facts}>
            <div>
              <dt>Notice</dt>
              <dd>
                {detail.close.notice
                  ? `Given ${formatKigaliDateTime(detail.close.notice.givenAt)}. ${
                      detail.close.notice.periodOver
                        ? "The period has run: the shop can be closed with notice."
                        : `The shop can be closed with notice from ${formatKigaliDateTime(detail.close.notice.closeableFrom)}.`
                    }`
                  : "Not given"}
              </dd>
            </div>
            <div>
              <dt>{detail.close.balanceRwf < 0 ? "The shop owes BeautyBOX" : "BeautyBOX owes the shop"}</dt>
              <dd>{formatRwf(Math.abs(detail.close.balanceRwf))}</dd>
            </div>
          </dl>
          {detail.close.blockers.map((blocker) => (
            <Notice key={blocker.code} tone="danger" title="This shop cannot be closed yet">
              <p>{blocker.message}</p>
            </Notice>
          ))}
          {detail.close.warnings.length ? (
            <Notice tone="warning" title="Know this before you close it">
              <ul>
                {detail.close.warnings.map((warning) => (
                  <li key={warning.code}>{warning.message}</li>
                ))}
              </ul>
            </Notice>
          ) : null}
          <div className={styles.actions}>
            {detail.close.notice ? (
              <ActionDialog
                key="withdraw-notice"
                triggerLabel="Withdraw notice"
                title={`Withdraw the notice given to ${detail.shopName}`}
                summary={["BeautyBOX takes back its notice. The shop's status does not change, and its owners and contact address are e-mailed."]}
                endpoint={`/staff/vendors/${detail.sellerId}/close-notice`}
                staticBody={{ expectedVersion: detail.version, action: "WITHDRAW" }}
                fields={[{ name: "reason", label: "Why you are withdrawing it", kind: "textarea", help: "Recorded in the shop's history." }]}
                confirmLabel="Withdraw notice"
              />
            ) : (
              <ActionDialog
                key="give-notice"
                triggerLabel={`Give ${CLOSE_NOTICE_DAYS} days' notice`}
                title={`Give ${detail.shopName} ${CLOSE_NOTICE_DAYS} days' notice`}
                summary={[
                  `The shop's status does not change. Its owners and contact address are e-mailed that BeautyBOX will close the shop, which it may do ${CLOSE_NOTICE_DAYS} days after the e-mail. If no e-mail can be sent, the notice is not given.`,
                  "The reason you write is kept in the shop's history. It is not in the e-mail.",
                ]}
                endpoint={`/staff/vendors/${detail.sellerId}/close-notice`}
                staticBody={{ expectedVersion: detail.version, action: "GIVE" }}
                fields={[{ name: "reason", label: "Why BeautyBOX is closing the shop", kind: "textarea", help: "Recorded in the shop's history. Do not type phone or ID numbers." }]}
                confirmLabel="Give notice"
              />
            )}
            {detail.close.canClose ? (
              <CloseShopDialog
                sellerId={detail.sellerId}
                shopName={detail.shopName}
                version={detail.version}
                balanceRwf={detail.close.balanceRwf}
                periodOver={detail.close.notice?.periodOver === true}
              />
            ) : null}
          </div>
        </section>
      ) : null}

      {detail.newShopConsent ? (
        <section className={styles.panel} aria-labelledby="vendor-new-shop">
          <h2 id="vendor-new-shop">New shop for the owner</h2>
          <p>
            BeautyBOX closed this shop, or its owner closed it while BeautyBOX&apos;s notice to close it was in force, so the owner can
            apply for a new shop only after BeautyBOX has agreed to it (Seller Agreement 11.4). BeautyBOX agrees by giving its
            consent here. Consent approves nothing: the new application is reviewed like any other, and its reviewer sees this
            shop and why it was closed.
          </p>
          <dl className={styles.facts}>
            <div>
              <dt>Why consent is needed</dt>
              <dd>
                {detail.newShopConsent.ownerClosedUnderNoticeAt
                  ? `The owner closed the shop while BeautyBOX's notice was in force. Notice given ${formatKigaliDateTime(detail.newShopConsent.ownerClosedUnderNoticeAt)}.`
                  : "BeautyBOX closed the shop."}
              </dd>
            </div>
            <div>
              <dt>Consent to apply for a new shop</dt>
              <dd>
                {detail.newShopConsent.allowedAt ? `Given ${formatKigaliDateTime(detail.newShopConsent.allowedAt)}` : "Not given"}
              </dd>
            </div>
          </dl>
          {detail.laterShop ? (
            <p>The owner has applied with a new shop, so this can no longer be changed.</p>
          ) : canGiveNewShopConsent ? (
            <div className={styles.actions}>
              {detail.newShopConsent.allowedAt ? (
                <ActionDialog
                  key="withdraw-new-shop-consent"
                  triggerLabel="Withdraw consent"
                  title={`Withdraw the consent given to the owner of ${detail.shopName}`}
                  summary={[
                    "BeautyBOX takes back its consent, and the owner can no longer apply for a new shop. The shop's owners and contact address are e-mailed. If seller e-mail is switched off, nobody is e-mailed: tell the owner yourself.",
                  ]}
                  endpoint={`/staff/vendors/${detail.sellerId}/new-shop-consent`}
                  staticBody={{ expectedVersion: detail.version, action: "WITHDRAW" }}
                  fields={[{ name: "reason", label: "Why you are withdrawing it", kind: "textarea", help: "Recorded in the shop's history." }]}
                  confirmLabel="Withdraw consent"
                />
              ) : (
                <ActionDialog
                  key="give-new-shop-consent"
                  triggerLabel="Give consent"
                  title={`Give the owner of ${detail.shopName} consent to apply for a new shop`}
                  summary={[
                    "The owner can then apply for a new shop with the same account, once this closed shop is settled and while BeautyBOX is taking applications. The shop's owners and contact address are e-mailed. If seller e-mail is switched off, nobody is e-mailed: tell the owner yourself.",
                    "The reason you write is kept in the shop's history. It is not in the e-mail.",
                  ]}
                  endpoint={`/staff/vendors/${detail.sellerId}/new-shop-consent`}
                  staticBody={{ expectedVersion: detail.version, action: "ALLOW" }}
                  fields={[{ name: "reason", label: "Why BeautyBOX gives consent", kind: "textarea", help: "Recorded in the shop's history. Do not type phone or ID numbers." }]}
                  confirmLabel="Give consent"
                />
              )}
            </div>
          ) : (
            <p>Your role cannot give or withdraw this consent.</p>
          )}
        </section>
      ) : null}
    </div>
  );
}
