import type { NextRequest } from "next/server";
import {
  assertSameOrigin,
  jsonResponse,
  readJson,
  withApi,
} from "@/server/http/api";
import { pointSchema } from "@/server/http/schemas";
import { guestFrom } from "@/server/http/session";
import { rateLimit } from "@/server/http/rate-limit";
import { checkDeliveryLocation } from "@/modules/delivery/check";

export const dynamic = "force-dynamic";

// CC-31 / DR-093 (checkDeliveryLocation): does the shop deliver to this pin, and the
// distance-band fee where bands price delivery. The pin travels in the body, not the URL,
// so it stays out of access logs; nothing is stored. Not a quote: checkout prices the
// confirmed pin before payment.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const session = await guestFrom(request);
  await rateLimit("quote", `delivery-check:${session.id}`);
  const body = await readJson(request, pointSchema, { maxBytes: 1024 });
  const point = {
    lat: Math.round(body.lat * 1e6) / 1e6,
    lng: Math.round(body.lng * 1e6) / 1e6,
  };
  return jsonResponse(await checkDeliveryLocation(point), {
    requestId: ctx.requestId,
  });
});
