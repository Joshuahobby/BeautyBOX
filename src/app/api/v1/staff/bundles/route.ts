import type { NextRequest } from "next/server";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { bundleInput, createBundle, listStaffBundles } from "@/modules/catalog/bundles";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";

export const dynamic = "force-dynamic";

// CC-28 (DR-075): bundles that are scheduled or live, or all of them with ?include=all.
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  await staffFrom(request, "catalog.read", ctx.requestId);
  const include = request.nextUrl.searchParams.get("include") === "all" ? "all" : "current";
  return jsonResponse({ items: await listStaffBundles({ include }) }, { requestId: ctx.requestId });
});

export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const staff = await staffFrom(request, "catalog.publish", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, bundleInput);
  return jsonResponse(await createBundle(staff, body, key, ctx.requestId), { status: 201, requestId: ctx.requestId });
});
