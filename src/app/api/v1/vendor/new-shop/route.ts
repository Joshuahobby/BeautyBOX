import type { NextRequest } from "next/server";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { getVendorNewShop, startNewShop } from "@/modules/vendors/new-shop";
import { DomainError } from "@/modules/shared/errors";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorEndPromotionInput, vendorNewShopInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

// Contract getVendorNewShop (CC-67): whether the owner of a closed shop can apply for a new shop with the same
// sign-in now, and what stands in the way (DR-223). Only the owner of a closed shop.
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  const vendor = await vendorFrom(request, { allowClosed: true });
  const parsed = vendorEndPromotionInput.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!parsed.success) throw new DomainError("VALIDATION_ERROR", "Check the page parameters.");
  assertExpectedSeller(vendor, parsed.data.expectedSellerId);
  return jsonResponse(await getVendorNewShop(vendor), { requestId: ctx.requestId });
});

// Contract startVendorNewShop (CC-67): starts the new application. The sign-in then belongs to the new shop, a
// draft; the closed shop's money and statements stay readable. After it went through, the session is the new shop's,
// so a repeated request arrives from a shop that is applying: it is let in, and the command answers it from the key.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request, { allowClosed: true, allowDraft: true, allowPending: true });
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const input = await readJson(request, vendorNewShopInput);
  return jsonResponse(await startNewShop(vendor, input, key, ctx.requestId), { status: 201, requestId: ctx.requestId });
});
