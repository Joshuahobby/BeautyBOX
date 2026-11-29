import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { endOffer, endOfferInput } from "@/modules/catalog/offers";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { notFound } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";

// CC-27 (DR-073): end a scheduled or live offer now.
export const POST = withApi<{ offerId: string }>(async (request: NextRequest, { offerId }, ctx) => {
  assertSameOrigin(request);
  if (!z.uuid().safeParse(offerId).success) throw notFound();
  const staff = await staffFrom(request, "catalog.publish", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, endOfferInput);
  return jsonResponse(await endOffer(staff, offerId, body, key, ctx.requestId), { requestId: ctx.requestId });
});
