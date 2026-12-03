import type { Metadata } from "next";
import { OrderAccess } from "./OrderAccess";

// U13 entry from a private link or order-reference lookup (CC-30, DR-090).
// Referrer-Policy no-referrer, no-store and noindex are set for this path in next.config.ts;
// the page loads no third-party scripts.
export const metadata: Metadata = {
  title: "Track your order",
  robots: { index: false, follow: false },
};

type SearchParams = Promise<{ order?: string | string[] }>;

export default async function OrderAccessPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const sp = await searchParams;
  const rawOrder = Array.isArray(sp.order) ? sp.order[0] : sp.order;
  return (
    <div className="container page u-max-608">
      <OrderAccess initialOrder={rawOrder ?? ""} />
    </div>
  );
}
