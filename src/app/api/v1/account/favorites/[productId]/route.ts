import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { setFavorite } from "@/modules/customers/favorites";
import { notFound } from "@/modules/shared/errors";
import { withApi } from "@/server/http/api";
import { customerChanging } from "@/server/http/customer";

export const dynamic = "force-dynamic";

const change = (on: boolean) => withApi<{ productId: string }>(async (request: NextRequest, params, ctx) => {
  const { customer } = await customerChanging(request, "accountChange");
  if (!z.uuid().safeParse(params.productId).success) throw notFound();
  await setFavorite(customer, params.productId, on, ctx.requestId);
  return new NextResponse(null, { status: 204, headers: { "Cache-Control": "private, no-store, max-age=0" } });
});

// Both say how the list should be, so repeating one changes nothing.
export const PUT = change(true);
export const DELETE = change(false);
