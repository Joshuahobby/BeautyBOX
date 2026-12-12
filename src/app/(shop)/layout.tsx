import { CartProvider } from "@/components/cart/CartProvider";
import { DeliveryPickerProvider } from "@/components/delivery/DeliveryPicker";
import { DemoBanner, SiteFooter } from "@/components/layout/SiteFooter";
import { SiteHeader } from "@/components/layout/SiteHeader";
import { NezaLauncher } from "@/components/neza/NezaLauncher";
import theme from "@/components/market/theme.module.css";
import { activeDepartments } from "@/content/marketplace";
import { campaignState } from "@/lib/marketplace";
import { buildNav, type MarketNav } from "@/lib/market-nav";
import { messages } from "@/messages";
import { loadMarket, requestNow } from "@/modules/catalog/storefront";
import { serverEnv } from "@/server/env";

export const dynamic = "force-dynamic";

// Storefront chrome of the marketplace design (DR-070): demo notice (never in production),
// campaign top bar, shop header with its category row, guest cart context and the footer.
// The campaign theme (Kigali calendar) colours the top bar and offer badges on every page.
// One delivery location picker (DR-093) serves the header and the pages below it.
// Neza, when switched on, floats at the bottom right of every shop page.
export default async function ShopLayout({ children }: { children: React.ReactNode }) {
  const env = serverEnv();
  const showDemo = env.APP_ENV !== "production" || env.DEMO_CATALOG_VISIBLE;
  const state = campaignState(requestNow());
  const items = await loadMarket().catch(() => []);
  const nav: MarketNav = buildNav(items, state);
  const footerDepts = activeDepartments(items);
  const hasLocal = items.some((i) => i.local);
  // Same rule as checkout: place search needs road routing or a Places key.
  const placeSearch =
    env.ROUTING_PROVIDER !== "bands" || Boolean(env.GOOGLE_PLACES_API_KEY);
  return (
    <div className={theme.theme + (state.theme ? " " + theme[state.theme] : "")}>
      <CartProvider>
        <DeliveryPickerProvider placeSearch={placeSearch}>
          <span id="top" />
          <a href="#main" className="skip-link">
            {messages.nav.skipToContent}
          </a>
          {showDemo ? <DemoBanner /> : null}
          <SiteHeader nav={nav} topLong={state.topLong} topShort={state.topShort} />
          <main id="main" tabIndex={-1}>
            {children}
          </main>
          <SiteFooter departments={footerDepts} hasLocal={hasLocal} />
          <NezaLauncher />
        </DeliveryPickerProvider>
      </CartProvider>
    </div>
  );
}
