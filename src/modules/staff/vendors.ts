import "server-only";
import { randomUUID } from "node:crypto";
import type { Prisma, Seller, SellerKycDocument, SellerStatus } from "@/generated/prisma/client";
import { holderNamesDiffer } from "@/lib/holder-name";
import { parseHours, type WeeklyHours } from "@/lib/weekly-hours";
import { audit } from "@/modules/audit/audit";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { isSellerSellable } from "@/modules/inventory/eligibility";
import { currentSettings } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { lockSellers, setCommandTimeouts } from "@/modules/shared/locks";
import { DomainError, notFound, type FieldError } from "@/modules/shared/errors";
import { assertSafeStaffReason } from "@/modules/shared/sensitive-text";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { CLOSED_BY_SHOP_REASON, needsBeautyboxAgreement, readCloseFacts, staffCloseView } from "@/modules/vendors/close-shop";
import { mfaRevocationCutoff } from "@/modules/vendors/identity";
import { readReviewedKycArtifact } from "@/modules/vendors/kyc";
import { enqueueKycPurge } from "@/modules/vendors/kyc-purge";
import { isCurrentMfaRecovery, lockAndMarkVendorMfaRecovery, recordVendorMfaRevoked, revokeVendorMfaAtProvider } from "@/modules/vendors/mfa";
import { staffEarlierShops, staffLaterShop } from "@/modules/vendors/new-shop";
import { enqueueVendorNotification } from "@/modules/vendors/notifications";
import { queuePhotoSync, syncAfterCommit } from "@/modules/vendors/public-sync";
import { decryptField, sha256Hex } from "@/server/crypto";
import { db, transaction, type Tx } from "@/server/db";
import type { StaffVendorCommercialInput, StaffVendorDecisionInput } from "@/server/http/staff-schemas";
import { AGREEMENT_VERSION } from "@/server/http/vendor-schemas";

// Staff review of vendor applications and shops (Phase 2 M1, CC-49). Everything here is limited to
// third-party shops: the BeautyBOX seller, a malformed id and an unknown id all look like a missing
// item (404). Phone, TIN, payout number and storage keys are never returned or audited; only masked
// forms leave this module. Identity documents are described and read only for staff who may read them.

const isUuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const last4 = (digits: string) => "•••••" + digits.slice(-4);
/** An unfinished reset older than this is treated as abandoned and may be taken over. */
const PENDING_RESET_WINDOW_MS = 60_000;
const REVIEWABLE_DOCUMENTS = ["REVIEW_READY", "APPROVED", "REJECTED"] as const;
const USABLE_DOCUMENTS = ["REVIEW_READY", "APPROVED"] as const;
/** Every reviewed page is served as a PNG, whatever the vendor uploaded. */
const PAGE_MIME_TYPE = "image/png";
const DAY_MS = 86_400_000;

/** Advisory thresholds for the two Trusted settings (DR-171). The administrator still decides. */
export const TRUSTED_GUIDE = {
  days: 60,
  deliveredOrders: 20,
  maxReturnedPercent: 5,
  pauseWindowDays: 30,
} as const;

export type TrustedGuide = {
  daysSelling: number;
  deliveredOrders: number;
  returnedPercent: number;
  pausedInLast30Days: boolean;
  meetsGuide: boolean;
};

export type StaffVendorQuery = { status?: SellerStatus; q?: string; cursor?: string | null; limit?: number };

function summaryOf(seller: Seller) {
  return {
    sellerId: seller.id,
    shopName: seller.name,
    slug: seller.slug,
    status: seller.status,
    isPaused: seller.isPaused,
    entityType: seller.entityType,
    neighborhood: seller.neighborhood,
    contactEmail: seller.contactEmail,
    onboardingStep: seller.onboardingStep,
    resubmitCount: seller.resubmitCount,
    lastSubmittedAt: seller.lastSubmittedAt?.toISOString() ?? null,
    reviewedAt: seller.reviewedAt?.toISOString() ?? null,
    commissionBpsOverride: seller.commissionBpsOverride,
    trustedAutoPublish: seller.trustedAutoPublish,
    payoutHoldActive: seller.payoutHoldActive,
    version: seller.version,
    createdAt: seller.createdAt.toISOString(),
  };
}

export async function listStaffVendors(staff: StaffIdentity, query: StaffVendorQuery) {
  if (!can(staff.role, "vendors.read")) throw new DomainError("FORBIDDEN", "Your role cannot view vendors.");
  const limit = Math.min(Math.max(query.limit ?? 25, 1), 50);
  const term = query.q?.trim();
  const where: Prisma.SellerWhereInput = {
    type: "THIRD_PARTY",
    ...(query.status ? { status: query.status } : {}),
    ...(term
      ? {
          OR: [
            { name: { contains: term, mode: "insensitive" } },
            { slug: { contains: term, mode: "insensitive" } },
            { contactEmail: { contains: term, mode: "insensitive" } },
          ],
        }
      : {}),
  };
  const rows = await db().seller.findMany({
    where,
    // Longest-waiting application first; shops that never submitted come last.
    orderBy: [{ lastSubmittedAt: { sort: "asc", nulls: "last" } }, { createdAt: "desc" }, { id: "asc" }],
    take: limit + 1,
    ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
  });
  return { items: rows.slice(0, limit).map(summaryOf), nextCursor: rows.length > limit ? rows[limit - 1]!.id : null };
}

// ---- Detail ------------------------------------------------------------------------------------

type Dispatch = { label: string; addressText: string; lat: number; lng: number; hours: WeeklyHours | null };

function asDispatch(value: Prisma.JsonValue | null): Dispatch | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { label, addressText, lat, lng, hours } = value as Record<string, unknown>;
  if (typeof label !== "string" || typeof addressText !== "string" || typeof lat !== "number" || typeof lng !== "number") return null;
  return { label, addressText, lat, lng, hours: parseHours(hours) };
}

/** What an approval needs. Checked again inside the decision transaction. */
function approvalGaps(seller: Seller, documents: Pick<SellerKycDocument, "docType" | "status">[], hasLocation: boolean) {
  const missing: string[] = [];
  if (!seller.slug) missing.push("slug");
  if (!seller.neighborhood) missing.push("neighborhood");
  if (!seller.entityType) missing.push("entityType");
  if (!seller.contactPhoneEncrypted) missing.push("contactPhone");
  if (!seller.kycHolderName) missing.push("kycHolderName");
  const place = asDispatch(seller.draftDispatch);
  if (!place || !hasLocation) missing.push("dispatch");
  else if (!place.hours) missing.push("dispatchHours");
  if (!seller.payoutMethod || !seller.payoutDestinationEncrypted || !seller.payoutAccountHolderName) missing.push("payout");
  const usable = new Set(
    documents.filter((doc) => (USABLE_DOCUMENTS as readonly string[]).includes(doc.status)).map((doc) => doc.docType),
  );
  if (seller.entityType === "REGISTERED_BUSINESS") {
    if (!seller.businessTinEncrypted) missing.push("businessTin");
    for (const docType of ["RDB_CERTIFICATE", "TIN_CERTIFICATE"] as const) if (!usable.has(docType)) missing.push("documents." + docType);
  } else if (seller.entityType === "INDIVIDUAL") {
    if (!usable.has("NATIONAL_ID") && !usable.has("PASSPORT")) missing.push("documents.IDENTITY");
  }
  if (seller.agreementVersion !== AGREEMENT_VERSION || !seller.agreementAcceptedAt) missing.push("agreement");
  return missing;
}

const rank = (status: string) => (status === "APPROVED" ? 0 : status === "REVIEW_READY" ? 1 : 2);

/** One entry per document type: a usable file beats a newer rejected one. */
function currentDocuments(rows: SellerKycDocument[]): SellerKycDocument[] {
  const best = new Map<string, SellerKycDocument>();
  for (const row of [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())) {
    const held = best.get(row.docType);
    if (!held || rank(row.status) < rank(held.status)) best.set(row.docType, row);
  }
  return [...best.values()].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

/** An approval names the documents on the reviewer's screen; anything else was not looked at. */
function assertDocumentsAsShown(sent: StaffVendorDecisionInput["documents"], current: SellerKycDocument[]) {
  if (!sent) {
    throw new DomainError("VALIDATION_ERROR", "Open the shop again and review its documents before approving.", {
      fieldErrors: [{ field: "documents", message: "Name the documents you reviewed." }],
    });
  }
  const wanted = current.map((doc) => `${doc.id}:${doc.artifactDigestSha256}`).sort();
  const given = sent.map((doc) => `${doc.docId}:${doc.sha256}`).sort();
  if (wanted.join() !== given.join()) {
    throw new DomainError("VERSION_CONFLICT", "The documents changed since you opened this shop. Reload and review them again.");
  }
}

async function findThirdParty(sellerId: string): Promise<Seller> {
  const seller = isUuid(sellerId) ? await db().seller.findFirst({ where: { id: sellerId, type: "THIRD_PARTY" } }) : null;
  if (!seller) throw notFound();
  return seller;
}

async function trustedGuideFor(seller: Seller): Promise<TrustedGuide> {
  const at = now();
  const pauseCutoff = new Date(at.getTime() - TRUSTED_GUIDE.pauseWindowDays * DAY_MS);

  let daysSelling = 0;
  if (seller.status === "APPROVED" || seller.status === "SUSPENDED" || seller.status === "CLOSED") {
    const firstApproved = await db().auditEvent.findFirst({
      where: { entityType: "seller", entityId: seller.id, action: "VENDOR_APPROVED" },
      select: { occurredAt: true },
      orderBy: { occurredAt: "asc" },
    });
    const since = firstApproved?.occurredAt ?? seller.reviewedAt ?? seller.createdAt;
    daysSelling = Math.max(0, Math.floor((at.getTime() - since.getTime()) / DAY_MS));
  }

  const [deliveredOrders, returnedRows, pausedNow, pausedAuditRows] = await Promise.all([
    db().vendorOrder.count({
      where: { sellerId: seller.id, state: "DELIVERED", supersededAt: null },
    }),
    db().$queryRaw<{ count: number }[]>`
      SELECT COUNT(DISTINCT rl.vendor_order_id)::int AS count
        FROM commerce.return_lines rl
        JOIN commerce.vendor_orders vo ON vo.id = rl.vendor_order_id
       WHERE vo.seller_id = ${seller.id}::uuid
         AND vo.state = 'DELIVERED'
         AND vo.superseded_at IS NULL`,
    db().product.count({
      where: { sellerId: seller.id, moderationState: "SUSPENDED", moderatedAt: { gte: pauseCutoff } },
    }),
    db().$queryRaw<{ paused: boolean }[]>`
      SELECT EXISTS (
        SELECT 1
          FROM commerce.audit_events a
          JOIN commerce.products p ON p.id::text = a.entity_id
         WHERE p.seller_id = ${seller.id}::uuid
           AND a.entity_type = 'product'
           AND a.action = 'PRODUCT_MODERATION_SUSPENDED'
           AND a.occurred_at >= ${pauseCutoff}
      ) AS paused`,
  ]);

  const returnedSlices = returnedRows[0]?.count ?? 0;
  const returnedPercent =
    deliveredOrders === 0 ? 0 : Math.round((returnedSlices * 10_000) / deliveredOrders) / 100;
  const pausedInLast30Days = pausedNow > 0 || pausedAuditRows[0]?.paused === true;
  const meetsGuide =
    daysSelling >= TRUSTED_GUIDE.days &&
    deliveredOrders >= TRUSTED_GUIDE.deliveredOrders &&
    returnedSlices * 100 < deliveredOrders * TRUSTED_GUIDE.maxReturnedPercent &&
    !pausedInLast30Days;

  return { daysSelling, deliveredOrders, returnedPercent, pausedInLast30Days, meetsGuide };
}

export async function getStaffVendorDetail(staff: StaffIdentity, sellerId: string) {
  if (!can(staff.role, "vendors.read")) throw new DomainError("FORBIDDEN", "Your role cannot view vendors.");
  const seller = await findThirdParty(sellerId);
  const canViewKyc = can(staff.role, "vendors.readKyc");
  const [documents, activeLocations, trustedGuide, earlierShops, laterShop] = await Promise.all([
    db().sellerKycDocument.findMany({
      // Only documents staff can actually open. A file refused at upload never produced pages.
      where: {
        sellerId: seller.id, status: { in: [...REVIEWABLE_DOCUMENTS] },
        reviewedStorageKey: { not: null }, artifactPages: { not: null }, artifactDigestSha256: { not: null },
      },
      orderBy: { createdAt: "asc" },
    }),
    db().dispatchLocation.count({ where: { sellerId: seller.id, isActive: true } }),
    trustedGuideFor(seller),
    // The same sign-in can have had a shop before this one, and a closed shop can have a successor (DR-223).
    staffEarlierShops(db(), seller.id),
    staffLaterShop(db(), seller.id),
  ]);
  const hasLocation = activeLocations > 0;
  const missing = approvalGaps(seller, documents, hasLocation);
  const payoutReady = seller.payoutMethod && seller.payoutDestinationMasked && seller.payoutAccountHolderName;
  // What closing the shop would meet (DR-216). Only for the roles that may close it: it shows what the shop is owed.
  const at = now();
  const close = can(staff.role, "vendors.close") && (seller.status === "APPROVED" || seller.status === "SUSPENDED")
    ? staffCloseView(await readCloseFacts(db(), seller, at), seller, at)
    : null;
  return {
    ...summaryOf(seller),
    fastPayoutEnabled: seller.fastPayoutEnabled,
    negativeBalanceSince: seller.negativeBalanceSince?.toISOString() ?? null,
    // M3b-2 (CC-55): the pilot switch, and which payout destination Finance last checked.
    visibleToShoppers: seller.visibleToShoppers,
    payoutDestinationVersion: seller.payoutDestinationVersion,
    payoutDestinationVerifiedAt: seller.payoutDestinationVerifiedAt?.toISOString() ?? null,
    trustedGuide,
    close,
    // DR-223 (CC-67): the closed shops the owner of this shop had before it, for whoever reviews the application,
    // and for a closed shop the shop its owner applied with afterwards (two-step verification is then reset there).
    earlierShops,
    laterShop,
    // DR-224 (CC-68): for a closed shop whose owner needs BeautyBOX's agreement to apply for a new shop (BeautyBOX
    // closed it, or the owner closed it under BeautyBOX's notice), whether BeautyBOX has given it, and which of the two
    // it is: the time of the notice when the owner closed the shop under it. Null for every other shop.
    newShopConsent: needsBeautyboxAgreement(seller)
      ? {
          allowedAt: seller.newShopAllowedAt?.toISOString() ?? null,
          ownerClosedUnderNoticeAt: seller.pauseReason === CLOSED_BY_SHOP_REASON ? seller.closeNoticeGivenAt?.toISOString() ?? null : null,
        }
      : null,
    bio: seller.bio,
    pauseReason: seller.pauseReason,
    reviewNote: seller.reviewNote,
    contactPhoneMasked: seller.contactPhoneMasked,
    businessTinMasked: seller.businessTinEncrypted ? last4(decryptField(seller.businessTinEncrypted)) : null,
    payout: payoutReady
      ? { method: seller.payoutMethod!, destinationMasked: seller.payoutDestinationMasked!, accountHolderName: seller.payoutAccountHolderName! }
      : null,
    dispatch: asDispatch(seller.draftDispatch),
    // Copied from an identity document: only for roles that read documents or check payout names (N4).
    kycHolderName: canViewKycHolderName(staff.role) ? seller.kycHolderName : null,
    holderNameMismatch: holderNamesDiffer(seller.kycHolderName, seller.payoutAccountHolderName),
    agreement:
      seller.agreementVersion && seller.agreementAcceptedAt
        ? { version: seller.agreementVersion, acceptedAt: seller.agreementAcceptedAt.toISOString() }
        : null,
    readiness: { complete: missing.length === 0, missing },
    canViewKyc,
    kycDocuments: canViewKyc
      ? currentDocuments(documents).map((doc) => ({
          docId: doc.id,
          docType: doc.docType,
          status: doc.status,
          artifactPages: doc.artifactPages!,
          // Sent back with an approval, so only what was on the screen can be approved.
          sha256: doc.artifactDigestSha256!,
          // The size of the file the seller uploaded, shown before a page is opened.
          sizeBytes: doc.sizeBytes,
          mimeType: PAGE_MIME_TYPE,
          reviewedAt: doc.reviewedAt?.toISOString() ?? null,
          rejectionReason: doc.status === "REJECTED" ? doc.rejectionReason : null,
          artifactPath: `/api/v1/staff/vendors/${seller.id}/kyc/${doc.id}`,
        }))
      : [],
  };
}

export type StaffVendorDetail = Awaited<ReturnType<typeof getStaffVendorDetail>>;

/** Roles that may see the name copied from a seller's identity document. Every role sees whether the names differ. */
export const canViewKycHolderName = (role: StaffIdentity["role"]) => can(role, "vendors.readKyc") || can(role, "payouts.read");

/**
 * Total bytes of each document's reviewed pages, as recorded when the pages were written (N3), so the
 * reviewer knows the download size before opening one. Documents promoted before sizes were recorded,
 * and documents of another shop, are absent.
 */
export async function kycPageBytes(staff: StaffIdentity, sellerId: string, docIds: string[]): Promise<Record<string, number>> {
  if (!can(staff.role, "vendors.readKyc")) throw new DomainError("FORBIDDEN", "Your role cannot open identity documents.");
  const ids = docIds.filter(isUuid);
  if (!isUuid(sellerId) || !ids.length) return {};
  const owned = await db().sellerKycDocument.findMany({ where: { sellerId, id: { in: ids } }, select: { id: true } });
  if (!owned.length) return {};
  const events = await db().auditEvent.findMany({
    where: { entityType: "seller_kyc_document", action: "VENDOR_KYC_PROMOTED", entityId: { in: owned.map((doc) => doc.id) } },
    select: { entityId: true, afterSummary: true },
    orderBy: { occurredAt: "asc" }, // the latest promotion of a document wins
  });
  const sizes: Record<string, number> = {};
  for (const event of events) {
    const bytes = (event.afterSummary as { pageBytes?: unknown } | null)?.pageBytes;
    if (typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes > 0) sizes[event.entityId] = bytes;
  }
  return sizes;
}

// ---- Decisions ---------------------------------------------------------------------------------

async function lockThirdParty(tx: Tx, sellerId: string): Promise<Seller> {
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM commerce.sellers WHERE id = ${sellerId}::uuid AND type = 'THIRD_PARTY' FOR UPDATE`;
  if (locked.length === 0) throw notFound();
  return tx.seller.findUniqueOrThrow({ where: { id: sellerId } });
}

/** Where a shop's notices go: the first active owner, else the shop's contact address. */
export async function noticeAddress(tx: Tx, seller: Pick<Seller, "id" | "contactEmail">): Promise<string | null> {
  const owner = await tx.sellerMembership.findFirst({
    where: { sellerId: seller.id, role: "OWNER", isActive: true }, select: { email: true }, orderBy: { createdAt: "asc" },
  });
  return owner?.email ?? seller.contactEmail;
}

export async function setSellerVisibleToShoppers(
  staff: StaffIdentity,
  sellerId: string,
  input: { expectedVersion: number; visible: boolean; reason: string },
  idempotencyKey: string,
  requestId: string | null,
) {
  if (!can(staff.role, "vendors.configureCommercial")) throw new DomainError("FORBIDDEN", "Only an administrator can change shop visibility.");
  if (!isUuid(sellerId)) throw notFound();
  const reason = input.reason.trim();
  if (!reason || typeof input.visible !== "boolean") throw new DomainError("VALIDATION_ERROR", "Choose shop visibility and give a reason.");
  assertSafeStaffReason(reason);
  const keys = await transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:seller-visibility:${sellerId}`, key: idempotencyKey,
      requestHash: requestHash("setSellerVisibleToShoppers", input),
    });
    if (claim.kind === "REPLAY") return [];
    const [seller] = await lockSellers(tx, [sellerId]);
    if (seller?.type !== "THIRD_PARTY") throw notFound();
    if (seller.version !== input.expectedVersion) throw new DomainError("VERSION_CONFLICT", "This shop changed. Reload before continuing.");
    if (input.visible && seller.status !== "APPROVED") throw new DomainError("ACTION_NOT_ALLOWED", "Only approved shops can be shown to shoppers.");
    const complete = () => completeIdempotencyKey(tx, claim.recordId, { resourceType: "seller", resourceId: sellerId, responseStatus: 200 });
    if (seller.visibleToShoppers === input.visible) {
      await complete();
      return [];
    }
    const updated = await tx.seller.update({
      where: { id: sellerId }, data: { visibleToShoppers: input.visible, version: { increment: 1 } },
      select: { visibleToShoppers: true, version: true },
    });
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId }, entityType: "seller", entityId: sellerId, action: "SELLER_VISIBILITY_CHANGED",
      before: { visibleToShoppers: seller.visibleToShoppers, version: seller.version }, after: updated, reason, requestId,
    });
    const syncKeys = await queuePhotoSync(tx, sellerId, "SELLER_VISIBILITY_CHANGED");
    await complete();
    return syncKeys;
  });
  if (keys.length) await syncAfterCommit(keys);
  const seller = await db().seller.findUniqueOrThrow({ where: { id: sellerId }, select: { version: true, visibleToShoppers: true } });
  return { sellerId, ...seller };
}

/** Right after the commit, like every other public-copy change; the queued batch job finishes whatever this does not. */
const NOTICE = { APPROVE: "VENDOR_APPROVED", REJECT: "VENDOR_REJECTED", SUSPEND: "VENDOR_SUSPENDED", RESUME: "VENDOR_RESUMED" } as const;
const NOTICE_SUFFIX = { APPROVE: "APPROVED", REJECT: "REJECTED", SUSPEND: "SUSPENDED", RESUME: "RESUMED" } as const;
const FROM_STATUS = { APPROVE: "PENDING_APPROVAL", REJECT: "PENDING_APPROVAL", SUSPEND: "APPROVED", RESUME: "SUSPENDED" } as const;

const notAllowed = () => new DomainError("ACTION_NOT_ALLOWED", "This decision is not available for a shop in its current state.");

export async function applyVendorDecision(
  staff: StaffIdentity,
  sellerId: string,
  input: StaffVendorDecisionInput,
  idempotencyKey: string,
  requestId: string | null,
): Promise<StaffVendorDetail> {
  if (!can(staff.role, "vendors.approve")) throw new DomainError("FORBIDDEN", "Your role cannot decide vendor applications.");
  if (!isUuid(sellerId)) throw notFound();
  const reason = input.reason.trim();
  if (!reason) throw new DomainError("VALIDATION_ERROR", "Give a reason for the decision.", { fieldErrors: [{ field: "reason", message: "Required." }] });
  assertSafeStaffReason(reason);
  let syncKeys: string[] = [];
  await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:vendor-decision:${sellerId}`,
      key: idempotencyKey,
      requestHash: requestHash("staffVendorDecision", { sellerId, ...input }),
    });
    if (claim.kind === "REPLAY") return;
    // Shared with the settings editor's exclusive lock on the same key, taken before the seller row
    // (the editor never locks sellers), so the marketplace switch cannot flip between the settings
    // read below and this commit.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('settings_versions'))`;
    const seller = await lockThirdParty(tx, sellerId);
    if (seller.version !== input.expectedVersion) {
      throw new DomainError("VERSION_CONFLICT", "This shop changed since you opened it. Reload to see the current state.");
    }
    if (seller.status !== FROM_STATUS[input.decision]) throw notAllowed();

    const at = now();
    const settings = await currentSettings(tx);
    const review = { reviewedByStaffId: staff.staffId, reviewedAt: at };
    let data: Prisma.SellerUncheckedUpdateInput;
    let documentCount = 0;

    if (input.decision === "APPROVE") {
      // Re-checked here, so evidence that changed after the screen loaded cannot be approved.
      // Only documents staff could open: the same filter as the detail screen.
      const openable = { reviewedStorageKey: { not: null }, artifactPages: { not: null }, artifactDigestSha256: { not: null } };
      const documents = await tx.sellerKycDocument.findMany({ where: { sellerId, status: { in: [...USABLE_DOCUMENTS] }, ...openable } });
      const location = await tx.dispatchLocation.count({ where: { sellerId, isActive: true } });
      const missing = approvalGaps(seller, documents, location > 0);
      if (missing.length > 0) {
        const fieldErrors: FieldError[] = missing.map((field) => ({
          field,
          message: field.startsWith("documents.") ? "A usable document is required." : "This is required before approval.",
        }));
        throw new DomainError("VALIDATION_ERROR", "This application is not complete enough to approve.", { fieldErrors });
      }
      assertDocumentsAsShown(input.documents, currentDocuments(documents));
      const approved = await tx.sellerKycDocument.updateMany({
        where: { id: { in: input.documents!.map((doc) => doc.docId) }, sellerId, status: "REVIEW_READY", ...openable },
        data: { status: "APPROVED", ...review },
      });
      documentCount = approved.count;
      await tx.dispatchLocation.updateMany({
        where: { sellerId, isActive: true },
        data: { approvalState: "APPROVED", dataOrigin: "VERIFIED", version: { increment: 1 } },
      });
      data = { status: "APPROVED", isPaused: false, pauseReason: null, ownerPausedAt: null, reviewNote: null, ...review };
    } else if (input.decision === "REJECT") {
      const pending = await tx.sellerKycDocument.findMany({ where: { sellerId, status: "REVIEW_READY" }, select: { id: true } });
      for (const { id } of pending) {
        await tx.sellerKycDocument.update({ where: { id }, data: { status: "REJECTED", rejectionReason: reason, ...review } });
        await enqueueKycPurge(tx, { docId: id, reason: "REJECTED" });
      }
      documentCount = pending.length;
      data = { status: "REJECTED", reviewNote: reason, ...review };
    } else if (input.decision === "SUSPEND") {
      data = { status: "SUSPENDED", isPaused: true, pauseReason: reason, ownerPausedAt: null, ...review };
    } else {
      data = { status: "APPROVED", isPaused: false, pauseReason: null, ownerPausedAt: null, ...review };
    }

    const nextVersion = seller.version + 1;
    const updated = await tx.seller.update({ where: { id: sellerId }, data: { ...data, updatedAt: at, version: { increment: 1 } } });
    // Shoppers see a shop's photos only while the shop is sellable (and the marketplace is open).
    if (isSellerSellable(seller, settings) !== isSellerSellable(updated, settings)) {
      syncKeys = await queuePhotoSync(tx, sellerId, `VENDOR_${NOTICE_SUFFIX[input.decision]}`);
    }

    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId }, entityType: "seller", entityId: sellerId, action: NOTICE[input.decision],
      before: { status: seller.status, isPaused: seller.isPaused, version: seller.version },
      after: { status: updated.status, isPaused: updated.isPaused, version: nextVersion, documents: documentCount },
      reason, requestId,
    });
    const recipient = await noticeAddress(tx, seller);
    if (recipient) {
      await enqueueVendorNotification(tx, {
        sellerId, recipientEmail: recipient, eventType: NOTICE[input.decision],
        dedupeKey: `vendor-decision:${sellerId}:${nextVersion}:${NOTICE_SUFFIX[input.decision]}`,
      });
    }
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "seller", resourceId: sellerId, responseStatus: 200 });
  });
  await syncAfterCommit(syncKeys);
  return getStaffVendorDetail(staff, sellerId);
}

// ---- Commercial overrides ----------------------------------------------------------------------

export async function updateVendorCommercial(
  staff: StaffIdentity,
  sellerId: string,
  input: StaffVendorCommercialInput,
  idempotencyKey: string,
  requestId: string | null,
): Promise<StaffVendorDetail> {
  if (!can(staff.role, "vendors.configureCommercial")) throw new DomainError("FORBIDDEN", "Only an administrator can change commercial terms.");
  if (!isUuid(sellerId)) throw notFound();
  const reason = input.reason.trim();
  if (!reason) throw new DomainError("VALIDATION_ERROR", "Give a reason for the change.", { fieldErrors: [{ field: "reason", message: "Required." }] });
  assertSafeStaffReason(reason);
  if (
    input.commissionBpsOverride === undefined &&
    input.trustedAutoPublish === undefined &&
    input.fastPayoutEnabled === undefined
  ) {
    throw new DomainError("VALIDATION_ERROR", "Change at least one commercial setting.", {
      fieldErrors: [{ field: "commissionBpsOverride", message: "Change at least one commercial setting." }],
    });
  }
  await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:vendor-commercial:${sellerId}`,
      key: idempotencyKey,
      requestHash: requestHash("staffVendorCommercial", { sellerId, ...input }),
    });
    if (claim.kind === "REPLAY") return;
    const seller = await lockThirdParty(tx, sellerId);
    if (seller.version !== input.expectedVersion) {
      throw new DomainError("VERSION_CONFLICT", "This shop changed since you opened it. Reload to see the current state.");
    }
    const next = {
      commissionBpsOverride: input.commissionBpsOverride === undefined ? seller.commissionBpsOverride : input.commissionBpsOverride,
      trustedAutoPublish: input.trustedAutoPublish ?? seller.trustedAutoPublish,
      fastPayoutEnabled: input.fastPayoutEnabled ?? seller.fastPayoutEnabled,
    };
    await tx.seller.update({ where: { id: sellerId }, data: { ...next, version: { increment: 1 } } });
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId }, entityType: "seller", entityId: sellerId, action: "VENDOR_COMMERCIAL_UPDATED",
      before: {
        commissionBpsOverride: seller.commissionBpsOverride,
        trustedAutoPublish: seller.trustedAutoPublish,
        fastPayoutEnabled: seller.fastPayoutEnabled,
        version: seller.version,
      },
      after: { ...next, version: seller.version + 1 },
      reason, requestId,
    });
    if (next.fastPayoutEnabled !== seller.fastPayoutEnabled) {
      await audit(tx, {
        actor: { type: "STAFF", id: staff.staffId }, entityType: "seller", entityId: sellerId, action: "SELLER_FAST_PAYOUT_CHANGED",
        before: { fastPayoutEnabled: seller.fastPayoutEnabled, version: seller.version },
        after: { fastPayoutEnabled: next.fastPayoutEnabled, version: seller.version + 1 },
        reason, requestId,
      });
    }
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "seller", resourceId: sellerId, responseStatus: 200 });
  });
  return getStaffVendorDetail(staff, sellerId);
}

// ---- Two-step verification reset ---------------------------------------------------------------

/**
 * Admin reset of a vendor's two-step verification. The request key is claimed in the same transaction
 * that moves the account into recovery, serialised per shop, so a second request with the key (or a
 * different reason) is refused before it can touch the provider. The provider is asked to revoke
 * afterwards, outside any transaction: success completes the key, a failure marks it retryable and the
 * account stays blocked.
 *
 * Every attempt owns the key through a claim token "<owner>:<epoch>:<attempt>" kept in the record. The
 * owner and epoch bind a retry to the recovery the key started: once the owner has recovered or been
 * reset again, the key is refused (409) and changes nothing. The attempt part is replaced on every
 * takeover, and both outcome writes require the current token and a pending record, so an attempt that
 * was taken over can never overwrite the result of the one that replaced it.
 */
/** Attempt limit for the MFA idempotency CAS loop when a concurrent completion wins mid-tx. */
const MFA_CLAIM_ATTEMPTS = 3;
class TakeoverLostError extends Error {}

export async function resetVendorMfa(
  staff: StaffIdentity,
  sellerId: string,
  input: { reason: string },
  idempotencyKey: string,
  requestId: string,
) {
  if (!can(staff.role, "staff.manage")) throw new DomainError("FORBIDDEN", "Only admins can reset two-step verification.");
  if (!isUuid(sellerId)) throw notFound();
  const reason = input.reason.trim();
  if (!reason) throw new DomainError("VALIDATION_ERROR", "Give a reason for the reset.", { fieldErrors: [{ field: "reason", message: "Required." }] });
  assertSafeStaffReason(reason);
  const scope = `staff:${staff.staffId}:vendor-mfa-reset:${sellerId}`;
  const hash = requestHash("staffVendorMfaReset", { sellerId, reason });
  const keyHash = sha256Hex(idempotencyKey);
  const result = { sellerId, mfaState: "RECOVERY_PENDING" as const };
  const claimTokenFor = (ownerId: string, epoch: number) => `${ownerId}:${epoch}:${randomUUID()}`;

  // One epoch has one revocation in flight. A second key (or admin) is turned away while it is recent; once it
  // is old enough to count as abandoned it is retired, so the stalled attempt can never record a result.
  const settleCompetingResets = async (tx: Tx, recovery: { ownerId: string; epoch: number }, currentRecordId: string) => {
    const others = await tx.idempotencyRecord.findMany({
      where: {
        resourceType: "seller_mfa_reset", resourceId: { startsWith: `${recovery.ownerId}:${recovery.epoch}:` },
        responseStatus: null, id: { not: currentRecordId },
      },
      select: { id: true, resourceId: true, createdAt: true },
    });
    const recentSince = now().getTime() - PENDING_RESET_WINDOW_MS;
    if (others.some((other) => other.createdAt.getTime() > recentSince)) {
      throw new DomainError("IDEMPOTENCY_CONFLICT", "This request is already being processed. Please retry.");
    }
    for (const other of others) {
      const retired = await tx.idempotencyRecord.updateMany({
        where: { id: other.id, responseStatus: null, resourceId: other.resourceId },
        data: { responseStatus: 409 },
      });
      if (retired.count !== 1) throw new TakeoverLostError();
    }
    // Re-check under READ COMMITTED in case a competing attempt committed 200 + VENDOR_MFA_REVOKED before
    // this transaction queried `others` or retired every row: retrying opens epoch N+1 or retires a 503 retry.
    if ((await mfaRevocationCutoff(tx, recovery.ownerId, recovery.epoch)) !== null) {
      throw new TakeoverLostError();
    }
  };

  type Phase1Outcome =
    | { kind: "REPLAY" }
    | { kind: "SUPERSEDED" }
    | { kind: "REVOKE"; recordId: string; claimToken: string; authUserId: string; ownerId: string; epoch: number };

  // Phase 1 (one transaction, serialised per shop): own the key, then mark recovery. Two requests can
  // never both reach the provider, and a request that conflicts writes no retry audit. Conditional
  // CAS on takeover rolls back and retries if the previous owner committed before we update the row.
  let claimed: Phase1Outcome | null = null;
  for (let attempt = 0; attempt < MFA_CLAIM_ATTEMPTS; attempt++) {
    try {
      claimed = await transaction(async (tx): Promise<Phase1Outcome> => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"vendor-mfa-reset:" + sellerId}))`;
        const existing = await tx.idempotencyRecord.findUnique({ where: { scope_keyHash: { scope, keyHash } } });
        if (existing) {
          if (existing.requestHash !== hash) throw new DomainError("IDEMPOTENCY_CONFLICT", "This request key was already used for a different request.");
          if (existing.responseStatus === 200) return { kind: "REPLAY" };
          if (existing.responseStatus === 409) return { kind: "SUPERSEDED" };
          const pending = existing.responseStatus == null;
          if (pending && now().getTime() - existing.createdAt.getTime() < PENDING_RESET_WINDOW_MS) {
            throw new DomainError("IDEMPOTENCY_CONFLICT", "This request is already being processed. Please retry.");
          }
          if (!pending && existing.responseStatus !== 503) {
            throw new DomainError("IDEMPOTENCY_CONFLICT", "This request key cannot be used again.");
          }
          // A failed provider call (503), or work abandoned long enough ago: retry only the recovery this
          // key started. Anything else fails closed.
          const [ownerId, epochText] = existing.resourceType === "seller_mfa_reset" ? (existing.resourceId ?? "").split(":") : [];
          const epoch = Number(epochText);
          const expectedWhere = { id: existing.id, responseStatus: existing.responseStatus, resourceId: existing.resourceId };
          if (!ownerId || !isUuid(ownerId) || !Number.isInteger(epoch)) {
            const retired = await tx.idempotencyRecord.updateMany({ where: expectedWhere, data: { responseStatus: 409 } });
            if (retired.count !== 1) throw new TakeoverLostError();
            return { kind: "SUPERSEDED" };
          }
          const recovery = await lockAndMarkVendorMfaRecovery(tx, staff, sellerId, { requestId, reason }, { ownerId, epoch });
          if (recovery.kind === "SUPERSEDED") {
            const retired = await tx.idempotencyRecord.updateMany({ where: expectedWhere, data: { responseStatus: 409 } });
            if (retired.count !== 1) throw new TakeoverLostError();
            return { kind: "SUPERSEDED" };
          }
          await settleCompetingResets(tx, recovery, existing.id);
          const claimToken = claimTokenFor(recovery.ownerId, recovery.epoch);
          const taken = await tx.idempotencyRecord.updateMany({
            where: expectedWhere,
            data: { responseStatus: null, resourceType: "seller_mfa_reset", resourceId: claimToken, createdAt: now() },
          });
          if (taken.count !== 1) throw new TakeoverLostError();
          return { kind: "REVOKE", recordId: existing.id, claimToken, authUserId: recovery.authUserId, ownerId: recovery.ownerId, epoch: recovery.epoch };
        }
        const claim = await claimIdempotencyKey(tx, { scope, key: idempotencyKey, requestHash: hash });
        if (claim.kind !== "NEW") throw new DomainError("IDEMPOTENCY_CONFLICT", "This request is already being processed. Please retry.");
        const recovery = await lockAndMarkVendorMfaRecovery(tx, staff, sellerId, { requestId, reason });
        if (recovery.kind !== "REVOKE") throw new DomainError("ACTION_NOT_ALLOWED", "This recovery attempt has already been superseded.");
        await settleCompetingResets(tx, recovery, claim.recordId);
        const claimToken = claimTokenFor(recovery.ownerId, recovery.epoch);
        await tx.idempotencyRecord.update({
          where: { id: claim.recordId }, data: { resourceType: "seller_mfa_reset", resourceId: claimToken, createdAt: now() },
        });
        return { kind: "REVOKE", recordId: claim.recordId, claimToken, authUserId: recovery.authUserId, ownerId: recovery.ownerId, epoch: recovery.epoch };
      });
      break;
    } catch (error) {
      if (error instanceof TakeoverLostError && attempt + 1 < MFA_CLAIM_ATTEMPTS) continue;
      throw error;
    }
  }
  if (!claimed) throw new DomainError("IDEMPOTENCY_CONFLICT", "This request is already being processed. Please retry.");
  if (claimed.kind === "REPLAY") return result;
  if (claimed.kind === "SUPERSEDED") throw new DomainError("ACTION_NOT_ALLOWED", "This recovery attempt has already been superseded.");

  // Phase 2 (outside any transaction): provider I/O. Only the current owner of the claim may record
  // the outcome, and only while the record is still pending.
  const revokeClaim = claimed;
  const outcome = (responseStatus: number) =>
    db().idempotencyRecord.updateMany({
      where: { id: revokeClaim.recordId, responseStatus: null, resourceId: revokeClaim.claimToken }, data: { responseStatus },
    });
  try {
    await revokeVendorMfaAtProvider(revokeClaim.authUserId);
  } catch (error) {
    await outcome(503).catch(() => undefined);
    throw error;
  }
  // The key completes and the revocation is recorded together: until then the owner cannot recover, and
  // only sign-ins after this record count as proof of the new factors. An attempt that was taken over, or
  // whose recovery has ended (the owner recovered or a newer reset opened another epoch), records nothing.
  // No row lock here: Phase 1 takes the shop's locks, and a plain read keeps this from queueing behind it.
  const completion = await transaction(async (tx): Promise<"OK" | "TAKEN_OVER" | "SUPERSEDED"> => {
    if (!(await isCurrentMfaRecovery(tx, revokeClaim.ownerId, revokeClaim.epoch))) {
      await tx.idempotencyRecord.updateMany({
        where: { id: revokeClaim.recordId, responseStatus: null, resourceId: revokeClaim.claimToken }, data: { responseStatus: 409 },
      });
      return "SUPERSEDED";
    }
    const finished = await tx.idempotencyRecord.updateMany({
      where: { id: revokeClaim.recordId, responseStatus: null, resourceId: revokeClaim.claimToken },
      data: { responseStatus: 200 },
    });
    if (finished.count !== 1) return "TAKEN_OVER";
    await recordVendorMfaRevoked(tx, {
      staffId: staff.staffId, ownerId: revokeClaim.ownerId, epoch: revokeClaim.epoch, requestId,
    });
    return "OK";
  });
  if (completion === "SUPERSEDED") throw new DomainError("ACTION_NOT_ALLOWED", "This recovery attempt has already been superseded.");
  if (completion === "TAKEN_OVER") {
    // Another attempt owns the key now. Report success only if it has finished.
    const current = await db().idempotencyRecord.findUnique({ where: { id: revokeClaim.recordId }, select: { responseStatus: true } });
    if (current?.responseStatus === 409) throw new DomainError("ACTION_NOT_ALLOWED", "This recovery attempt has already been superseded.");
    if (current?.responseStatus !== 200) throw new DomainError("IDEMPOTENCY_CONFLICT", "This request is already being processed. Please retry.");
  }
  return result;
}

// ---- Identity documents ------------------------------------------------------------------------

async function assertKycReader(staff: StaffIdentity, sellerId: string, docId: string) {
  if (!can(staff.role, "vendors.readKyc")) throw new DomainError("FORBIDDEN", "Your role does not allow viewing identity documents.");
  if (!isUuid(sellerId) || !isUuid(docId)) throw notFound();
  await findThirdParty(sellerId);
}

/** Describes one reviewable document. Not a view of the document itself, so nothing is audited. */
export async function getStaffVendorKycMeta(staff: StaffIdentity, sellerId: string, docId: string) {
  await assertKycReader(staff, sellerId, docId);
  const doc = await db().sellerKycDocument.findFirst({ where: { id: docId, sellerId } });
  if (!doc?.reviewedStorageKey || !doc.artifactPages || !(REVIEWABLE_DOCUMENTS as readonly string[]).includes(doc.status)) throw notFound();
  return {
    docId: doc.id,
    sellerId: doc.sellerId,
    docType: doc.docType,
    status: doc.status,
    artifactPages: doc.artifactPages,
    mimeType: PAGE_MIME_TYPE,
    reviewedAt: doc.reviewedAt?.toISOString() ?? null,
    rejectionReason: doc.status === "REJECTED" ? doc.rejectionReason : null,
  };
}

/** One verified page, re-hashed on every read and audited as a view. */
export async function readStaffVendorKycPage(staff: StaffIdentity, sellerId: string, docId: string, page: number) {
  await assertKycReader(staff, sellerId, docId);
  return readReviewedKycArtifact(staff, sellerId, docId, page);
}
