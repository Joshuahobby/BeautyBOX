import {
  assertSameOrigin,
  jsonResponse,
  readJson,
  withApi,
  clientAddress,
} from "@/server/http/api";
import { viewerFrom } from "@/server/http/session";
import { rateLimit } from "@/server/http/rate-limit";
import { viewerKey } from "@/modules/orders/access";
import {
  alertInput,
  enroll,
  pushSubscription,
  unsubscribe,
} from "@/modules/notifications/push";

export const POST = withApi(async (request, _params, ctx) => {
  assertSameOrigin(request);
  const viewer = await viewerFrom(request);
  await rateLimit("orderAction", viewerKey(viewer));
  const input = await readJson(request, alertInput);
  return jsonResponse(await enroll(viewer, input), {
    requestId: ctx.requestId,
  });
});

export const PUT = withApi(async (request, _params, ctx) => {
  assertSameOrigin(request);
  const viewer = await viewerFrom(request);
  await rateLimit("statusRead", viewerKey(viewer));
  const input = await readJson(request, alertInput);
  return jsonResponse(await enroll(viewer, input, true), {
    requestId: ctx.requestId,
  });
});

export const DELETE = withApi(async (request, _params, ctx) => {
  assertSameOrigin(request);
  await rateLimit("orderAction", clientAddress(request));
  const input = await readJson(request, pushSubscription);
  return jsonResponse(await unsubscribe(input), { requestId: ctx.requestId });
});
