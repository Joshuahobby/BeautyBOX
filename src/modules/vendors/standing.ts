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
