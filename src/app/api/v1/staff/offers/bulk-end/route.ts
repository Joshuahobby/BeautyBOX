import type { NextRequest } from "next/server";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { bulkEndOffers, bulkEndOffersInput } from "@/modules/catalog/offers";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";

export const dynamic = "force-dynamic";

// CC-36 (DR-101): end multiple scheduled or live offers with one audit reason.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const staff = await staffFrom(request, "catalog.publish", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, bulkEndOffersInput);
  return jsonResponse({ results: await bulkEndOffers(staff, body, key, ctx.requestId) }, { requestId: ctx.requestId });
});
