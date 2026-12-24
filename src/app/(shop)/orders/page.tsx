import type { Metadata } from "next";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { ACCOUNT_COOKIE, resolveCustomer } from "@/modules/customers/identity";
import { listCustomerOrders, ordersOnThisBrowser } from "@/modules/customers/orders";
import { orderSessionTokensFrom } from "@/modules/orders/access";
import { GUEST_COOKIE, resolveGuestSession } from "@/modules/session/guest-session";
import { currentSettings } from "@/modules/settings/settings";
import { OrderHistory } from "./OrderHistory";

export const metadata: Metadata = {
  title: "Your orders",
  robots: { index: false, follow: false },
};
export const dynamic = "force-dynamic";

// Order history (Phase 2 M4a, DR-200). A guest sees the orders this browser placed; a signed-in shopper
// sees the orders saved to the account first. While accounts are off, the address is the order lookup.
export default async function OrdersPage() {
  if (!(await currentSettings()).shopperAccountsEnabled) redirect("/order-access");
  const jar = await cookies();
  const customer = await resolveCustomer(jar.get(ACCOUNT_COOKIE)?.value);
  const viewer = {
    guestSession: await resolveGuestSession(jar.get(GUEST_COOKIE)?.value),
    orderSessionTokens: orderSessionTokensFrom(jar.getAll()),
    customer,
  };
  const saved = customer ? await listCustomerOrders(customer, viewer, null) : null;
  return (
    <div className="container page u-max-820">
      <OrderHistory
        signedIn={customer !== null}
        saved={saved?.items ?? []}
        cursor={saved?.nextCursor ?? null}
        onThisBrowser={saved?.onThisBrowser ?? (await ordersOnThisBrowser(viewer))}
      />
    </div>
  );
}
