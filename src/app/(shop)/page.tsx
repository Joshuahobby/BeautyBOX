import { Suspense } from "react";
import { Notice } from "@/components/ui/Notice";
import { loadMarket, loadMarketBundles, requestNow } from "@/modules/catalog/storefront";
import { Marketplace } from "./home/Marketplace";

// The marketplace homepage (DR-070). The design's products are loaded on the server; the
// page itself is interactive (shelf filters, gift builder, cart) and renders on the client
// from that data.
export default async function HomePage() {
  const nowMs = requestNow();
  const [items, bundles] = await Promise.all([loadMarket(), loadMarketBundles()]);
  if (!items.length) {
    return (
      <div className="container page">
        <Notice title="Your next favourites are on their way." />
      </div>
    );
  }
  return (
    <Suspense>
      <Marketplace items={items} bundles={bundles} nowMs={nowMs} />
    </Suspense>
  );
}
