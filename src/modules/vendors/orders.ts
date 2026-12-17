import "server-only";
import { db } from "@/server/db";
import type { VendorContext } from "./identity";

/**
 * How many of this seller's orders wait on the seller now (ruling R-H11): current Vendor Order
 * slices in PAID_PENDING_ACCEPT, the only state that waits for the seller to accept. A slice from an
 * older snapshot revision is history and never counts. Scoped by the session's seller, never by input.
 */
export function countWaitingVendorOrders(ctx: Pick<VendorContext, "sellerId">): Promise<number> {
  return db().vendorOrder.count({
    where: { sellerId: ctx.sellerId, state: "PAID_PENDING_ACCEPT", supersededAt: null },
  });
}
