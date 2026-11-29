"use client";

import { useMemo, useState, useSyncExternalStore } from "react";
import { X } from "lucide-react";
import { ProductCard } from "@/components/commerce/ProductCard";
import { productImage } from "@/lib/product-imagery";
import { format, messages } from "@/messages";
import type { PublicProduct } from "@/modules/catalog/catalog";
import styles from "./page.module.css";

export type ShelfTab = { id: string; label: string; slugs: string[] };
type Sort = "FEATURED" | "NEWEST" | "PRICE_ASC" | "PRICE_DESC";

const PHONE = "(max-width: 640px)";
function usePhone() {
  return useSyncExternalStore(
    (onChange) => {
      const query = window.matchMedia(PHONE);
      query.addEventListener("change", onChange);
      return () => query.removeEventListener("change", onChange);
    },
    () => window.matchMedia(PHONE).matches,
    () => false,
  );
}

const minPrice = (p: PublicProduct) =>
  Math.min(...p.variants.map((v) => v.priceRwf));

/**
 * "On the shelf now": department tabs, an Under RWF 10,000 filter chip and a sort,
 * over the stocked products already loaded for the page. Shows 12 products (8 on
 * phones) and then "Show all". Everything stays on the page; nothing reloads.
 */
export function HomeShelf({
  products,
  featured,
  tabs,
}: {
  products: PublicProduct[];
  featured: string[];
  tabs: ShelfTab[];
}) {
  const [tab, setTab] = useState("all");
  const [under, setUnder] = useState(false);
  const [sort, setSort] = useState<Sort>("FEATURED");
  const [showAll, setShowAll] = useState(false);
  const page = usePhone() ? 8 : 12;

  const list = useMemo(() => {
    const active = tabs.find((t) => t.id === tab);
    let items = products.filter(
      (p) => !active || active.slugs.includes(p.categorySlug),
    );
    if (under)
      items = items.filter((p) =>
        p.variants.some((v) => v.isAvailable && v.priceRwf <= 10000),
      );
    const order = new Map(products.map((p, i) => [p.id, i]));
    // Featured: the editorial list first, then products with a photo, newest first.
    const rank = (p: PublicProduct) => {
      const i = featured.indexOf(p.slug);
      if (i >= 0) return i;
      return (productImage(p) ? 100 : 1000) + (order.get(p.id) ?? 0);
    };
    const sorted = [...items];
    if (sort === "FEATURED") sorted.sort((a, b) => rank(a) - rank(b));
    if (sort === "PRICE_ASC") sorted.sort((a, b) => minPrice(a) - minPrice(b));
    if (sort === "PRICE_DESC") sorted.sort((a, b) => minPrice(b) - minPrice(a));
    return sorted;
  }, [products, featured, tabs, tab, under, sort]);

  // Render up to 12 on the server; CSS hides 9-12 on phones until Show all, so a phone
  // never flashes 12 cards before hydration.
  const shown = showAll ? list : list.slice(0, 12);
  const countText =
    list.length === 1
      ? messages.catalog.resultCountOne
      : format(messages.catalog.resultCount, { count: list.length });
  const activeTab = tabs.find((t) => t.id === tab);

  return (
    <>
      <div className={styles.shelfHead}>
        <div
          role="tablist"
          aria-label={messages.store.productGroups}
          className={styles.tabs}
        >
          {[{ id: "all", label: messages.store.tabAll }, ...tabs].map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              aria-controls="home-shelf-panel"
              onClick={() => {
                setTab(t.id);
                setShowAll(false);
              }}
            >
              {t.label}
            </button>
          ))}
        </div>
        <span className={styles.countWide}>{countText}</span>
      </div>
      <div className={styles.shelfTools}>
        <div
          role="group"
          aria-label={messages.store.filtersLabel}
          className={styles.chips}
        >
          <button
            type="button"
            aria-pressed={under}
            className={styles.chip}
            onClick={() => {
              setUnder((u) => !u);
              setShowAll(false);
            }}
          >
            {messages.store.under10k}
          </button>
          {activeTab ? (
            <button
              type="button"
              className={styles.chip + " " + styles.chipOn}
              aria-label={format(messages.store.removeFilter, {
                label: activeTab.label,
              })}
              onClick={() => setTab("all")}
            >
              {activeTab.label} <X size={14} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <span className={styles.countNarrow} aria-hidden="true">
          {countText}
        </span>
        <label className={styles.sort}>
          <span>{messages.store.sortBy}</span>
          <select
            value={sort}
            onChange={(e) => {
              setSort(e.target.value as Sort);
              setShowAll(false);
            }}
          >
            <option value="FEATURED">{messages.store.sortFeatured}</option>
            <option value="NEWEST">{messages.catalog.sortNewest}</option>
            <option value="PRICE_ASC">{messages.catalog.sortPriceAsc}</option>
            <option value="PRICE_DESC">{messages.catalog.sortPriceDesc}</option>
          </select>
        </label>
      </div>
      <div id="home-shelf-panel" role="tabpanel" aria-label={activeTab?.label ?? messages.store.tabAll}>
        {shown.length ? (
          <ul
            className={styles.shelfGrid + (showAll ? "" : " " + styles.shelfPaged)}
            aria-label={messages.store.shelfHeading}
          >
            {shown.map((p) => (
              <li key={p.id}>
                <ProductCard
                  product={p}
                  imageSizes="(max-width: 640px) calc((100vw - 42px) / 2), (max-width: 1139px) calc((100vw - 112px) / 4), 190px"
                />
              </li>
            ))}
          </ul>
        ) : (
          <div className={styles.shelfEmpty}>
            <p>{messages.store.shelfEmpty}</p>
            <button
              type="button"
              className={styles.moreButton}
              onClick={() => {
                setTab("all");
                setUnder(false);
              }}
            >
              {messages.store.clearFilters}
            </button>
          </div>
        )}
        {list.length > page ? (
          <div className={styles.moreRow}>
            <button
              type="button"
              className={styles.moreButton}
              aria-expanded={showAll}
              onClick={() => setShowAll((s) => !s)}
            >
              {showAll
                ? messages.store.showFewer
                : format(messages.store.showAll, { count: list.length })}
            </button>
          </div>
        ) : null}
      </div>
    </>
  );
}
