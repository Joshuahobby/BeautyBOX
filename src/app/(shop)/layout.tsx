import type { Metadata } from "next";
import { shopperConfig, disabledConfig } from "@/modules/settings/mobile";
import { hasMobile } from "@/pwa/config";
import { Recovery } from "@/components/pwa/Recovery";
import { MobileProvider, MobileBanner } from "@/components/pwa/Mobile";
import { AccountProvider, SignedOutNote } from "@/components/account/AccountProvider";
import { CartProvider } from "@/components/cart/CartProvider";
import { BagDropOverlay } from "@/components/cart/BagDropOverlay";
import { DeliveryPickerProvider } from "@/components/delivery/DeliveryPicker";
import { DemoBanner, SiteFooter } from "@/components/layout/SiteFooter";
import { SiteHeader } from "@/components/layout/SiteHeader";
import { NezaLauncher } from "@/components/neza/NezaLauncher";
import { MarketplaceProvider } from "@/components/shop/MarketplaceContext";
import { ShopLimitWatcher } from "@/components/shop/ShopLimitDialog";
import theme from "@/components/market/theme.module.css";
import { activeDepartments } from "@/content/marketplace";
import { campaignState } from "@/lib/marketplace";
import { buildNav, type MarketNav } from "@/lib/market-nav";
import { messages } from "@/messages";
import { loadMarket, requestNow } from "@/modules/catalog/storefront";
import { currentSettings } from "@/modules/settings/settings";
import { serverEnv } from "@/server/env";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const config = await shopperConfig().catch(() => disabledConfig);
  if (!hasMobile(config)) return {};
  return {
    manifest: "/pwa/shop.webmanifest",
    appleWebApp: {
      capable: true,
      title: "BeautyBOX",
      statusBarStyle: "default",
    },
    icons: { apple: "/pwa/apple-touch-icon.png" },
  };
}

// Storefront chrome of the marketplace design (DR-070): demo notice (never in production),
// campaign top bar, shop header with its category row, guest cart context and the footer.
// The campaign theme (Kigali calendar) colours the top bar and offer badges on every page.
// One delivery location picker (DR-093) serves the header and the pages below it.
// Neza, when switched on, floats at the bottom right of every shop page.
export default async function ShopLayout({ children }: { children: React.ReactNode }) {
  const env = serverEnv();
  const showDemo = env.APP_ENV !== "production" || env.DEMO_CATALOG_VISIBLE;
  const state = campaignState(requestNow());
  const [items, mobile, settings] = await Promise.all([
    loadMarket().catch(() => []),
    shopperConfig().catch(() => disabledConfig),
    currentSettings().catch(() => null),
  ]);
  // M3b-2: the "Shops" link and the shop-limit dialog exist only while the marketplace is open.
  // Settings that cannot be read count as off.
  const marketplaceEnabled = settings?.marketplaceEnabled === true;
  // M4a (DR-199): with shopper accounts off, the pages carry no account link and ask for no session.
  const accountsEnabled = settings?.shopperAccountsEnabled === true;
  const nav: MarketNav = buildNav(items, state);
  const footerDepts = activeDepartments(items);
  const hasLocal = items.some((i) => i.local);
  // Same rule as checkout: place search needs road routing or a Places key.
  const placeSearch =
    env.ROUTING_PROVIDER !== "bands" || Boolean(env.GOOGLE_PLACES_API_KEY);
  return (
    <div
      className={theme.theme + (state.theme ? " " + theme[state.theme] : "")}
    >
      <MobileProvider config={mobile}>
       <AccountProvider enabled={accountsEnabled}>
        <CartProvider>
         <MarketplaceProvider enabled={marketplaceEnabled}>
          <DeliveryPickerProvider placeSearch={placeSearch}>
            <span id="top" />
            <a href="#main" className="skip-link">
              {messages.nav.skipToContent}
            </a>
            {showDemo ? <DemoBanner /> : null}
            <SiteHeader
              nav={nav}
              topLong={state.topLong}
              topShort={state.topShort}
              marketplaceEnabled={marketplaceEnabled}
              accountsEnabled={accountsEnabled}
            />
            <MobileBanner />
            <Recovery />
            <main id="main" tabIndex={-1}>
              {accountsEnabled ? <SignedOutNote /> : null}
              {children}
            </main>
            <SiteFooter departments={footerDepts} hasLocal={hasLocal} />
            {marketplaceEnabled ? <ShopLimitWatcher /> : null}
            {!env.BAG_DROP_DISABLED && <BagDropOverlay />}
            <NezaLauncher />
          </DeliveryPickerProvider>
         </MarketplaceProvider>
        </CartProvider>
       </AccountProvider>
      </MobileProvider>
    </div>
  );
}
