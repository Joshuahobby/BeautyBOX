import Link from "next/link";
import { notFound } from "next/navigation";
import { campaignState, type MarketItem } from "@/lib/marketplace";
import { loadMarket, requestNow } from "@/modules/catalog/storefront";
import { serverEnv } from "@/server/env";
import type { Cart, CartLine } from "@/lib/types";
import { CheckoutSummary } from "../../checkout/parts";
import { ProductTile } from "../../home/ProductTile";
import home from "../../home/home.module.css";
import styles from "./review.module.css";

const modes = [
  ["demo", "Demo data"],
  ["worst", "Worst case"],
  ["empty", "Empty"],
  ["one", "One item"],
  ["many", "Many items"],
] as const;

const longTitle =
  "SchwarzkopfProfessionalBonacureColorFreeze Vibrant Colour Protection Refill for Colour-Treated Hair";
const longOption =
  "Extra-long protective braid refill in espresso with warm copper highlights";

function worstItems(items: MarketItem[]) {
  return items.slice(0, 4).map((item, index) => ({
    ...item,
    name: [
      longTitle,
      "Ngol\u00e9 Styling Cream",
      "J",
      "\u0645\u062c\u0645\u0648\u0639\u0629 \u0627\u0644\u0639\u0646\u0627\u064a\u0629 \u0628\u0627\u0644\u0634\u0639\u0631",
    ][index]!,
    img: index === 1 ? null : item.img,
    price: index === 0 ? 125000 : item.price,
    variants:
      index === 1
        ? Array.from({ length: 16 }, (_, i) => ({
            ...item.variants[0]!,
            id: "review-shade-" + i,
            shade: i === 0 ? longOption : "Shade " + (i + 1),
            available: i % 3 !== 2,
          }))
        : item.variants,
    shaded: index === 1 || item.shaded,
  }));
}

function reviewCart(items: MarketItem[], mode: string): Cart {
  const visible =
    mode === "empty" ? [] : items.slice(0, mode === "one" ? 1 : 60);
  const lines: CartLine[] = visible.map((item, index): CartLine => {
    const quantity = mode === "worst" && index === 0 ? 99 : 1;
    return {
      variantId: item.id,
      productSlug: item.slug,
      title: item.name,
      sku: item.slug,
      attributes:
        mode === "worst" && index === 0
          ? { colour: longOption, length: "76 cm" }
          : {},
      quantity,
      unitPriceRwf: item.price,
      regularUnitPriceRwf: null,
      offerPercentOff: null,
      previousUnitPriceRwf: null,
      bundleSavingRwf: 0,
      bundleNames: [],
      lineTotalRwf: item.price * quantity,
      availableQuantity: quantity,
      issues: [],
    };
  });
  return {
    id: "review",
    version: 1,
    lines,
    subtotalRwf: lines.reduce((sum, line) => sum + line.lineTotalRwf, 0),
    currency: "RWF",
    expiresAt: "",
    canCheckout: false,
    paymentPending: false,
    checkoutId: null,
    savedForLater: null,
  };
}

export default async function ShoppingFlowReview({
  searchParams,
}: {
  searchParams: Promise<{ data?: string }>;
}) {
  if (serverEnv().APP_ENV !== "local" || process.env.NODE_ENV !== "development")
    notFound();
  const { data } = await searchParams;
  const mode = modes.find(([value]) => value === data)?.[0] ?? "demo";
  const catalogue = await loadMarket();
  const items = mode === "worst" ? worstItems(catalogue) : catalogue;
  const cards = items.slice(
    0,
    mode === "empty" ? 0 : mode === "one" ? 1 : mode === "many" ? 60 : 4,
  );
  const cart = reviewCart(mode === "demo" ? cards : items, mode);
  const state = campaignState(requestNow());

  return (
    <div className="container page stack-5">
      <h1 className="page-title">Shopping flow review</h1>
      <p>Synthetic catalogue and order summary fixtures for layout review.</p>
      <nav aria-label="Demo data / Worst case" className={styles.modes}>
        {modes.map(([value, label]) => (
          <Link
            key={value}
            href={"?data=" + value}
            aria-current={mode === value ? "page" : undefined}
          >
            {label}
          </Link>
        ))}
      </nav>
      <section aria-label="Homepage product cards" className={home.root}>
        {cards.length ? (
          <ul className={home.cardGrid}>
            {cards.map((item) => (
              <li key={item.id}>
                <ProductTile item={item} state={state} preview />
              </li>
            ))}
          </ul>
        ) : (
          <p>No products in this fixture.</p>
        )}
      </section>
      <section aria-label="Checkout summary" className={styles.summary}>
        {cart.lines.length ? (
          <CheckoutSummary cart={cart} deliveryRwf={2500} />
        ) : (
          <p>The basket is empty.</p>
        )}
      </section>
    </div>
  );
}
