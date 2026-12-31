import "server-only";
import type { Seller, VendorOrderState } from "@/generated/prisma/client";
import { audit } from "@/modules/audit/audit";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { isSellerSellable } from "@/modules/inventory/eligibility";
import { sellerBalances } from "@/modules/ledger/ledger";
import { awaitedSlices } from "@/modules/returns/holds";
import { returnDeadline } from "@/modules/returns/policy";
import { currentSettings } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { lockSellers, setCommandTimeouts } from "@/modules/shared/locks";
import { formatRwf, toRwf, toSignedRwf } from "@/modules/shared/money";
import { sha256Hex } from "@/server/crypto";
import { db, transaction, type Db, type Tx } from "@/server/db";
import type { VendorCloseShopInput } from "@/server/http/vendor-schemas";
import type { VendorContext } from "./identity";
import { enqueueKycPurge } from "./kyc-purge";
import { queueSecurityNotices } from "./notice-recipients";
import type { VENDOR_EMAIL_TEMPLATES } from "./notifications";
import { queuePhotoSync, syncAfterCommit } from "./public-sync";
import { issueStepUpChallenge, verifyAndConsumeStepUpChallenge, verifyStepUpChallenge } from "./step-up";

// The owner of an approved shop closes it for good (spec 4.3.A "Closed", DR-215). Closing is refused while the shop
// still has orders to finish, while its balance is below zero, while the return period of its last delivered
// order has not ended and while a shopper has an open return request. The seller proves it is them with an
// e-mailed code and types the word CLOSE. A closed shop is hidden from shoppers; BeautyBOX pays out the balance
// on the next payout day (the minimum payout does not apply), and the owner can still read the shop's money and
// statements. BeautyBOX staff have no way to open a closed shop again.
//
// BeautyBOX closes a shop too (Seller Agreement 11.4, DR-216, src/modules/staff/close-shop.ts). Both ways end in the
// same state through closeShopRows below, and both are measured by the same facts (readCloseFacts). Only the owner is
// held back by all five; BeautyBOX is held back by orders still to finish and told about the rest.

export const CLOSE_SHOP_ACTION = "VENDOR_CLOSE_SHOP";
/** The word the owner types to confirm. */
export const CLOSE_CONFIRM_WORD = "CLOSE";
/**
 * The reason recorded on a shop its owner closed, which staff read. It is stored on the shop and read back by
 * needsBeautyboxAgreement below, so it must not be reworded: every shop closed under the old words would then count
 * as one BeautyBOX closed (a unit test holds the text).
 */
export const CLOSED_BY_SHOP_REASON = "Closed by the shop";
/**
 * Whether the owner of this closed shop needs BeautyBOX's agreement to apply for a new shop (Seller Agreement 11.4,
 * DR-224): BeautyBOX closed the shop, or its owner closed it while BeautyBOX's notice to close it was in force. The
 * notice stays on the shop when it is closed; one that BeautyBOX withdrew is gone. Every closing but the owner's own
 * counts as BeautyBOX's, so a shop whose reason was written some other way is never taken for one the owner closed.
 */
export const needsBeautyboxAgreement = (seller: { status: string; pauseReason: string | null; closeNoticeGivenAt: Date | null }) =>
  seller.status === "CLOSED" && (seller.pauseReason !== CLOSED_BY_SHOP_REASON || seller.closeNoticeGivenAt !== null);
/** The notice BeautyBOX gives to close a shop without a serious reason (Seller Agreement 11.4; a unit test ties it to the text). */
export const CLOSE_NOTICE_DAYS = 14;
const DAY_MS = 86_400_000;

/** A slice of an order that is still on its way to the shopper. Delivered and cancelled ones are over. */
const ACTIVE_STATES: VendorOrderState[] = ["PAID_PENDING_ACCEPT", "ACCEPTED", "READY_FOR_PICKUP", "PICKED_UP", "IN_TRANSIT", "ON_HOLD"];

export type CloseBlockerCode = "ACTIVE_ORDERS" | "BALANCE_BELOW_ZERO" | "RETURN_PERIOD_OPEN" | "OPEN_RETURN_REQUESTS" | "PAYOUT_ACCOUNT_MISSING";
export type CloseBlocker = { code: CloseBlockerCode; message: string };
export type VendorCloseShop = {
  /** The shop's version. Send it back with the request for a code and with the closing. */
  version: number;
  /** What BeautyBOX holds for the shop, in whole RWF. Below zero when the shop owes BeautyBOX. */
  balanceRwf: number;
  /** Empty when the shop can be closed. */
  blockers: CloseBlocker[];
};
export type VendorShopClosed = { state: "CLOSED"; version: number };

const copy = {
  notApproved: "Only the owner of an approved shop can close it.",
  stale: "Your shop changed. Reload and try again.",
  blockedPrefix: "You cannot close your shop yet. ",
  confirmWord: `Type ${CLOSE_CONFIRM_WORD} to confirm.`,
} as const;

const kigaliDay = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Kigali", dateStyle: "long" });

type ShopFacts = {
  id: string; payoutMethod: string | null; payoutDestinationMasked: string | null;
  payoutDestinationVerifiedAt: Date | null; payoutAccountUpdatedAt: Date | null;
};

/** What stands between a shop and its closing, read the same way for the owner and for BeautyBOX. Read-only. */
export type CloseFacts = {
  /** Parts of orders still on their way to the shopper, or paid for and waiting on stock, or being paid for right now. */
  activeOrders: number;
  /** What BeautyBOX holds for the shop. Below zero when the shop owes BeautyBOX. */
  balance: bigint;
  /** When the last delivered order can no longer be returned; null when it has already passed or nothing was delivered. */
  returnPeriodEndsAt: Date | null;
  /** A shopper has asked to return something and nobody has decided. */
  openReturnRequests: boolean;
  /** The shop gave a payout account. */
  hasPayoutAccount: boolean;
  /** Finance has checked the current payout account (the test reservePayout makes). */
  payoutAccountChecked: boolean;
};

export async function readCloseFacts(client: Tx | Db, seller: ShopFacts, at: Date): Promise<CloseFacts> {
  const [active, delivered, awaited, balances] = await Promise.all([
    // Unpaid orders count only while a payment is still in flight: a shop cannot close under a shopper who is paying.
    client.vendorOrder.count({
      where: {
        // A part of an order that was delivered without it (earnings skipped) is over, whatever state it was left in.
        sellerId: seller.id, supersededAt: null, earningsSkippedAt: null,
        OR: [
          // A cancelled order is over for the shop too: nothing of it was with a rider (a whole-order cancel is
          // refused once anything was collected), its stock is back and its refund is owed. That cancel ends the
          // shop's open part with it (DR-221); an order cancelled before that change left the part in the state
          // it had, and the state alone would block the closing for ever.
          { state: { in: ACTIVE_STATES }, order: { state: { not: "CANCELLED" } } },
          // Unpaid parts count while the shopper's payment is unresolved, and once it has been taken: a paid order held for
          // stock keeps its parts awaiting payment until staff decide.
          {
            state: "AWAITING_PAYMENT",
            order: { state: { not: "CANCELLED" }, OR: [{ paidAt: { not: null } }, { attempts: { some: { state: { in: ["CREATED", "PENDING", "SUCCEEDED"] } } } }] },
          },
        ],
      },
    }),
    client.$queryRaw<{ latest: Date | null }[]>`
      SELECT MAX(COALESCE(delivered_confirmed_at, updated_at)) AS latest
        FROM commerce.vendor_orders
       WHERE seller_id = ${seller.id}::uuid AND state = 'DELIVERED' AND superseded_at IS NULL`,
    awaitedSlices(client, seller.id),
    sellerBalances(client as Tx, seller.id, at),
  ]);
  const latest = delivered[0]?.latest ?? null;
  const endsAt = latest ? returnDeadline(latest) : null;
  // The same test as reservePayout: an account Finance has not checked cannot be paid to.
  const checked = seller.payoutDestinationVerifiedAt !== null
    && (seller.payoutAccountUpdatedAt === null || seller.payoutDestinationVerifiedAt.getTime() >= seller.payoutAccountUpdatedAt.getTime());
  return {
    activeOrders: active,
    balance: balances.totalRwf,
    returnPeriodEndsAt: endsAt && endsAt.getTime() >= at.getTime() ? endsAt : null,
    openReturnRequests: (awaited.get(seller.id)?.length ?? 0) > 0,
    hasPayoutAccount: Boolean(seller.payoutMethod && seller.payoutDestinationMasked),
    payoutAccountChecked: checked,
  };
}

/**
 * Everything that stands in the way of the owner closing, in the order the owner should deal with it. Read-only; the
 * closing reads it again under the shop's lock.
 */
export async function closeBlockers(client: Tx | Db, seller: ShopFacts, at: Date): Promise<{ blockers: CloseBlocker[]; balanceRwf: number }> {
  const facts = await readCloseFacts(client, seller, at);
  const blockers: CloseBlocker[] = [];
  if (facts.activeOrders > 0) {
    blockers.push({ code: "ACTIVE_ORDERS", message: "You still have orders to finish. You can close your shop once they are delivered or cancelled." });
  }
  if (facts.balance < 0n) {
    blockers.push({
      code: "BALANCE_BELOW_ZERO",
      message: `Your balance is below zero: you owe BeautyBOX ${formatRwf(toRwf(-facts.balance))}. Contact BeautyBOX support to settle it first.`,
    });
  }
  if (facts.returnPeriodEndsAt) {
    blockers.push({
      code: "RETURN_PERIOD_OPEN",
      message: `A shopper can still return your last delivered order until ${kigaliDay.format(facts.returnPeriodEndsAt)}. You can close your shop after that.`,
    });
  }
  if (facts.openReturnRequests) {
    blockers.push({ code: "OPEN_RETURN_REQUESTS", message: "A shopper has asked to return an order. You can close your shop once BeautyBOX has dealt with the request." });
  }
  // The owner closes a shop that can be paid: an account BeautyBOX has not checked stops the owner here. The owner
  // changes the account on the Payout account page (DR-222) and waits for BeautyBOX to check it.
  if (facts.balance > 0n && (!facts.hasPayoutAccount || !facts.payoutAccountChecked)) {
    blockers.push({
      code: "PAYOUT_ACCOUNT_MISSING",
      message: "Your shop is owed money and has no payout account that BeautyBOX has checked, so BeautyBOX could not pay you. Add or correct it under Payout account in your shop settings, then wait until BeautyBOX has checked it.",
    });
  }
  return { blockers, balanceRwf: toSignedRwf(facts.balance) };
}

// ---- BeautyBOX closing a shop (DR-216) ---------------------------------------------------------------------

export type StaffCloseWarningCode = "BALANCE_BELOW_ZERO" | "RETURN_PERIOD_OPEN" | "OPEN_RETURN_REQUESTS" | "PAYOUT_ACCOUNT_UNCHECKED";
export type StaffCloseView = {
  /** True when nothing stands in the way: no order is left to finish. The warnings never stop BeautyBOX. */
  canClose: boolean;
  /** Only ACTIVE_ORDERS can stop BeautyBOX closing a shop. */
  blockers: { code: "ACTIVE_ORDERS"; message: string }[];
  warnings: { code: StaffCloseWarningCode; message: string }[];
  /** The 14 days' notice, when BeautyBOX has given it. */
  notice: { givenAt: string; closeableFrom: string; periodOver: boolean } | null;
  /** What BeautyBOX holds for the shop, in whole RWF. Below zero when the shop owes BeautyBOX. */
  balanceRwf: number;
};

export const noticeEndsAt = (givenAt: Date) => new Date(givenAt.getTime() + CLOSE_NOTICE_DAYS * DAY_MS);

/** What BeautyBOX staff see before they close a shop: what stops them, what to know, and where the notice stands. */
export function staffCloseView(facts: CloseFacts, seller: Pick<Seller, "closeNoticeGivenAt" | "status">, at: Date): StaffCloseView {
  const blockers: StaffCloseView["blockers"] = [];
  const warnings: StaffCloseView["warnings"] = [];
  if (facts.activeOrders > 0) {
    const n = facts.activeOrders;
    // Pausing a shop (the staff "Pause shop", status SUSPENDED) stops new orders and locks the shop out of its orders. It does
    // not put them on hold: Operations cancels what the rider has not collected (the order's "Cancel suspended shop items",
    // which needs a suspended shop), and an order the rider already has is delivered as usual.
    const first = seller.status === "SUSPENDED"
      ? "The shop is paused, so no new order starts and it can no longer work on its orders."
      : "Pause the shop first (\"Pause shop\" above): no new order starts and it can no longer work on its orders.";
    blockers.push({
      code: "ACTIVE_ORDERS",
      message: `${n} ${n === 1 ? "order is" : "orders are"} still to finish for this shop: paid and not yet delivered or cancelled, or a payment is in progress. ${first} Then cancel its items on each order the rider has not collected yet (on the order, "Cancel suspended shop items"); the orders the rider already has are delivered as usual. You can close the shop when none is left.`,
    });
  }
  if (facts.balance < 0n) {
    warnings.push({ code: "BALANCE_BELOW_ZERO", message: `The shop owes BeautyBOX ${formatRwf(toRwf(-facts.balance))}. Closing does not clear it: collect it as the Seller Agreement says (section 6.10).` });
  }
  if (facts.returnPeriodEndsAt) {
    warnings.push({ code: "RETURN_PERIOD_OPEN", message: `A shopper can still return the shop's last delivered order until ${kigaliDay.format(facts.returnPeriodEndsAt)}. A return then comes out of what the shop is owed.` });
  }
  if (facts.openReturnRequests) {
    warnings.push({ code: "OPEN_RETURN_REQUESTS", message: "A shopper has asked to return an order and nobody has decided. Decide it first if you can: the earnings of that order stay held back until you do." });
  }
  if (facts.balance > 0n && (!facts.hasPayoutAccount || !facts.payoutAccountChecked)) {
    // The owner can still add or change the payout account after the shop is closed (DR-222), and Finance can check it then.
    const owed = formatRwf(toRwf(facts.balance));
    warnings.push({
      code: "PAYOUT_ACCOUNT_UNCHECKED",
      message: facts.hasPayoutAccount
        ? `The shop is owed ${owed} and Finance has not checked its payout account. Finance can check it after the shop is closed and then pay it. The owner can still correct the account after the shop is closed, by signing in.`
        : `The shop is owed ${owed} and has no payout account, so BeautyBOX cannot pay it yet. The owner can still add one after the shop is closed, by signing in. Finance then checks it and pays.`,
    });
  }
  const given = seller.closeNoticeGivenAt;
  const notice = given
    ? { givenAt: given.toISOString(), closeableFrom: noticeEndsAt(given).toISOString(), periodOver: at.getTime() >= noticeEndsAt(given).getTime() }
    : null;
  return { canClose: blockers.length === 0, blockers, warnings, notice, balanceRwf: toSignedRwf(facts.balance) };
}

type ClosedHow = {
  actor: { type: "VENDOR" | "STAFF"; id: string };
  /** The audit action. */
  action: string;
  /** What staff see as the reason on a closed shop. */
  pauseReason: string;
  /** The e-mail to the shop's owners and contact address, and the base of its dedupe keys. */
  notice: { eventType: keyof typeof VENDOR_EMAIL_TEMPLATES; dedupeBase: string };
  /** Why the photo check was queued. */
  syncReason: string;
  /** The staff reason, for the audit. */
  reason?: string;
  /** Added to what the audit records after the closing. */
  details?: Record<string, unknown>;
  requestId: string | null;
};

/**
 * Makes a shop closed, in the caller's transaction and with the shop locked and checked: hides it, ends a pause,
 * schedules every identity document for deletion 90 days later (kyc-purge.ts; only the digest and the row stay),
 * tells the owners and the contact address, and audits it. The caller runs syncAfterCommit on the keys.
 */
export async function closeShopRows(tx: Tx, seller: Seller, at: Date, how: ClosedHow): Promise<{ updated: Seller; syncKeys: string[] }> {
  const settings = await currentSettings(tx);
  const updated = await tx.seller.update({
    where: { id: seller.id },
    data: {
      status: "CLOSED", isPaused: false, pauseReason: how.pauseReason, ownerPausedAt: null, visibleToShoppers: false,
      version: { increment: 1 }, updatedAt: at,
    },
  });
  let syncKeys: string[] = [];
  if (isSellerSellable(seller, settings) !== isSellerSellable(updated, settings)) {
    syncKeys = await queuePhotoSync(tx, seller.id, how.syncReason);
  }
  const documents = await tx.sellerKycDocument.findMany({ where: { sellerId: seller.id, status: { not: "PURGED" } }, select: { id: true } });
  for (const doc of documents) await enqueueKycPurge(tx, { docId: doc.id, reason: "CLOSED" });
  const noticesQueued = await queueSecurityNotices(tx, seller, how.notice.eventType, how.notice.dedupeBase);
  await audit(tx, {
    actor: how.actor, entityType: "seller", entityId: seller.id, action: how.action,
    before: { status: seller.status, isPaused: seller.isPaused, version: seller.version },
    after: { status: updated.status, version: updated.version, ...how.details, documentsScheduledForDeletion: documents.length, noticesQueued },
    ...(how.reason ? { reason: how.reason } : {}), requestId: how.requestId,
  });
  return { updated, syncKeys };
}

// ---- The owner closing the shop (DR-215) -------------------------------------------------------------------

function assertOwnerOfApprovedShop(ctx: VendorContext) {
  if (ctx.role !== "OWNER" || ctx.sellerStatus !== "APPROVED") throw new DomainError("FORBIDDEN", copy.notApproved);
}

const factsSelect = {
  id: true, version: true, type: true, status: true, isActive: true, payoutMethod: true, payoutDestinationMasked: true,
  payoutDestinationVerifiedAt: true, payoutAccountUpdatedAt: true,
} as const;

/** What stands between the owner and closing the shop, and what BeautyBOX will pay out. */
export async function getVendorCloseShop(ctx: VendorContext): Promise<VendorCloseShop> {
  assertOwnerOfApprovedShop(ctx);
  const seller = await db().seller.findFirst({ where: { id: ctx.sellerId, type: "THIRD_PARTY" }, select: factsSelect });
  if (!seller) throw notFound();
  return { version: seller.version, ...(await closeBlockers(db(), seller, now())) };
}

const bind = (sellerId: string, version: number) => ({
  action: CLOSE_SHOP_ACTION, resourceId: sellerId, expectedVersion: version, payload: { confirm: CLOSE_CONFIRM_WORD },
});

/** E-mails a 6-digit code for closing this shop at this version. Nothing is sent for a closing that could not happen. */
export async function issueCloseShopStepUp(ctx: VendorContext, input: { expectedVersion: number }) {
  assertOwnerOfApprovedShop(ctx);
  const seller = await db().seller.findFirst({ where: { id: ctx.sellerId, type: "THIRD_PARTY" }, select: factsSelect });
  if (!seller) throw notFound();
  if (seller.status !== "APPROVED" || !seller.isActive) throw new DomainError("FORBIDDEN", copy.notApproved);
  if (seller.version !== input.expectedVersion) throw new DomainError("VERSION_CONFLICT", copy.stale);
  const { blockers } = await closeBlockers(db(), seller, now());
  if (blockers[0]) throw new DomainError("ACTION_NOT_ALLOWED", copy.blockedPrefix + blockers[0].message);
  const { expiresAt, ...challenge } = await issueStepUpChallenge(ctx, bind(seller.id, seller.version));
  return { ...challenge, expiresAt: expiresAt.toISOString() };
}

/** Closes the shop. The code is spent here. Idempotent: a retry of a closing that went through changes nothing. */
export async function closeVendorShop(
  ctx: VendorContext,
  input: Omit<VendorCloseShopInput, "expectedSellerId">,
  idempotencyKey: string,
  requestId: string | null,
): Promise<VendorShopClosed> {
  const binding = bind(ctx.sellerId, input.expectedVersion);
  const challenge = { ...binding, challengeId: input.stepUp.challengeId };
  const scope = `vendor:${ctx.sellerId}:${ctx.membershipId}:close-shop`;
  const hash = requestHash("closeVendorShop", challenge);
  // A committed retry must not spend the code twice, and a closed shop has no session left to ask again with. A wrong
  // guess counts even when the request rolls back, so the proof is verified before the transaction.
  const prior = await db().idempotencyRecord.findUnique({ where: { scope_keyHash: { scope, keyHash: sha256Hex(idempotencyKey) } } });
  if (prior) {
    if (prior.requestHash !== hash || !prior.resourceId) throw new DomainError("IDEMPOTENCY_CONFLICT", "The request key is already in use.");
    return closedView(await db().seller.findFirst({ where: { id: ctx.sellerId } }));
  }
  assertOwnerOfApprovedShop(ctx);
  const proof = await verifyStepUpChallenge(ctx, { ...challenge, otp: input.stepUp.code });
  let syncKeys: string[] = [];
  const result = await transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, { scope, key: idempotencyKey, requestHash: hash });
    if (claim.kind === "REPLAY") return closedView(await tx.seller.findFirst({ where: { id: ctx.sellerId } }));
    // The owner's membership first (consuming the proof takes it), then the shop.
    await verifyAndConsumeStepUpChallenge(tx, ctx, { ...challenge, proof });
    const [seller] = await lockSellers(tx, [ctx.sellerId]);
    if (seller?.type !== "THIRD_PARTY") throw notFound();
    if (seller.status !== "APPROVED" || !seller.isActive) throw new DomainError("FORBIDDEN", copy.notApproved);
    if (seller.version !== input.expectedVersion) throw new DomainError("VERSION_CONFLICT", copy.stale);
    const at = now();
    // Read again under the shop's lock: an order may have been paid since the code was asked for.
    const { blockers, balanceRwf } = await closeBlockers(tx, seller, at);
    if (blockers[0]) throw new DomainError("ACTION_NOT_ALLOWED", copy.blockedPrefix + blockers[0].message);

    const closed = await closeShopRows(tx, seller, at, {
      actor: { type: "VENDOR", id: ctx.membershipId }, action: "VENDOR_SHOP_CLOSED", pauseReason: CLOSED_BY_SHOP_REASON,
      notice: { eventType: "VENDOR_SHOP_CLOSED", dedupeBase: `vendor-shop-closed:${seller.id}` },
      syncReason: "VENDOR_CLOSED_BY_OWNER", details: { balanceRwf: String(balanceRwf) }, requestId,
    });
    syncKeys = closed.syncKeys;
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "seller", resourceId: seller.id, responseStatus: 200 });
    return closedView(closed.updated);
  });
  await syncAfterCommit(syncKeys);
  return result;
}

function closedView(seller: { status: string; version: number } | null): VendorShopClosed {
  if (!seller || seller.status !== "CLOSED") throw notFound();
  return { state: "CLOSED", version: seller.version };
}
