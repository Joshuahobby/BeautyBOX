import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { cache } from "react";
import { ArrowLeft, Clock, MapPin, MessageCircle, Package, Star, Store } from "lucide-react";
import { ProductGrid } from "@/components/commerce/ProductCard";
import { Reviews } from "@/components/market/Reviews";
import { ButtonLink } from "@/components/ui/Button";
import { ShopAvatar, ShopRating, ShopStatusPill } from "@/components/shop/ShopBits";
import { countLabel, shareShopHref, shopHref, shopStatus } from "@/components/shop/marketplace";
import styles from "@/components/shop/Shop.module.css";
import { describeHours } from "@/lib/weekly-hours";
import { messages } from "@/messages";
import { listProducts } from "@/modules/catalog/catalog";
import { listShopReviews } from "@/modules/reviews/public";
import { currentSettings } from "@/modules/settings/settings";
import { isDomainError } from "@/modules/shared/errors";
import { getPublicShopSummary, type PublicShopSummaryResult } from "@/modules/shops/shops";
import { serverEnv } from "@/server/env";

export const dynamic = "force-dynamic";

type Params = Promise<{ slug: string }>;
type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const PAGE_SIZE = 24;

/**
 * The shop behind this address, or null when shoppers may not see one there. A hidden shop, a
 * suspended one and an address nobody has all answer the same way (DR-189).
 */
const loadShop = cache(async (slug: string): Promise<(PublicShopSummaryResult & { reviewsEnabled: boolean }) | null> => {
  const { marketplaceEnabled, reviewsEnabled } = await currentSettings();
  if (!marketplaceEnabled) return null;
  try {
    return { ...(await getPublicShopSummary(slug)), reviewsEnabled };
  } catch (error) {
    if (isDomainError(error) && error.code === "NOT_FOUND") return null;
    throw error;
  }
});

const shopUrl = (slug: string) => `${serverEnv().APP_ORIGIN.replace(/\/+$/, "")}${shopHref(slug)}`;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const result = await loadShop((await params).slug);
  if (!result) return { title: messages.errors.notFoundTitle, robots: { index: false, follow: false } };
  if (result.kind === "PAUSED") return { title: result.shopName, robots: { index: false, follow: true } };
  const { shop } = result;
  const description =
    shop.bio?.replace(/\s+/g, " ").trim().slice(0, 200) ||
    `Shop ${shop.name} on BeautyBOX, delivered in Kigali. Pay with MTN MoMo or Airtel Money.`;
  const url = shopUrl(shop.slug);
  return {
    title: shop.name,
    description,
    alternates: { canonical: url },
    openGraph: {
      type: "website",
      siteName: "BeautyBOX",
      title: `${shop.name} on BeautyBOX`,
      description,
      url,
      // A shop's logo is its share picture once it has a reviewed public copy.
      ...(shop.logoUrl ? { images: [{ url: shop.logoUrl, alt: `${shop.name} logo` }] } : {}),
    },
  };
}

/** The shop's products one page at a time. A cursor that is not ours starts again from the first page. */
async function productsPage(slug: string, cursor: string | null) {
  try {
    return await listProducts({ shop: slug, cursor, limit: PAGE_SIZE });
  } catch (error) {
    if (cursor && isDomainError(error) && error.code === "VALIDATION_ERROR") return listProducts({ shop: slug, limit: PAGE_SIZE });
    throw error;
  }
}

// A shop's own page (DR-189): who it is, when it is open and what it sells.
export default async function ShopPage({ params, searchParams }: { params: Params; searchParams: SearchParams }) {
  const result = await loadShop((await params).slug);
  if (!result) notFound();

  if (result.kind === "PAUSED") {
    // The owner paused the shop. Its name is all a shopper is told: no description, no contact, no products.
    return (
      <div className="container page">
        <section className={styles.calm} aria-labelledby="shop-paused-title">
          <Store size={36} aria-hidden="true" />
          <h1 id="shop-paused-title" className={styles.calmTitle}>
            {result.shopName} is taking a short break
          </h1>
          <p className={styles.calmText}>
            This shop is not taking orders right now. Please check back soon. In the meantime, other shops and the full catalogue are open.
          </p>
          <div className={styles.calmActions}>
            <ButtonLink href="/shops">Browse all shops</ButtonLink>
            <ButtonLink href="/shop" variant="secondary">
              Shop all products
            </ButtonLink>
          </div>
        </section>
      </div>
    );
  }

  const { shop } = result;
  const rawCursor = (await searchParams).cursor;
  const cursor = typeof rawCursor === "string" && rawCursor.length > 0 && rawCursor.length <= 200 ? rawCursor : null;
  const page = await productsPage(shop.slug, cursor);
  // M4b (DR-204). A list that cannot be read never breaks the page.
  const reviews = result.reviewsEnabled ? { first: await listShopReviews(shop.slug).catch(() => null) } : null;
  const status = shopStatus(shop);
  const base = shopHref(shop.slug);

  return (
    <div className="container page">
      <Link href="/shops" className={styles.back}>
        <ArrowLeft size={16} aria-hidden="true" />
        <span>All shops</span>
      </Link>

      <header className={styles.hero}>
        <div className={styles.banner} aria-hidden="true">
          <span className={styles.bannerName}>{shop.name}</span>
        </div>
        <div className={styles.heroBody}>
          <div className={styles.heroTop}>
            <ShopAvatar name={shop.name} large />
            <div className={styles.heroTitleBlock}>
              <h1 className={styles.heroTitle}>{shop.name}</h1>
              <ShopStatusPill status={status} />
            </div>
            <a href={shareShopHref(shop.name, shopUrl(shop.slug))} target="_blank" rel="noopener noreferrer" className={styles.share}>
              <MessageCircle size={17} aria-hidden="true" />
              <span>Share shop</span>
              <span className="visually-hidden"> on WhatsApp (opens in a new tab)</span>
            </a>
          </div>

          <ul className={styles.heroFacts}>
            {shop.neighborhood ? (
              <li className={styles.fact}>
                <MapPin size={16} aria-hidden="true" />
                <span>{shop.neighborhood}, Kigali</span>
              </li>
            ) : null}
            <li className={styles.fact}>
              <Star size={16} aria-hidden="true" />
              <ShopRating shop={shop} />
            </li>
            <li className={styles.fact}>
              <Package size={16} aria-hidden="true" />
              <span className="tabular">{countLabel(shop.productCount, "product", "products")}</span>
            </li>
            {shop.hours ? (
              <li className={styles.fact}>
                <Clock size={16} aria-hidden="true" />
                <span className="tabular">
                  <span className="visually-hidden">Opening hours: </span>
                  {describeHours(shop.hours)} (Kigali time)
                </span>
              </li>
            ) : null}
          </ul>

          {shop.bio ? <p className={styles.bio}>{shop.bio}</p> : null}
        </div>
      </header>

      <section aria-labelledby="shop-products-title">
        <div className={styles.sectionHead}>
          <h2 id="shop-products-title" className={styles.sectionTitle}>
            Products from {shop.name}
          </h2>
          {cursor ? (
            <Link href={base} className={styles.back}>
              Back to the first products
            </Link>
          ) : null}
        </div>
        {page.items.length > 0 ? (
          <>
            <ProductGrid products={page.items} label={`Products from ${shop.name}`} />
            {page.nextCursor ? (
              <div className={styles.more}>
                <ButtonLink href={`${base}?cursor=${encodeURIComponent(page.nextCursor)}`} variant="secondary">
                  Show more products
                </ButtonLink>
              </div>
            ) : null}
          </>
        ) : (
          <div className={styles.calm}>
            <p className={styles.calmText}>This shop has nothing on the shelf right now. Please check back soon.</p>
            <div className={styles.calmActions}>
              <ButtonLink href="/shops" variant="secondary">
                Browse all shops
              </ButtonLink>
            </div>
          </div>
        )}
      </section>

      {reviews ? (
        <section id="reviews" className={styles.reviews} aria-labelledby="shop-reviews-title">
          <div className={styles.sectionHead}>
            <h2 id="shop-reviews-title" className={styles.sectionTitle}>
              Reviews of {shop.name}
            </h2>
          </div>
          <Reviews of="shop" slug={shop.slug} first={reviews.first} rating={shop} />
        </section>
      ) : null}
    </div>
  );
}
