import "server-only";
import { audit } from "@/modules/audit/audit";
import { publicProductsByIds, type PublicProduct } from "@/modules/catalog/catalog";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { db, transaction } from "@/server/db";
import { lockActiveCustomer, type CustomerContext } from "./identity";

// Favourite products (Phase 2 M4a, DR-201): at most 200. The saved row stays while a product or its shop
// is hidden, so it comes back by itself, but only what the shop shows now is ever listed.

export const MAX_FAVORITES = 200;

/** Every saved product id, the newest first, for marking hearts. It may hold products hidden just now. */
export async function favoriteIds(customer: CustomerContext): Promise<string[]> {
  const rows = await db().customerFavorite.findMany({
    where: { customerId: customer.customerId }, orderBy: [{ createdAt: "desc" }, { productId: "asc" }], select: { productId: true },
  });
  return rows.map((row) => row.productId);
}

/** The favourites that can be seen in the shop now, as shop cards, the newest first. */
export async function listFavorites(customer: CustomerContext): Promise<PublicProduct[]> {
  return publicProductsByIds(await favoriteIds(customer));
}

/**
 * Puts a product on the customer's own list or takes it off. Repeating it changes nothing. Only a product
 * the shop shows now can be added (404 otherwise); a hidden one can still be taken off.
 */
export async function setFavorite(customer: CustomerContext, productId: string, on: boolean, requestId: string | null = null): Promise<void> {
  const { customerId } = customer;
  if (on && (await publicProductsByIds([productId])).length === 0) throw notFound();
  await transaction(async (tx) => {
    await lockActiveCustomer(tx, customerId);
    if (on) {
      if (await tx.customerFavorite.findUnique({ where: { customerId_productId: { customerId, productId } }, select: { productId: true } })) return;
      if ((await tx.customerFavorite.count({ where: { customerId } })) >= MAX_FAVORITES) {
        throw new DomainError("ACTION_NOT_ALLOWED", `You can save up to ${MAX_FAVORITES} favourites. Remove one to add another.`);
      }
      await tx.customerFavorite.create({ data: { customerId, productId, createdAt: now() } });
    } else if ((await tx.customerFavorite.deleteMany({ where: { customerId, productId } })).count === 0) {
      return;
    }
    // Never which product: audit rows cannot be deleted with the account.
    await audit(tx, {
      actor: { type: "CUSTOMER", id: customerId }, entityType: "customer_profile", entityId: customerId,
      action: on ? "CUSTOMER_FAVORITE_ADDED" : "CUSTOMER_FAVORITE_REMOVED", requestId,
    });
  });
}
