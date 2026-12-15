import "server-only";
import type { Fulfillment, Prisma } from "@/generated/prisma/client";
import type { Tx } from "@/server/db";

// Phase 2 M0 compatibility (DR-037): every single-fulfillment read and write addresses the
// composite unique key (order_id, sequence = 1) so Phase 1 code stays safe when M3b drops
// the legacy fulfillments_order_id_key unique index and introduces multi-vendor fulfillments.
export const PRIMARY_FULFILLMENT_SEQUENCE = 1;

const primaryWhere = (orderId: string) => ({
  orderId_sequence: { orderId, sequence: PRIMARY_FULFILLMENT_SEQUENCE },
});

export async function findPrimaryFulfillment(tx: Tx, orderId: string): Promise<Fulfillment | null> {
  return tx.fulfillment.findUnique({ where: primaryWhere(orderId) });
}

export async function ensurePrimaryFulfillment(tx: Tx, orderId: string): Promise<Fulfillment> {
  return tx.fulfillment.upsert({
    where: primaryWhere(orderId),
    create: { orderId, sequence: PRIMARY_FULFILLMENT_SEQUENCE },
    update: {},
  });
}

export async function updatePrimaryFulfillment(
  tx: Tx,
  orderId: string,
  data: Prisma.FulfillmentUpdateInput,
): Promise<Fulfillment> {
  return tx.fulfillment.update({ where: primaryWhere(orderId), data });
}
