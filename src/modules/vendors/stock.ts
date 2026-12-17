import "server-only";
import { randomUUID } from "node:crypto";
import { DomainError, notFound } from "@/modules/shared/errors";
import type { Tx } from "@/server/db";
import type { VendorContext } from "./identity";

export async function ensureVendorLot(tx: Tx, ctx: VendorContext, variantId: string): Promise<string> {
  // Serialize first receipts too, when there is no lot row to lock yet.
  const variants = await tx.$queryRaw<{ id: string }[]>`
    SELECT v.id FROM commerce.variants v JOIN commerce.products p ON p.id = v.product_id
    WHERE v.id = ${variantId}::uuid AND p.seller_id = ${ctx.sellerId}::uuid AND v.is_active FOR UPDATE OF v`;
  if (!variants.length) throw notFound();
  const location = await tx.dispatchLocation.findFirst({
    where: { sellerId: ctx.sellerId, isActive: true, approvalState: "APPROVED" }, select: { id: true },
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
