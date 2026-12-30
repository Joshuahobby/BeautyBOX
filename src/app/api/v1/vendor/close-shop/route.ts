import type { NextRequest } from "next/server";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { DomainError } from "@/modules/shared/errors";
import { closeVendorShop, getVendorCloseShop } from "@/modules/vendors/close-shop";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorCloseShopInput, vendorEndPromotionInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

// Contract getVendorCloseShop (CC-62): what stands between the owner and closing the shop. The shop is the session's.
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  const vendor = await vendorFrom(request);
  const parsed = vendorEndPromotionInput.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!parsed.success) throw new DomainError("VALIDATION_ERROR", "Check the page parameters.");
  assertExpectedSeller(vendor, parsed.data.expectedSellerId);
  return jsonResponse(await getVendorCloseShop(vendor), { requestId: ctx.requestId });
});

// Contract closeVendorShop (CC-62): the owner closes the shop for good, with the e-mailed code and the word CLOSE.
// A closed shop has no session left, so a retry of a closing that went through is let in (allowClosed); every other
// closed-shop request is refused by the shop's status.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request, { allowClosed: true });
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const { expectedSellerId, ...input } = await readJson(request, vendorCloseShopInput);
  assertExpectedSeller(vendor, expectedSellerId);
  return jsonResponse(await closeVendorShop(vendor, input, key, ctx.requestId), { requestId: ctx.requestId });
});
