import type { Metadata } from "next";
import { Store } from "lucide-react";
import { ButtonLink } from "@/components/ui/Button";
import { ShopDirectory } from "@/components/shop/ShopBits";
import styles from "@/components/shop/Shop.module.css";
import { currentSettings } from "@/modules/settings/settings";
import { listPublicShops } from "@/modules/shops/shops";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const { marketplaceEnabled } = await currentSettings();
  return {
    title: "Shops",
    description: "Kigali beauty shops on BeautyBOX: one cart, one delivery, paid with MTN MoMo or Airtel Money.",
    // Nothing to find here until the marketplace opens.
    ...(marketplaceEnabled ? {} : { robots: { index: false, follow: true } }),
  };
}

// The shop directory (DR-189). With the marketplace off no shop is read at all: the page says the
// shops are coming and sends the shopper back to the catalogue.
export default async function ShopsPage() {
  const { marketplaceEnabled } = await currentSettings();
  if (!marketplaceEnabled) {
    return (
      <div className="container page">
        <section className={styles.calm} aria-labelledby="shops-soon-title">
          <Store size={36} aria-hidden="true" />
          <h1 id="shops-soon-title" className={styles.calmTitle}>
            Marketplace shops coming soon
          </h1>
          <p className={styles.calmText}>
            We are getting Kigali&rsquo;s independent beauty shops ready to sell here. Until then, everything on BeautyBOX comes from our own
            Kigali shop, ready to pack.
          </p>
          <div className={styles.calmActions}>
            <ButtonLink href="/shop">Shop all products</ButtonLink>
          </div>
        </section>
      </div>
    );
  }

  const shops = await listPublicShops();
  return (
    <div className="container page">
      <header className={styles.intro}>
        <h1 className={styles.introTitle}>Shops on BeautyBOX</h1>
        <p className={styles.introText}>
          Kigali beauty shops in one place. Fill one cart from several shops and pay one delivery fee; a BeautyBOX rider brings it all to
          your pin.
        </p>
      </header>
      {shops.length > 0 ? (
        <ShopDirectory shops={shops} />
      ) : (
        <section className={styles.calm} aria-labelledby="shops-none-title">
          <Store size={36} aria-hidden="true" />
          <h2 id="shops-none-title" className={styles.calmTitle}>
            No shops are open here yet
          </h2>
          <p className={styles.calmText}>Please check back soon. The full catalogue is still open.</p>
          <div className={styles.calmActions}>
            <ButtonLink href="/shop">Shop all products</ButtonLink>
          </div>
        </section>
      )}
    </div>
  );
}
