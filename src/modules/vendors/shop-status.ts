import "server-only";
import { audit } from "@/modules/audit/audit";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { isSellerSellable } from "@/modules/inventory/eligibility";
import { currentSettings } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { lockSellers, setCommandTimeouts } from "@/modules/shared/locks";
import { db, transaction } from "@/server/db";
import type { VendorShopStatusInput } from "@/server/http/vendor-schemas";
import type { VendorContext } from "./identity";
import { queueSecurityNotices } from "./notice-recipients";
import { queuePhotoSync, syncAfterCommit } from "./public-sync";

// The owner of an approved shop pauses it and opens it again (spec 4.1 "Paused", DR-214). A paused shop is hidden
// from shoppers and takes no new order; orders that are already paid go on to delivery and payout. No code is
// asked for: it hides the shop, moves no money and is undone with one tap. The owners and the contact address are
// told, so a stolen sign-in cannot pause the shop quietly.
//
// The owner's pause is marked by ownerPausedAt (the shop is isPaused as well, so every shopper read hides it). Only
// a pause with that mark can be undone here: a pause that BeautyBOX set can never be undone by the shop. A shop
// paused by its owner still hands over the orders shoppers have paid for (standing.ts).

/** What BeautyBOX staff see as the reason. The marker is ownerPausedAt, not this text. */
export const SELF_PAUSE_REASON = "Paused by the shop";

export type VendorShopStatus = {
  state: "OPEN" | "PAUSED";
  /** The shop's version. Send it back with the change. */
  version: number;
};

const copy = {
  notApproved: "Only the owner of an approved shop can pause it.",
  alreadyPaused: "Your shop is already paused.",
  alreadyOpen: "Your shop is already open.",
  byBeautyBox: "BeautyBOX paused this shop. Contact BeautyBOX support to open it again.",
  stale: "Your shop changed. Reload and try again.",
} as const;

const view = (seller: { isPaused: boolean; version: number }): VendorShopStatus => ({
  state: seller.isPaused ? "PAUSED" : "OPEN", version: seller.version,
});

/** Whether the shop shoppers can see, as the owner sees it. */
export async function getVendorShopStatus(ctx: VendorContext): Promise<VendorShopStatus> {
  const seller = await db().seller.findFirst({ where: { id: ctx.sellerId, type: "THIRD_PARTY" }, select: { isPaused: true, version: true } });
  if (!seller) throw notFound();
  return view(seller);
}

/** Pauses the shop, or opens it again. The change is versioned and idempotent. */
export async function setVendorShopState(
  ctx: VendorContext,
  input: Pick<VendorShopStatusInput, "expectedVersion" | "state">,
  idempotencyKey: string,
  requestId: string | null,
): Promise<VendorShopStatus> {
  if (ctx.role !== "OWNER" || ctx.sellerStatus !== "APPROVED") throw new DomainError("FORBIDDEN", copy.notApproved);
  const pausing = input.state === "PAUSED";
  let syncKeys: string[] = [];
  const result = await transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, {
      scope: `vendor:${ctx.sellerId}:${ctx.membershipId}:shop-status`, key: idempotencyKey,
      requestHash: requestHash("setVendorShopState", { state: input.state, expectedVersion: input.expectedVersion }),
    });
    const [seller] = await lockSellers(tx, [ctx.sellerId]);
    if (seller?.type !== "THIRD_PARTY") throw notFound();
    // A retry of a change that went through shows where the shop stands now.
    if (claim.kind === "REPLAY") return view(seller);
    if (seller.version !== input.expectedVersion) throw new DomainError("VERSION_CONFLICT", copy.stale);
    if (seller.status !== "APPROVED" || !seller.isActive) throw new DomainError("FORBIDDEN", copy.notApproved);
    if (pausing && seller.isPaused) throw new DomainError("ACTION_NOT_ALLOWED", copy.alreadyPaused);
    if (!pausing && !seller.isPaused) throw new DomainError("ACTION_NOT_ALLOWED", copy.alreadyOpen);
    if (!pausing && !seller.ownerPausedAt) throw new DomainError("ACTION_NOT_ALLOWED", copy.byBeautyBox);

    const settings = await currentSettings(tx);
    const updated = await tx.seller.update({
      where: { id: seller.id },
      data: {
        isPaused: pausing, pauseReason: pausing ? SELF_PAUSE_REASON : null, ownerPausedAt: pausing ? now() : null,
        version: { increment: 1 }, updatedAt: now(),
      },
    });
    // Shoppers see a shop's photos only while the shop is sellable (and the marketplace is open).
    if (isSellerSellable(seller, settings) !== isSellerSellable(updated, settings)) {
      syncKeys = await queuePhotoSync(tx, seller.id, pausing ? "VENDOR_PAUSED_BY_OWNER" : "VENDOR_OPENED_BY_OWNER");
    }
    await audit(tx, {
      actor: { type: "VENDOR", id: ctx.membershipId }, entityType: "seller", entityId: seller.id,
      action: pausing ? "VENDOR_PAUSED_BY_OWNER" : "VENDOR_OPENED_BY_OWNER",
      before: { isPaused: seller.isPaused, version: seller.version }, after: { isPaused: updated.isPaused, version: updated.version }, requestId,
    });
    await queueSecurityNotices(
      tx, seller, pausing ? "VENDOR_SHOP_PAUSED" : "VENDOR_SHOP_OPENED", `vendor-shop-${pausing ? "paused" : "opened"}:${seller.id}:${updated.version}`,
    );
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "seller", resourceId: seller.id, responseStatus: 200 });
    return view(updated);
  });
  await syncAfterCommit(syncKeys);
  return result;
}
