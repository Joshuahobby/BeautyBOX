import { randomUUID } from "node:crypto";
import { db, transaction } from "@/server/db";
import { serverEnv } from "@/server/env";
import { assertFixturesAllowed } from "@/modules/dev/fixtures";
import { syncFirstPartySlices, writeRevisionSlices } from "@/modules/orders/vendor-orders";

// Preview-only synthetic orders. Never connects to a remote host or sends a payment.
async function main() {
  const env = serverEnv();
  const target = new URL(env.DATABASE_URL);
  if (
    env.APP_ENV !== "local" ||
    !["127.0.0.1", "localhost", "::1"].includes(target.hostname) ||
    target.pathname !== "/beautybox_dev"
  )
    throw new Error("Demo orders require the local development database.");
  await assertFixturesAllowed();
  const settings = await db().settingsVersion.findFirstOrThrow({
    orderBy: { version: "desc" },
  });
  const location = await db().dispatchLocation.findUniqueOrThrow({
    where: { id: settings.activeLocationId },
  });
  const tariff = await db().tariff.findUniqueOrThrow({
    where: { id: settings.activeTariffId },
  });
  // Only the shop's own products: the slices are first-party, and another seller's variant
  // would be refused by planSlices and abort the seed.
  const variants = await db().variant.findMany({
    where: { isActive: true, product: { dataOrigin: { not: "VERIFIED" }, sellerId: location.sellerId } },
    include: { product: true },
    take: 8,
  });
  if (!variants.length) throw new Error("Seed the demo catalogue first.");
  const count = await transaction(async (tx) => {
    let created = 0;
    for (let i = 0; i < 8; i++) {
      // Order reference alphabet only (no 0/O, 1/I/L, U): vendor_orders checks the format.
      const reference = `BB-DEMX-PRV${"23456789"[i]}`;
      if (await tx.order.findUnique({ where: { reference } })) continue;
      const variant = variants[i % variants.length]!;
      const expiresAt = new Date(Date.now() + 86400000);
      const guest = await tx.guestSession.create({
        data: { tokenHash: `demo-${randomUUID()}`, expiresAt },
      });
      const cart = await tx.cart.create({
        data: { guestSessionId: guest.id, state: "CONVERTED", expiresAt },
      });
      const checkout = await tx.checkout.create({
        data: {
          guestSessionId: guest.id,
          cartId: cart.id,
          state: "CONVERTED",
          expiresAt,
        },
      });
      const quote = await tx.deliveryQuote.create({
        data: {
          checkoutId: checkout.id,
          checkoutRevision: 1,
          basketFingerprint: `demo-${randomUUID()}`,
          originLocationId: location.id,
          originVersion: location.version,
          originLat: location.lat,
          originLng: location.lng,
          destinationLat: -1.95,
          destinationLng: 30.08,
          amountRwf: 1500n,
          tariffId: tariff.id,
          tariffVersion: tariff.version,
          routeProvider: "demo",
          state: "USED",
          validUntil: expiresAt,
        },
      });
      const quantity = (i % 3) + 1;
      const productsRwf = variant.priceRwf * BigInt(quantity);
      const order = await tx.order.create({
        data: {
          reference,
          sellerId: location.sellerId,
          checkoutId: checkout.id,
          guestSessionId: guest.id,
          state: i > 5 ? "CANCELLED" : "AWAITING_PAYMENT",
          paymentState: "UNPAID",
          snapshotRevision: 1,
          recipientName: "Demo recipient",
          recipientPhone: "+250788555111",
          destinationLat: -1.95,
          destinationLng: 30.08,
          originLocationId: location.id,
          originVersion: location.version,
          originLabel: location.label,
          originLat: location.lat,
          originLng: location.lng,
          deliveryQuoteId: quote.id,
          tariffVersion: tariff.version,
          productsRwf,
          deliveryRwf: 1500n,
          totalRwf: productsRwf + 1500n,
          dataOrigin: "SYNTHETIC_DEMO",
          createdAt: new Date(Date.now() - i * 86400000),
          ...(i > 5
            ? {
                cancelledAt: new Date(),
                cancellationReason: "Synthetic preview",
              }
            : {}),
          lines: {
            create: {
              snapshotRevision: 1,
              variantId: variant.id,
              sku: variant.sku,
              title: variant.product.title,
              attributes: variant.attributes!,
              unitPriceRwf: variant.priceRwf,
              quantity,
              lineTotalRwf: productsRwf,
            },
          },
        },
      });
      await writeRevisionSlices(tx, {
        orderId: order.id,
        orderReference: reference,
        snapshotRevision: 1,
        orderSellerId: location.sellerId,
      });
      // The cancelled demo orders' slices follow them to CANCELLED_BEFORE_PICKUP.
      await syncFirstPartySlices(tx, order.id);
      created++;
    }
    return created;
  });
  console.log(`Created ${count} synthetic preview orders.`);
}
main()
  .catch((error) => {
    console.error(
      error instanceof Error ? error.message : "Fixture creation failed",
    );
    process.exitCode = 1;
  })
  .finally(() => db().$disconnect());
