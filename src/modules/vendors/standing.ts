/**
 * Whether a shop may handle the orders shoppers have already paid for: accept them, get them ready, hand them
 * over and cancel them. It must be a switched-on, approved marketplace shop that BeautyBOX has not paused. A shop
 * that its owner paused itself (ownerPausedAt, DR-214) still may: a paid order in flight goes on (spec 4.3.A).
 * A shop BeautyBOX suspended is refused by its status; a paused shop without ownerPausedAt is refused here.
 */
export type ShopStanding = { type: string; status: string; isActive: boolean; isPaused: boolean; ownerPausedAt: Date | null };

export const MAY_HANDLE_PAID_ORDERS_SELECT = { type: true, status: true, isActive: true, isPaused: true, ownerPausedAt: true } as const;

export function mayHandlePaidOrders(shop: ShopStanding): boolean {
  return shop.type === "THIRD_PARTY" && shop.status === "APPROVED" && shop.isActive && (!shop.isPaused || shop.ownerPausedAt !== null);
}

/**
 * Whether a shop takes new orders now: approved, switched on and not paused. A closed, suspended or rejected
 * shop does not, and neither does a paused one, whoever paused it (Seller Agreement 11.1: a paused shop "takes
 * no new orders"). Whether shoppers can see the shop (visibleToShoppers, the marketplace switch) is left out on
 * purpose: those decide what is shown, and the basket checks them; this decides whether the shop itself can
 * still be given an order. Read it under a seller lock (lockSellersShared) wherever the answer must hold until
 * the command commits (DR-219).
 */
export function takesNewOrders(shop: Pick<ShopStanding, "status" | "isActive" | "isPaused">): boolean {
  return shop.status === "APPROVED" && shop.isActive && !shop.isPaused;
}
