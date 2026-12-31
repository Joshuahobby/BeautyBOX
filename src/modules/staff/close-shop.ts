import "server-only";
import { CLOSE_BASIS_LABEL } from "@/lib/close-basis";
import { formatKigaliDateTime } from "@/messages";
import { audit } from "@/modules/audit/audit";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { lockSellers, setCommandTimeouts } from "@/modules/shared/locks";
import { assertSafeStaffReason } from "@/modules/shared/sensitive-text";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { CLOSE_NOTICE_DAYS, closeShopRows, needsBeautyboxAgreement, noticeEndsAt, readCloseFacts, staffCloseView } from "@/modules/vendors/close-shop";
import { queueSecurityNotices } from "@/modules/vendors/notice-recipients";
import { vendorEmailIsOff } from "@/modules/vendors/notifications";
import { syncAfterCommit } from "@/modules/vendors/public-sync";
import { transaction } from "@/server/db";
import type { StaffVendorCloseInput, StaffVendorCloseNoticeInput, StaffVendorNewShopConsentInput } from "@/server/http/staff-schemas";
import { getStaffVendorDetail, type StaffVendorDetail } from "./vendors";

// BeautyBOX closes a shop (Seller Agreement 11.4, DR-216). The agreement lets BeautyBOX close a shop by giving 14
// days' notice, and at once for a serious breach, a product that is not allowed, fraud, or when the law or a
// regulator requires it. Only an administrator does either, because closing is final: a closed shop is never opened
// again, its identity documents are deleted 90 days later, and it is paid what it is owed. Operations can already
// suspend a shop, which stops new orders and locks the shop out of its orders (it does not put them on hold), and cancel
// what the rider has not collected (cancelSuspendedSliceAndDispatch); closing waits until no order is left to finish, so
// the money and the shoppers are settled one order at a time and never by closing the shop.
//
// The notice is a record (sellers.close_notice_given_at) and an e-mail to the owners and the contact address. It does not
// change the shop's status, and BeautyBOX cannot close the shop "with notice" before the period has run. The 14 days only
// start when the shop can be told: with seller e-mail off, or no address to write to, the notice is refused.

const isUuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const kigaliDay = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Kigali", dateStyle: "long" });
const NO_ONE_TOLD = "The shop could not be told, so the notice was not given: the 14 days start only when the shop has been e-mailed.";

function requireCloser(staff: StaffIdentity) {
  if (!can(staff.role, "vendors.close")) {
    throw new DomainError("FORBIDDEN", "Only an administrator can give a shop notice or close it.");
  }
}

function cleanReason(raw: string): string {
  const reason = raw.trim();
  if (!reason) throw new DomainError("VALIDATION_ERROR", "Give a reason.", { fieldErrors: [{ field: "reason", message: "Required." }] });
  assertSafeStaffReason(reason);
  return reason;
}

const stale = () => new DomainError("VERSION_CONFLICT", "This shop changed since you opened it. Reload to see the current state.");
const refuse = (message: string) => new DomainError("ACTION_NOT_ALLOWED", message);

/** Gives a shop 14 days' notice that BeautyBOX will close it, or withdraws that notice. Versioned and idempotent. */
export async function setStaffCloseNotice(
  staff: StaffIdentity,
  sellerId: string,
  input: StaffVendorCloseNoticeInput,
  idempotencyKey: string,
  requestId: string | null,
): Promise<StaffVendorDetail> {
  requireCloser(staff);
  if (!isUuid(sellerId)) throw notFound();
  const reason = cleanReason(input.reason);
  const giving = input.action === "GIVE";
  await transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:vendor-close-notice:${sellerId}`, key: idempotencyKey,
      requestHash: requestHash("staffVendorCloseNotice", { sellerId, ...input }),
    });
    if (claim.kind === "REPLAY") return;
    const [seller] = await lockSellers(tx, [sellerId]);
    if (seller?.type !== "THIRD_PARTY") throw notFound();
    if (seller.version !== input.expectedVersion) throw stale();
    if (seller.status !== "APPROVED" && seller.status !== "SUSPENDED") {
      throw refuse("Notice can only be given to a shop that is approved or suspended.");
    }
    const given = seller.closeNoticeGivenAt;
    if (giving && given) throw refuse(`This shop was already given notice on ${kigaliDay.format(given)}. Withdraw it first to give it again.`);
    if (!giving && !given) throw refuse("This shop has not been given notice.");
    // The period runs from the e-mail. If seller e-mail is off the notice could not reach anyone, so it is not given.
    if (giving && (await vendorEmailIsOff())) throw refuse(`Seller e-mail is switched off. ${NO_ONE_TOLD}`);
    const at = now();
    const updated = await tx.seller.update({
      where: { id: sellerId }, data: { closeNoticeGivenAt: giving ? at : null, version: { increment: 1 }, updatedAt: at },
    });
    const noticesQueued = await queueSecurityNotices(
      tx, seller, giving ? "VENDOR_CLOSE_NOTICE_GIVEN" : "VENDOR_CLOSE_NOTICE_WITHDRAWN",
      `vendor-close-notice-${giving ? "given" : "withdrawn"}:${sellerId}:${updated.version}`,
    );
    // Throwing here undoes the whole request: no date is recorded, nothing is queued, and the same key can be sent again.
    if (giving && noticesQueued === 0) throw refuse(`The shop has no e-mail address to write to. ${NO_ONE_TOLD}`);
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId }, entityType: "seller", entityId: sellerId,
      action: giving ? "VENDOR_CLOSE_NOTICE_GIVEN" : "VENDOR_CLOSE_NOTICE_WITHDRAWN",
      before: { closeNoticeGivenAt: given?.toISOString() ?? null, version: seller.version },
      after: {
        closeNoticeGivenAt: updated.closeNoticeGivenAt?.toISOString() ?? null, version: updated.version, noticesQueued,
        ...(giving ? { closeableFrom: noticeEndsAt(at).toISOString() } : {}),
      },
      reason, requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "seller", resourceId: sellerId, responseStatus: 200 });
  });
  return getStaffVendorDetail(staff, sellerId);
}

/** Closes a shop for good. Versioned and idempotent. Refused while an order is left to finish. */
export async function closeShopByStaff(
  staff: StaffIdentity,
  sellerId: string,
  input: StaffVendorCloseInput,
  idempotencyKey: string,
  requestId: string | null,
): Promise<StaffVendorDetail> {
  requireCloser(staff);
  if (!isUuid(sellerId)) throw notFound();
  const reason = cleanReason(input.reason);
  let syncKeys: string[] = [];
  await transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:vendor-close:${sellerId}`, key: idempotencyKey,
      requestHash: requestHash("staffVendorClose", { sellerId, ...input }),
    });
    if (claim.kind === "REPLAY") return;
    const [seller] = await lockSellers(tx, [sellerId]);
    if (seller?.type !== "THIRD_PARTY") throw notFound();
    if (seller.version !== input.expectedVersion) throw stale();
    if (seller.status === "CLOSED") throw refuse("This shop is already closed.");
    if (seller.status !== "APPROVED" && seller.status !== "SUSPENDED") {
      throw refuse("Only an approved or suspended shop can be closed. An application that was never approved is sent back, not closed.");
    }
    const at = now();
    if (input.basis === "NOTICE") {
      const given = seller.closeNoticeGivenAt;
      if (!given) {
        throw refuse(`Give the shop ${CLOSE_NOTICE_DAYS} days' notice first. Closing a shop at once is only for a serious breach, a product that is not allowed, fraud, or when the law or a regulator requires it.`);
      }
      if (at.getTime() < noticeEndsAt(given).getTime()) {
        throw refuse(`The shop was given notice on ${kigaliDay.format(given)}. It can be closed with notice from ${formatKigaliDateTime(noticeEndsAt(given))}.`);
      }
    }
    // Read again here, not taken from the page: an order paid since the page was opened stops the closing. A payment that
    // starts in the very same instant holds this shop's row (shared) until it commits: this closing then sees it here and
    // is refused, or the payment sees the closed shop and is refused (DR-219).
    const view = staffCloseView(await readCloseFacts(tx, seller, at), seller, at);
    if (view.blockers[0]) throw refuse(view.blockers[0].message);

    const closed = await closeShopRows(tx, seller, at, {
      actor: { type: "STAFF", id: staff.staffId }, action: "VENDOR_SHOP_CLOSED_BY_STAFF",
      pauseReason: `Closed by BeautyBOX (${CLOSE_BASIS_LABEL[input.basis]}): ${reason}`,
      notice: { eventType: "VENDOR_SHOP_CLOSED_BY_BEAUTYBOX", dedupeBase: `vendor-shop-closed-by-staff:${seller.id}` },
      syncReason: "VENDOR_CLOSED_BY_STAFF", reason, requestId,
      details: {
        basis: input.basis, balanceRwf: String(view.balanceRwf), warnings: view.warnings.map((warning) => warning.code),
        noticeGivenAt: seller.closeNoticeGivenAt?.toISOString() ?? null, wasSuspended: seller.status === "SUSPENDED",
      },
    });
    syncKeys = closed.syncKeys;
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "seller", resourceId: sellerId, responseStatus: 200 });
  });
  await syncAfterCommit(syncKeys);
  return getStaffVendorDetail(staff, sellerId);
}

/**
 * Gives BeautyBOX's consent for the owner of a closed shop to apply for a new shop, or withdraws it (DR-224, Seller
 * Agreement 11.4). It is needed when BeautyBOX closed the shop, or its owner closed it while BeautyBOX's notice was in
 * force (needsBeautyboxAgreement); any other owner needs none, so this is refused for their shop. Only an
 * administrator, and only until the owner has applied. Consent approves nothing: the new application is reviewed like
 * any other, and its reviewer sees this shop and why it was closed. The owners and the contact address are e-mailed.
 * With seller e-mail off the consent is still recorded, nothing is queued, the audit says so, and the page tells the
 * administrator to tell the owner. Versioned and idempotent.
 */
export async function setStaffNewShopConsent(
  staff: StaffIdentity,
  sellerId: string,
  input: StaffVendorNewShopConsentInput,
  idempotencyKey: string,
  requestId: string | null,
): Promise<StaffVendorDetail> {
  if (!can(staff.role, "vendors.close")) {
    throw new DomainError("FORBIDDEN", "Only an administrator can give or withdraw consent for the owner of a closed shop to apply again.");
  }
  if (!isUuid(sellerId)) throw notFound();
  const reason = cleanReason(input.reason);
  const allowing = input.action === "ALLOW";
  await transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:vendor-new-shop-consent:${sellerId}`, key: idempotencyKey,
      requestHash: requestHash("staffVendorNewShopConsent", { sellerId, ...input }),
    });
    if (claim.kind === "REPLAY") return;
    const [seller] = await lockSellers(tx, [sellerId]);
    if (seller?.type !== "THIRD_PARTY") throw notFound();
    if (seller.version !== input.expectedVersion) throw stale();
    if (seller.status !== "CLOSED") throw refuse("This shop is not closed. Only the owner of a closed shop applies for a new shop.");
    if (!needsBeautyboxAgreement(seller)) {
      throw refuse("The owner closed this shop themselves, and can apply for a new shop without BeautyBOX's consent.");
    }
    // Read under the shop's lock, which the owner's application takes too: it has happened, or it waits for this.
    const applied = await tx.sellerMembership.findFirst({ where: { sellerId, role: "OWNER", supersededAt: { not: null } }, select: { id: true } });
    if (applied) throw refuse("The owner has already applied with a new shop.");
    const given = seller.newShopAllowedAt;
    if (allowing && given) throw refuse(`BeautyBOX already gave its consent on ${kigaliDay.format(given)}.`);
    if (!allowing && !given) throw refuse("BeautyBOX has not given its consent for the owner of this shop to apply again.");
    const at = now();
    const updated = await tx.seller.update({
      where: { id: sellerId }, data: { newShopAllowedAt: allowing ? at : null, version: { increment: 1 }, updatedAt: at },
    });
    // Unlike a notice to close, consent does not start a period, so it is recorded also when nobody can be e-mailed.
    // Then nothing is queued (a queued e-mail would only fail later) and the audit says that nobody was told.
    const sellerEmailOff = await vendorEmailIsOff();
    const noticesQueued = sellerEmailOff ? 0 : await queueSecurityNotices(
      tx, seller, allowing ? "VENDOR_NEW_SHOP_ALLOWED" : "VENDOR_NEW_SHOP_CONSENT_WITHDRAWN",
      `vendor-new-shop-consent-${allowing ? "given" : "withdrawn"}:${sellerId}:${updated.version}`,
    );
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId }, entityType: "seller", entityId: sellerId,
      action: allowing ? "VENDOR_NEW_SHOP_ALLOWED" : "VENDOR_NEW_SHOP_CONSENT_WITHDRAWN",
      before: { newShopAllowedAt: given?.toISOString() ?? null, version: seller.version },
      after: { newShopAllowedAt: updated.newShopAllowedAt?.toISOString() ?? null, version: updated.version, noticesQueued, sellerEmailOff },
      reason, requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "seller", resourceId: sellerId, responseStatus: 200 });
  });
  return getStaffVendorDetail(staff, sellerId);
}
