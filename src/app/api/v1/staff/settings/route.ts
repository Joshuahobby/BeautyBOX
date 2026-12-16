import type { NextRequest } from "next/server";
import { DomainError } from "@/modules/shared/errors";
import {
  assertSameOrigin,
  idempotencyKeyFrom,
  jsonResponse,
  readJson,
  withApi,
} from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { settingsUpdateInput } from "@/server/http/staff-schemas";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { getSettings, updateSettings } from "@/modules/settings/admin";
import { currentSettings } from "@/modules/settings/settings";

export const dynamic = "force-dynamic";

// Contract getSettings / updateSettings (ADMIN; FINANCE may read). Every change is a new
// version; publicationBlocks are recomputed by the server and never accepted from input.
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  const staff = await staffFrom(request, "settings.read", ctx.requestId);
  return jsonResponse(await getSettings(staff), { requestId: ctx.requestId });
});

export const PUT = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const staff = await staffFrom(request, "settings.write", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, settingsUpdateInput, {
    maxBytes: 128 * 1024,
  });
  // Turning it on is refused until shoppers can see and buy from seller shops (M3b). A save that only
  // sends back a value already on is not a change. The settings module can still switch it, which is
  // how the hand-off to the public photo copies is tested.
  if (body.settings.marketplaceEnabled && !(await currentSettings()).marketplaceEnabled) {
    const message = "Showing seller shops to shoppers is not available yet.";
    throw new DomainError("VALIDATION_ERROR", message, { fieldErrors: [{ field: "settings.marketplaceEnabled", message }] });
  }
  return jsonResponse(await updateSettings(staff, body, key, ctx.requestId), {
    requestId: ctx.requestId,
  });
});
