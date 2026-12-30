import "server-only";
import type { VendorOrderState } from "@/generated/prisma/client";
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
import { queuePhotoSync, syncAfterCommit } from "./public-sync";
import { issueStepUpChallenge, verifyAndConsumeStepUpChallenge, verifyStepUpChallenge } from "./step-up";

// The owner of an approved shop closes it for good (spec 4.3.A "Closed", DR-215). Closing is refused while the shop
// still has orders to finish, while its balance is below zero, while the return period of its last delivered
// order has not ended and while a shopper has an open return request. The seller proves it is them with an
// e-mailed code and types the word CLOSE. A closed shop is hidden from shoppers; BeautyBOX pays out the balance
// on the next payout day (the minimum payout does not apply), and the owner can still read the shop's money and
// statements. BeautyBOX staff have no way to open a closed shop again.

export const CLOSE_SHOP_ACTION = "VENDOR_CLOSE_SHOP";
/** The word the owner types to confirm. */
export const CLOSE_CONFIRM_WORD = "CLOSE";
/** What staff see as the reason. The marker is the status, not this text. */
export const CLOSED_BY_SHOP_REASON = "Closed by the shop";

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

/**
 * Everything that stands in the way of closing, in the order the owner should deal with it. Read-only; the closing
 * reads it again under the shop's lock.
 */
export async function closeBlockers(client: Tx | Db, seller: ShopFacts, at: Date): Promise<{ blockers: CloseBlocker[]; balanceRwf: number }> {
  const blockers: CloseBlocker[] = [];
  const [active, delivered, awaited, balances] = await Promise.all([
    // Unpaid orders count only while a payment is still in flight: a shop cannot close under a shopper who is paying.
    client.vendorOrder.count({
      where: {
        // A part of an order that was delivered without it (earnings skipped) is over, whatever state it was left in.
        sellerId: seller.id, supersededAt: null, earningsSkippedAt: null,
        OR: [
          { state: { in: ACTIVE_STATES } },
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
  if (active > 0) {
    blockers.push({ code: "ACTIVE_ORDERS", message: "You still have orders to finish. You can close your shop once they are delivered or cancelled." });
  }
  if (balances.totalRwf < 0n) {
    blockers.push({
      code: "BALANCE_BELOW_ZERO",
      message: `Your balance is below zero: you owe BeautyBOX ${formatRwf(toRwf(-balances.totalRwf))}. Contact BeautyBOX support to settle it first.`,
    });
  }
  const latest = delivered[0]?.latest ?? null;
  if (latest && returnDeadline(latest).getTime() >= at.getTime()) {
    blockers.push({
      code: "RETURN_PERIOD_OPEN",
      message: `A shopper can still return your last delivered order until ${kigaliDay.format(returnDeadline(latest))}. You can close your shop after that.`,
    });
  }
  if ((awaited.get(seller.id)?.length ?? 0) > 0) {
    blockers.push({ code: "OPEN_RETURN_REQUESTS", message: "A shopper has asked to return an order. You can close your shop once BeautyBOX has dealt with the request." });
  }
  // The same test as reservePayout: an account Finance has not checked cannot be paid to, and a closed shop's account cannot be checked.
  const checked = seller.payoutDestinationVerifiedAt !== null
    && (seller.payoutAccountUpdatedAt === null || seller.payoutDestinationVerifiedAt.getTime() >= seller.payoutAccountUpdatedAt.getTime());
  if (balances.totalRwf > 0n && (!seller.payoutMethod || !seller.payoutDestinationMasked || !checked)) {
    blockers.push({
      code: "PAYOUT_ACCOUNT_MISSING",
      message: "Your shop is owed money and has no payout account that BeautyBOX has checked, so BeautyBOX could not pay you. Contact BeautyBOX support first.",
    });
  }
  return { blockers, balanceRwf: toSignedRwf(balances.totalRwf) };
}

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

    const settings = await currentSettings(tx);
    const updated = await tx.seller.update({
      where: { id: seller.id },
      data: {
        status: "CLOSED", isPaused: false, pauseReason: CLOSED_BY_SHOP_REASON, ownerPausedAt: null, visibleToShoppers: false,
        version: { increment: 1 }, updatedAt: at,
      },
    });
    if (isSellerSellable(seller, settings) !== isSellerSellable(updated, settings)) {
      syncKeys = await queuePhotoSync(tx, seller.id, "VENDOR_CLOSED_BY_OWNER");
    }
    // Identity documents are deleted 90 days after a shop is closed (kyc-purge.ts); only the digest and the row stay.
    const documents = await tx.sellerKycDocument.findMany({ where: { sellerId: seller.id, status: { not: "PURGED" } }, select: { id: true } });
    for (const doc of documents) await enqueueKycPurge(tx, { docId: doc.id, reason: "CLOSED" });
    const noticesQueued = await queueSecurityNotices(tx, seller, "VENDOR_SHOP_CLOSED", `vendor-shop-closed:${seller.id}`);
    await audit(tx, {
      actor: { type: "VENDOR", id: ctx.membershipId }, entityType: "seller", entityId: seller.id, action: "VENDOR_SHOP_CLOSED",
      before: { status: seller.status, isPaused: seller.isPaused, version: seller.version },
      after: { status: updated.status, version: updated.version, balanceRwf: String(balanceRwf), documentsScheduledForDeletion: documents.length, noticesQueued },
      requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "seller", resourceId: seller.id, responseStatus: 200 });
    return closedView(updated);
  });
  await syncAfterCommit(syncKeys);
  return result;
}

function closedView(seller: { status: string; version: number } | null): VendorShopClosed {
  if (!seller || seller.status !== "CLOSED") throw notFound();
  return { state: "CLOSED", version: seller.version };
}
