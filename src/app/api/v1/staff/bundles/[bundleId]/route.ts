import type { NextRequest } from "next/server";
import { z } from "@/lib/validation";
import {
  assertSameOrigin,
  idempotencyKeyFrom,
  jsonResponse,
  readJson,
  withApi,
} from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { updateBundle, updateBundleInput } from "@/modules/catalog/bundles";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { notFound } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";

export const PATCH = withApi<{ bundleId: string }>(
  async (request: NextRequest, { bundleId }, ctx) => {
    assertSameOrigin(request);
    if (!z.uuid().safeParse(bundleId).success) throw notFound();
    const staff = await staffFrom(request, "catalog.publish", ctx.requestId);
    const key = validateIdempotencyKey(idempotencyKeyFrom(request));
    const body = await readJson(request, updateBundleInput);
    return jsonResponse(
      await updateBundle(staff, bundleId, body, key, ctx.requestId),
      { requestId: ctx.requestId },
    );
  },
);
