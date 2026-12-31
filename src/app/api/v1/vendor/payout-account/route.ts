import type { NextRequest } from "next/server";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { getVendorPayoutAccount, updateVendorPayoutDestination } from "@/modules/payouts/destination";
import { DomainError } from "@/modules/shared/errors";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorEndPromotionInput, vendorPayoutAccountInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

// Contract getVendorPayoutAccount (CC-66): the payout account BeautyBOX holds for the signed-in shop, masked, and
// whether Finance has checked it. The shop is the session's; no parameter selects another one. The owner of a closed
// shop may read it too (allowClosed): BeautyBOX can still owe a closed shop money (DR-222).
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  const vendor = await vendorFrom(request, { allowClosed: true });
  const parsed = vendorEndPromotionInput.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!parsed.success) throw new DomainError("VALIDATION_ERROR", "Check the page parameters.");
  assertExpectedSeller(vendor, parsed.data.expectedSellerId);
  return jsonResponse(await getVendorPayoutAccount(vendor), { requestId: ctx.requestId });
});

// Contract changeVendorPayoutAccount (CC-66): the owner of an approved or closed shop gives a new payout account, with
// the code e-mailed for exactly this account and this version of the shop. Payouts then wait 24 hours and for Finance
// to check the account. A shop in any other status is refused: an application changes its account in the form.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request, { allowClosed: true });
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const { expectedSellerId, stepUp, ...edit } = await readJson(request, vendorPayoutAccountInput);
  assertExpectedSeller(vendor, expectedSellerId);
  await updateVendorPayoutDestination(vendor, { ...edit, challengeId: stepUp.challengeId, otp: stepUp.code }, key, ctx.requestId);
  return jsonResponse(await getVendorPayoutAccount(vendor), { requestId: ctx.requestId });
});
