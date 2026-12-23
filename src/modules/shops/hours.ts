import "server-only";
import type { Db, Tx } from "@/server/db";
import { kigaliOpenState } from "@/lib/kigali-cutoff";
import { parseHours, type WeeklyHours } from "@/lib/weekly-hours";

// A marketplace shop's opening hours as shoppers are told them (Phase 2 M3b-2).
//
// The hours are those of the dispatch point the shop's goods leave from: its oldest active,
// approved one, the same pick as a delivery quote makes (bagOrigins). BeautyBOX's own shop has
// no shop hours here: it is always shown as open.

export type ShopOpenState = { hours: WeeklyHours | null; openNow: boolean; nextOpenLabel: string | null };

/** Always open, nothing to announce: BeautyBOX's own shop, and a shop without stored hours. */
export const ALWAYS_OPEN: ShopOpenState = { hours: null, openNow: true, nextOpenLabel: null };

/** The opening state at `at` of each of these marketplace shops. A shop without a dispatch point is not in the map. */
export async function shopOpenStates(client: Db | Tx, sellerIds: readonly string[], at: Date): Promise<Map<string, ShopOpenState>> {
  const states = new Map<string, ShopOpenState>();
  if (sellerIds.length === 0) return states;
  const locations = await client.dispatchLocation.findMany({
    where: { sellerId: { in: [...sellerIds] }, isActive: true, approvalState: "APPROVED" },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { sellerId: true, hours: true },
  });
  for (const location of locations) {
    if (states.has(location.sellerId)) continue;
    const hours = parseHours(location.hours);
    states.set(location.sellerId, { hours, ...kigaliOpenState(hours, at) });
  }
  return states;
}
