import { type NextRequest } from "next/server";
import { requireNezaSettings } from "@/modules/neza/access";
import { recordMetric } from "@/modules/neza/metrics";
import { eventInputSchema } from "@/modules/neza/turn";
import { assertSameOrigin, jsonResponse, readJson, withApi } from "@/server/http/api";
import { rateLimit } from "@/server/http/rate-limit";
import { guestFrom } from "@/server/http/session";

export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  await requireNezaSettings();
  const session = await guestFrom(request);
  await rateLimit("nezaEvents", session.id);
  const event = await readJson(request, eventInputSchema, { maxBytes: 256 });
  await recordMetric(event).catch(() => undefined);
  return jsonResponse({ accepted: true }, { requestId: ctx.requestId });
});
