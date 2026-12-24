import type { NextRequest } from "next/server";
import { z } from "zod";
import { readProfile, saveDisplayName } from "@/modules/customers/identity";
import { jsonResponse, readJson, withApi } from "@/server/http/api";
import { customerChanging, customerReading } from "@/server/http/customer";

export const dynamic = "force-dynamic";

const input = z.strictObject({ displayName: z.string().max(200).nullable() });

export const GET = withApi(async (request: NextRequest, _params, ctx) =>
  jsonResponse(await readProfile(await customerReading(request)), { requestId: ctx.requestId }));

// Changes the name only. Setting the same name again changes nothing, so the key is required but not replayed.
export const PATCH = withApi(async (request: NextRequest, _params, ctx) => {
  const { customer } = await customerChanging(request, "accountChange");
  const { displayName } = await readJson(request, input);
  return jsonResponse(await saveDisplayName(customer, displayName, ctx.requestId), { requestId: ctx.requestId });
});
