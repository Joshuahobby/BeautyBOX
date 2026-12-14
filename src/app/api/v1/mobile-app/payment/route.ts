import { z } from "zod";
import { db, transaction } from "@/server/db";
import { lockOwnCheckout } from "@/modules/checkout/checkout";
import {
  assertSameOrigin,
  jsonResponse,
  readJson,
  withApi,
} from "@/server/http/api";
import { viewerFrom } from "@/server/http/session";
import { rateLimit } from "@/server/http/rate-limit";
import { currentSettings } from "@/modules/settings/settings";
import { canViewOrder } from "@/modules/orders/access";
import { notFound } from "@/modules/shared/errors";

// A digest only correlates a lost response. The original guest cookie and current
// order authorization are required even if someone obtains that digest.
export const POST = withApi(async (request, _params, ctx) => {
  assertSameOrigin(request);
  const viewer = await viewerFrom(request);
  const guest = viewer.guestSession;
  if (!guest || !(await currentSettings()).pwaRecovery) throw notFound();
  await rateLimit("statusRead", guest.id);
  const { digest, closeIfMissingFor } = await readJson(
    request,
    z.strictObject({
      digest: z.string().regex(/^[a-f0-9]{64}$/),
      closeIfMissingFor: z.uuid().optional(),
    }),
  );
  if (closeIfMissingFor) {
    // An ordinary lookup never closes a request. Only an explicit check for
    // this guest's original checkout can seal an unstarted intent. Take the
    // same unique index and checkout locks, in the same order, as startPayment.
    // A racing payment wins or is rejected by the conflicting request hash.
    const closed = await transaction(async (tx) => {
      const scope = "guest:" + guest.id + ":start-payment:" + closeIfMissingFor;
      await tx.$executeRaw`
        INSERT INTO commerce.idempotency_records
          (scope,key_hash,request_hash,resource_id,resource_type,response_status)
        VALUES (${scope},${digest},'closed-before-payment',${closeIfMissingFor},'closed_payment_request',409)
        ON CONFLICT (scope,key_hash) DO NOTHING`;
      const checkout = await lockOwnCheckout(tx, guest, closeIfMissingFor);
      const record = await tx.idempotencyRecord.findUniqueOrThrow({
        where: { scope_keyHash: { scope, keyHash: digest } },
      });
      if (record.resourceType !== "closed_payment_request") return false;
      if (
        checkout.state === "PAYMENT_PENDING" ||
        checkout.state === "CONVERTED"
      )
        throw notFound();
      return true;
    });
    if (closed)
      return jsonResponse(
        { attemptId: null, state: "NOT_STARTED" },
        { requestId: ctx.requestId },
      );
  }
  const record = await db().idempotencyRecord.findFirst({
    where: {
      scope: { startsWith: "guest:" + guest.id + ":start-payment:" },
      keyHash: digest,
      resourceType: "payment_attempt",
    },
    select: { resourceId: true },
  });
  const attempt = record?.resourceId
    ? await db().paymentAttempt.findUnique({
        where: { id: record.resourceId },
        select: { id: true, orderId: true, state: true },
      })
    : null;
  if (!attempt || !(await canViewOrder(attempt.orderId, viewer)))
    throw notFound();
  return jsonResponse(
    { attemptId: attempt.id, state: attempt.state },
    { requestId: ctx.requestId },
  );
});
