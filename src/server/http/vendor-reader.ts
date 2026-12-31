import "server-only";
import type { NextRequest } from "next/server";
import { DomainError } from "@/modules/shared/errors";
import { earlierShopOf } from "@/modules/vendors/new-shop";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";
import { vendorFrom } from "./vendor";
import { vendorMoneyQuery } from "./vendor-schemas";

/**
 * Whose money and statements a read is for: the signed-in shop (a closed shop's owner may still read, DR-215), or,
 * with `formerSellerId`, an earlier closed shop the same sign-in owned (DR-223). For an earlier shop the session may
 * belong to a shop in any state a seller can sign in with, an application included: the earlier shop is checked
 * against the sign-in, not against the current shop. Read only; nothing here lets an earlier shop be changed.
 */
export async function vendorMoneyReader(request: NextRequest): Promise<{ sellerId: string }> {
  const former = request.nextUrl.searchParams.has("formerSellerId");
  const vendor = await vendorFrom(request, former ? { allowDraft: true, allowPending: true, allowClosed: true } : { allowClosed: true });
  const parsed = vendorMoneyQuery.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!parsed.success) throw new DomainError("VALIDATION_ERROR", "Check the page parameters.");
  assertExpectedSeller(vendor, parsed.data.expectedSellerId);
  if (!parsed.data.formerSellerId) return { sellerId: vendor.sellerId };
  return { sellerId: (await earlierShopOf(vendor, parsed.data.formerSellerId)).sellerId };
}
