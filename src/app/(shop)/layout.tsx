import { CartProvider } from "@/components/cart/CartProvider";
import { DemoBanner, SiteFooter } from "@/components/layout/SiteFooter";
import { SiteHeader } from "@/components/layout/SiteHeader";
import { messages } from "@/messages";
import {
  buildMenu,
  loadStorefront,
  type StorefrontMenu,
} from "@/modules/catalog/storefront";
import { serverEnv } from "@/server/env";

export const dynamic = "force-dynamic";

// Storefront chrome: demo notice (never in production), top bar and shop header with the
// stocked departments, guest cart context and the footer.
export default async function ShopLayout({ children }: { children: React.ReactNode }) {
  const env = serverEnv();
  const showDemo = env.APP_ENV !== "production" || env.DEMO_CATALOG_VISIBLE;
  const menu: StorefrontMenu = await loadStorefront()
    .then(({ categories, products }) => buildMenu(categories, products))
    .catch(() => ({ departments: [] }));
  return (
    <CartProvider>
      <span id="top" />
      <a href="#main" className="skip-link">
        {messages.nav.skipToContent}
      </a>
      {showDemo ? <DemoBanner /> : null}
      <SiteHeader menu={menu} />
      <main id="main" tabIndex={-1}>
        {children}
      </main>
      <SiteFooter menu={menu} />
    </CartProvider>
  );
}
