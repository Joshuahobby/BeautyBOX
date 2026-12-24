import type { NextRequest } from "next/server";
import { listAddresses, saveAddress } from "@/modules/customers/addresses";
import { jsonResponse, readJson, withApi } from "@/server/http/api";
import { customerChanging, customerReading } from "@/server/http/customer";
import { customerAddressInput } from "@/server/http/schemas";

export const dynamic = "force-dynamic";

export const GET = withApi(async (request: NextRequest, _params, ctx) =>
  jsonResponse({ items: await listAddresses(await customerReading(request)) }, { requestId: ctx.requestId }));

// Saves a new address (DR-201). Repeating the request with its Idempotency-Key never saves a second one.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  const { customer, idempotencyKey } = await customerChanging(request, "accountChange");
  const address = await saveAddress(customer, await readJson(request, customerAddressInput), { idempotencyKey, requestId: ctx.requestId });
  return jsonResponse(address, { status: 201, requestId: ctx.requestId });
});
