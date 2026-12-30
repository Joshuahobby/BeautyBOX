import type { NextRequest } from "next/server";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { DomainError } from "@/modules/shared/errors";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";
import { getVendorShopStatus, setVendorShopState } from "@/modules/vendors/shop-status";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorEndPromotionInput, vendorShopStatusInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

// Contract getVendorShopStatus (CC-61): whether the signed-in shop is open to shoppers or paused by its owner.
// The shop is the session's; no parameter selects another one.
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  const vendor = await vendorFrom(request);
  const parsed = vendorEndPromotionInput.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!parsed.success) throw new DomainError("VALIDATION_ERROR", "Check the page parameters.");
  assertExpectedSeller(vendor, parsed.data.expectedSellerId);
  return jsonResponse(await getVendorShopStatus(vendor), { requestId: ctx.requestId });
});

// Contract setVendorShopStatus (CC-61): the owner pauses the shop or opens it again. No code: it hides the shop,
// moves no money and is undone with one tap. Orders that are already paid go on.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const { expectedSellerId, ...input } = await readJson(request, vendorShopStatusInput);
  assertExpectedSeller(vendor, expectedSellerId);
  return jsonResponse(await setVendorShopState(vendor, input, key, ctx.requestId), { requestId: ctx.requestId });
});
