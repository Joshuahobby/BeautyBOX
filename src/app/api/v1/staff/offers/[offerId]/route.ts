import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { updateOffer, updateOfferInput } from "@/modules/catalog/offers";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { notFound } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";

// CC-36 (DR-101): edit a scheduled or live offer's campaign, percentage, or window.
export const PATCH = withApi<{ offerId: string }>(async (request: NextRequest, { offerId }, ctx) => {
  assertSameOrigin(request);
  if (!z.uuid().safeParse(offerId).success) throw notFound();
  const staff = await staffFrom(request, "catalog.publish", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, updateOfferInput);
  return jsonResponse(await updateOffer(staff, offerId, body, key, ctx.requestId), { requestId: ctx.requestId });
});
