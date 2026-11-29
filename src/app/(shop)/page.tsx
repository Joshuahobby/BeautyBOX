import Link from "next/link";
import { ArrowRight, ArrowUpRight, ChevronDown, MapPin } from "lucide-react";
import { FeatureCarousel } from "@/components/commerce/FeatureCarousel";
import { ProductCard } from "@/components/commerce/ProductCard";
import { QuickAdd } from "@/components/commerce/QuickAdd";
import { ButtonLink } from "@/components/ui/Button";
import { Money } from "@/components/ui/Money";
import { Notice } from "@/components/ui/Notice";
import { productImage } from "@/lib/product-imagery";
import { responsiveImage } from "@/lib/responsive-image";
import { format, messages } from "@/messages";
import type { PublicProduct } from "@/modules/catalog/catalog";
import { buildMenu, loadStorefront } from "@/modules/catalog/storefront";
import { currentSettings } from "@/modules/settings/settings";
import { HomeShelf, type ShelfTab } from "./HomeShelf";
import styles from "./page.module.css";

// Editorial category art (demo assets) for the round category tiles.
const categoryImages: Record<string, string> = {
  skincare: "green-ritual",
  makeup: "lip-hue",
  "bath-body": "cleanser",
  fragrance: "hibiscus-ritual",
  haircare: "everyday-beauty",
  "tools-accessories": "makeup-bag",
};

// The editorial "featured" order already used on the homepage. Products not listed
// follow, newest first. A merchandising setting can replace this list later (Part B).
const FEATURED = [
  "pure-zen-cleanser",
  "lip-hue",
  "makeup-bag",
  "radishield-sun-cream",
];

const fromPrice = (p: PublicProduct) =>
  Math.min(...p.variants.map((v) => v.priceRwf));
const cheap = (p: PublicProduct) =>
  p.variants.some((v) => v.isAvailable && v.priceRwf <= 10000);

export default async function HomePage() {
  const [{ categories, products }, settings] = await Promise.all([
    loadStorefront(),
    currentSettings().catch(() => null),
  ]);
  const menu = buildMenu(categories, products);
  const withImage = (p: PublicProduct) => Boolean(productImage(p));

  const tabs: ShelfTab[] = menu.departments.map((d) => ({
    id: d.slug,
    label: d.title,
    slugs: [
      d.slug,
      ...categories.filter((c) => c.parentId === d.id).map((c) => c.slug),
    ],
  }));
  const featured =
    FEATURED.map((slug) => products.find((p) => p.slug === slug)).find(
      (p): p is PublicProduct => Boolean(p && withImage(p)),
    ) ??
    products.find(withImage) ??
    null;
  const under = products
    .filter(cheap)
    .sort(
      (a, b) =>
        Number(withImage(b)) - Number(withImage(a)) ||
        fromPrice(a) - fromPrice(b),
    );
  const underFrom = under.length ? Math.min(...under.map(fromPrice)) : null;
  const underArt = under.find(withImage);
  const brands = [...new Set(products.map((p) => p.brand).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 6);
  const featuredImage = featured ? productImage(featured) : null;
  const underImage = underArt ? productImage(underArt) : null;

  return (
    <>
      <section
        className={"container " + styles.heroRow}
        aria-label="Featured"
      >
        <FeatureCarousel />
        <div className={styles.side}>
          {featured ? (
            <div className={styles.tile + " " + styles.tileFeature}>
              {featuredImage ? (
                <img
                  src={featuredImage.url}
                  alt=""
                  width={400}
                  height={400}
                  {...responsiveImage(featuredImage.url, "200px")}
                />
              ) : null}
              <div className={styles.tileText}>
                <p className={styles.tileKicker}>
                  {messages.store.sideFeatured}
                </p>
                <Link
                  href={"/products/" + featured.slug}
                  className={styles.tileTitle}
                >
                  {featured.title}
                </Link>
                <p className={styles.tilePrice}>
                  <Money amount={fromPrice(featured)} />
                </p>
                {featured.variants.length > 1 ? (
                  <ButtonLink href={"/products/" + featured.slug}>
                    {featured.optionLabel?.toLowerCase() === "shade"
                      ? messages.product.chooseShade
                      : messages.product.chooseOptions}
                  </ButtonLink>
                ) : (
                  <QuickAdd
                    variantId={featured.variants[0]!.id}
                    title={featured.title}
                  />
                )}
              </div>
            </div>
          ) : null}
          {underFrom !== null ? (
            <div className={styles.tile + " " + styles.tileUnder}>
              {underImage ? (
                <img
                  src={underImage.url}
                  alt=""
                  width={400}
                  height={400}
                  {...responsiveImage(underImage.url, "200px")}
                />
              ) : null}
              <div className={styles.tileText}>
                <p className={styles.tileKicker}>
                  {messages.store.sideUnderHeading}
                </p>
                <p className={styles.tileTitle}>{messages.store.under10k}</p>
                <p className={styles.tileBody}>
                  {format(messages.store.sideUnderBody, {
                    price: "RWF " + underFrom.toLocaleString("en-US"),
                  })}
                </p>
                <Link href="#under-heading" className={styles.tileLink}>
                  {messages.store.sideUnderCta}
                  <ArrowRight size={16} aria-hidden="true" />
                </Link>
              </div>
            </div>
          ) : null}
        </div>
      </section>

      {menu.departments.length ? (
        <section
          className={"container " + styles.section}
          aria-labelledby="categories-heading"
        >
          <div className={styles.sectionHead}>
            <h2 id="categories-heading" className={styles.heading}>
              {messages.store.categoriesHeading}
            </h2>
            <Link href="/shop" className={styles.headLink}>
              {messages.store.allCategories}
              <ArrowUpRight size={16} aria-hidden="true" />
            </Link>
          </div>
          <ul className={styles.categories}>
            {menu.departments.map((d) => {
              const art = categoryImages[d.slug] ?? "green-ritual";
              return (
                <li key={d.id}>
                  <Link href={d.href}>
                    <span className={styles.categoryImage}>
                      <img
                        src={"/images/editorial/" + art + ".webp"}
                        alt=""
                        width={300}
                        height={300}
                        {...responsiveImage(
                          `/images/editorial/${art}.webp`,
                          "(max-width: 640px) 25vw, 160px",
                        )}
                        loading="lazy"
                      />
                    </span>
                    <span className={styles.categoryName}>{d.title}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      <section
        className={"container " + styles.section}
        aria-labelledby="shelf-heading"
      >
        <h2 id="shelf-heading" className={styles.heading}>
          {messages.store.shelfHeading}
        </h2>
        {products.length ? (
          <HomeShelf products={products} featured={FEATURED} tabs={tabs} />
        ) : (
          <Notice title="Your next favourites are on their way." />
        )}
      </section>

      <section
        className={"container " + styles.section}
        aria-labelledby="fee-heading"
      >
        <div className={styles.feeBand}>
          <div>
            <h2 id="fee-heading">{messages.store.feeHeading}</h2>
            <p>{messages.store.feeBody}</p>
            {settings?.deliveryPromise?.trim() ? (
              <p className={styles.feePromise}>
                <MapPin size={16} aria-hidden="true" />
                {settings.deliveryPromise.trim()}
              </p>
            ) : null}
          </div>
          <Link href="/help/delivery-returns" className={styles.feeCta}>
            {messages.store.feeCta}
            <ArrowRight size={18} aria-hidden="true" />
          </Link>
        </div>
      </section>

      {under.length ? (
        <section
          className={"container " + styles.section}
          aria-labelledby="under-heading"
        >
          <div className={styles.sectionHead}>
            <h2 id="under-heading" className={styles.heading}>
              {messages.store.underHeading}
            </h2>
            <Link
              href="/shop?maxPriceRwf=10000&sort=PRICE_ASC"
              className={styles.headLink}
            >
              {format(messages.store.seeAll, { count: under.length })}
              <ArrowUpRight size={16} aria-hidden="true" />
            </Link>
          </div>
          <ul className={styles.rowGrid} aria-label={messages.store.underHeading}>
            {under.slice(0, 6).map((p) => (
              <li key={p.id}>
                <ProductCard
                  product={p}
                  imageSizes="(max-width: 640px) calc((100vw - 42px) / 2), (max-width: 1139px) calc((100vw - 112px) / 4), 190px"
                />
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {brands.length ? (
        <section
          className={"container " + styles.section}
          aria-labelledby="brands-heading"
        >
          <h2 id="brands-heading" className={styles.heading}>
            {messages.store.brandsHeading}
          </h2>
          <ul className={styles.brands}>
            {brands.map((brand) => (
              <li key={brand}>
                <Link href={"/shop?brand=" + encodeURIComponent(brand)}>
                  {brand}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section
        className={"container " + styles.section}
        aria-labelledby="how-heading"
      >
        <div className={styles.how}>
          <h2 id="how-heading" className={styles.heading}>
            {messages.store.howHeading}
          </h2>
          <ol className={styles.steps}>
            {messages.store.steps.map((step, i) => (
              <li key={step.title}>
                <span className={styles.stepNumber} aria-hidden="true">
                  {i + 1}
                </span>
                <h3>{step.title}</h3>
                <p>{step.body}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section
        className={"container " + styles.section + " " + styles.faq}
        aria-labelledby="faq-heading"
      >
        <div className={styles.faqIntro}>
          <h2 id="faq-heading" className={styles.heading}>
            {messages.home.faqHeading}
          </h2>
          <p>{messages.home.faqIntro}</p>
          <Link href="/help" className={styles.headLink}>
            {messages.home.faqHelp}
            <ArrowRight size={16} aria-hidden="true" />
          </Link>
        </div>
        <div className={styles.faqItems}>
          {messages.home.faq.map((item) => (
            <details key={item.question}>
              <summary>
                {item.question}
                <ChevronDown size={18} aria-hidden="true" />
              </summary>
              <div className={styles.faqAnswer}>
                <p>{item.answer}</p>
                {"link" in item ? (
                  <Link href={item.link}>{item.linkLabel}</Link>
                ) : null}
              </div>
            </details>
          ))}
        </div>
      </section>
    </>
  );
}
