import Link from "next/link";
import { SaveProduct } from "@/components/pwa/SaveProduct";
import { ButtonLink } from "@/components/ui/Button";
import { Money } from "@/components/ui/Money";
import { OfferTag, WasPrice } from "./WasPrice";
import { messages } from "@/messages";
import type { PublicProduct } from "@/modules/catalog/catalog";
import { ProductMedia } from "./ProductMedia";
import { productImage } from "@/lib/product-imagery";
import { QuickAdd } from "./QuickAdd";
import { SoldBy } from "@/components/shop/ShopBits";
import { soldBy } from "@/components/shop/marketplace";
import styles from "./Commerce.module.css";

/**
 * Card contract (Screen-and-Component-Spec): simple items may quick-add; variable items
 * always say "Choose shade/options"; unavailable items cannot be added. No ratings,
 * urgency or discount badges. A marketplace shop's product also says "Sold by <shop>" (M3b-2);
 * BeautyBOX's own products, the only ones while the marketplace is off, look as before.
 */
export function ProductCard({
  product,
  imageSizes,
}: {
  product: PublicProduct;
  imageSizes?: string;
}) {
  const prices = product.variants.map((v) => v.priceRwf);
  const min = Math.min(...prices);
  // On offer (DR-073): the lowest regular price, shown struck through.
  const regularMin = Math.min(...product.variants.map((v) => v.regularPriceRwf ?? v.priceRwf));
  const onOffer = Boolean(product.offer) && regularMin > min;
  const available = product.variants.some((v) => v.isAvailable);
  const variable = product.variants.length > 1;
  const href = `/products/${product.slug}`;
  const image = productImage(product);
  const seller = soldBy(product.seller);
  const choose =
    product.optionLabel?.toLowerCase() === "shade"
      ? messages.product.chooseShade
      : messages.product.chooseOptions;
  return (
    <article className={styles.card}>
      <SaveProduct product={product} />
      <Link href={href} className={styles.cardLink}>
        <ProductMedia
          url={image?.url ?? null}
          alt={image?.alt}
          title={product.title}
          sizes={imageSizes}
        />
        <div className={styles.cardMeta}>
          <p className={styles.cardBrand}>{product.brand}</p>
          <h3 className={styles.cardTitle}>{product.title}</h3>
          <p
            className={styles.price + (onOffer ? " " + styles.offerPrice : "")}
          >
            {onOffer && product.offer ? (
              <OfferTag percent={product.offer.percentOff} />
            ) : null}
            {variable && Math.max(...prices) !== min ? (
              <span className="label-text">From </span>
            ) : null}
            <Money amount={min} />
            {onOffer ? <WasPrice amount={regularMin} /> : null}
          </p>
          {!available ? (
            <span className={`${styles.badge} ${styles.badgeNeutral}`}>
              {messages.product.outOfStock}
            </span>
          ) : null}
        </div>
      </Link>
      {seller ? <SoldBy seller={seller} /> : null}
      {image?.illustrative ? (
        <span className={styles.imageNote}>Illustrative image</span>
      ) : null}
      {!available ? null : variable ? (
        <ButtonLink href={href} variant="secondary" full>
          {choose}
        </ButtonLink>
      ) : (
        <QuickAdd
          variantId={product.variants[0]!.id}
          title={product.title}
          imageUrl={image?.url ?? null}
        />
      )}
    </article>
  );
}

export function ProductGrid({
  products,
  label,
  imageSizes,
}: {
  products: PublicProduct[];
  label: string;
  imageSizes?: string;
}) {
  return (
    <ul className={styles.grid} aria-label={label}>
      {products.map((p) => (
        <li key={p.id}>
          <ProductCard product={p} imageSizes={imageSizes} />
        </li>
      ))}
    </ul>
  );
}
