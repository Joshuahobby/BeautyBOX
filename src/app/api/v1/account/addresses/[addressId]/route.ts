import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { removeAddress, saveAddress } from "@/modules/customers/addresses";
import { notFound } from "@/modules/shared/errors";
import { jsonResponse, readJson, withApi } from "@/server/http/api";
import { customerChanging } from "@/server/http/customer";
import { customerAddressInput } from "@/server/http/schemas";

export const dynamic = "force-dynamic";

const known = (addressId: string) => {
  if (!z.uuid().safeParse(addressId).success) throw notFound();
  return addressId;
};

// Replaces the whole address. Another customer's address answers 404, like one that does not exist.
export const PUT = withApi<{ addressId: string }>(async (request: NextRequest, params, ctx) => {
  const { customer, idempotencyKey } = await customerChanging(request, "accountChange");
  const addressId = known(params.addressId);
  const address = await saveAddress(customer, await readJson(request, customerAddressInput), { addressId, idempotencyKey, requestId: ctx.requestId });
  return jsonResponse(address, { requestId: ctx.requestId });
});

export const DELETE = withApi<{ addressId: string }>(async (request: NextRequest, params, ctx) => {
  const { customer } = await customerChanging(request, "accountChange");
  await removeAddress(customer, known(params.addressId), ctx.requestId);
  return new NextResponse(null, { status: 204, headers: { "Cache-Control": "private, no-store, max-age=0" } });
});
