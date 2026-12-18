import "server-only";
import { randomUUID } from "node:crypto";
import { MAX_STOCK } from "@/lib/vendor-product-form";
import { audit, SYSTEM_ACTOR } from "@/modules/audit/audit";
import { publishApprovedDraft } from "@/modules/catalog/admin";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { applyLotDelta } from "@/modules/inventory/stock";
import { enqueuePublicSyncBatch, ensurePublicCopies } from "@/modules/media/publication";
import { DomainError, notFound } from "@/modules/shared/errors";
import { transaction, type Tx } from "@/server/db";
import { logEvent } from "@/server/log";
import { lockProductWriter, type VendorContext } from "./identity";

// The database permits only one active location per seller. Reads and writes require approval too.
export const vendorLocation = { isActive: true, approvalState: "APPROVED" } as const;

export async function ensureVendorLot(tx: Tx, ctx: VendorContext, variantId: string): Promise<string> {
  // Serialize first receipts too, when there is no lot row to lock yet.
  const variants = await tx.$queryRaw<{ id: string }[]>`
    SELECT v.id FROM commerce.variants v JOIN commerce.products p ON p.id = v.product_id
    WHERE v.id = ${variantId}::uuid AND p.seller_id = ${ctx.sellerId}::uuid AND v.is_active FOR UPDATE OF v`;
  if (!variants.length) throw notFound();
  const location = await tx.dispatchLocation.findFirst({
    where: { ...vendorLocation, sellerId: ctx.sellerId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true },
  });
  if (!location) throw new DomainError("ACTION_NOT_ALLOWED", "Your shop needs an active dispatch location.");
  const lots = await tx.inventoryLot.findMany({
    where: { variantId, locationId: location.id, isActive: true, isVendorManaged: true }, select: { id: true }, take: 2,
  });
  if (lots.length > 1) throw new DomainError("ACTION_NOT_ALLOWED", "Ask support to check stock for this option.");
  if (lots[0]) return lots[0].id;
  const lot = await tx.inventoryLot.create({ data: {
    variantId, locationId: location.id, supplierId: null, ownership: "OWNED", isVendorManaged: true,
    batchReference: randomUUID(), quantityOnHand: 0, reviewState: "VERIFIED", dataOrigin: "VERIFIED",
  } });
  return lot.id;
}

type StockReceipt = { onHand: number; reserved: number; available: number; version: number };
type WaitingProduct = { productId: string; version: number };

/**
 * R16: an approved product that has not been in the shop since its approval goes live once the seller
 * adds stock. Right after the commit, in DR-041 order: its photos are made public, then it is published
 * through the catalogue's publication guard, only if it is still that approved, never-published draft
 * and nothing else blocks it. The batch job queued with the stock change is the durable backstop.
 */
async function publishWaitingProduct(waiting: WaitingProduct, requestId: string | null) {
  try {
    await ensurePublicCopies(waiting.productId);
    await publishApprovedDraft(waiting.productId, waiting.version, SYSTEM_ACTOR, requestId, { neverPublished: true });
  } catch {
    logEvent("warn", "vendor_stock_publish_deferred", {});
  }
}

export async function changeVendorStock(
  ctx: VendorContext,
  input: { variantId: string; expectedVersion: number; delta: number; productId: string },
  key: string,
  requestId: string | null,
): Promise<StockReceipt> {
  let waiting = null as WaitingProduct | null;
  const receipt = await transaction(async tx => {
    waiting = null;
    await lockProductWriter(tx, ctx);
    const { variantId, productId, expectedVersion, delta } = input;
    // Bind the route's product to the option before claiming a key or creating a lot.
    const [product] = await tx.$queryRaw<{ editable: boolean; waiting: boolean; version: number }[]>`
      SELECT p.publish_state <> 'ARCHIVED' AND p.moderation_state <> 'SUSPENDED' AS editable,
        p.moderation_state = 'APPROVED' AND p.publish_state = 'DRAFT' AND p.published_at IS NULL AS waiting, p.version
      FROM commerce.products p JOIN commerce.variants v ON v.product_id = p.id
      WHERE p.seller_id = ${ctx.sellerId}::uuid AND v.id = ${variantId}::uuid AND v.is_active AND p.id = ${productId}::uuid
      FOR SHARE OF p`;
    if (!product) throw notFound();
    const claim = await claimIdempotencyKey(tx, {
      scope: `vendor:${ctx.sellerId}:${ctx.membershipId}:stock`, key, requestHash: requestHash("changeVendorStock", input),
    });
    // Later orders may have changed the totals. Replay the original receipt.
    if (claim.kind === "REPLAY") return JSON.parse(claim.resourceId) as StockReceipt;
    if (!product.editable) throw new DomainError("ACTION_NOT_ALLOWED", "This product cannot be edited.");

    const lotId = await ensureVendorLot(tx, ctx, variantId);
    const lot = await tx.inventoryLot.findUniqueOrThrow({ where: { id: lotId } });
    if (lot.version !== expectedVersion) throw new DomainError("VERSION_CONFLICT", "Stock levels changed. Reload and try again.");
    const onHand = lot.quantityOnHand + delta;
    if (!Number.isInteger(delta) || !delta || onHand > MAX_STOCK || delta < -MAX_STOCK - 1) {
      throw new DomainError("VALIDATION_ERROR", "Enter a valid stock change.");
    }
    const actor = { type: "VENDOR" as const, id: ctx.membershipId };
    const reason = "Seller stock update";
    // One lot per command. Check the version again in the update alongside the
    // reservation floor, since checkout can reserve stock after our read.
    await applyLotDelta(tx, lotId, { onHand: delta, reserved: 0, committed: 0 }, {
      type: delta > 0 ? "RECEIPT" : "ADJUSTMENT", actor, reason,
    }, expectedVersion);
    const reserved = lot.reservedQty + lot.committedQty;
    const receipt = { onHand, reserved, available: onHand - reserved, version: lot.version + 1 };
    await audit(tx, { actor, entityType: "inventory_lot", entityId: lotId, action: "VENDOR_STOCK_CHANGED",
      before: { onHand: lot.quantityOnHand, version: lot.version }, after: receipt, reason, requestId });
    if (delta > 0 && product.waiting) {
      // A stock change leaves the product's version as it is: the batch publishes it at this version.
      await enqueuePublicSyncBatch(tx, { kind: "PRODUCT", productId }, "VENDOR_STOCK_ADDED", product.version, { neverPublished: true });
      waiting = { productId, version: product.version };
    }
    await completeIdempotencyKey(tx, claim.recordId, {
      resourceType: "vendor-stock", resourceId: JSON.stringify(receipt), responseStatus: 200,
    });
    return receipt;
  });
  if (waiting) await publishWaitingProduct(waiting, requestId);
  return receipt;
}
