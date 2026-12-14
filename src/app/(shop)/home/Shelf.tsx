"use client";

import Link from "next/link";
import { useState } from "react";
import { responsiveImage } from "@/lib/responsive-image";
import { portraitSizes } from "./image-sizes";
import { activeDepartments, SLIDES, BEST, COLLECTIONS, DAYS, POW, SHELF_TABS, type CollectionId } from "@/content/marketplace";
import { countdown, offerPct, offerPrice, type CampaignState, type MarketItem } from "@/lib/marketplace";
import theme from "@/components/market/theme.module.css";
import { ProductTile } from "./ProductTile";
import styles from "./home.module.css";

export type Sort = "featured" | "best" | "new" | "low" | "high";
export type ShelfState = {
  tab: string;
  fUnder: boolean;
  fLocal: boolean;
  coll: CollectionId | null;
  sort: Sort;
  showAll: boolean;
};
export const SHELF_START: ShelfState = { tab: "all", fUnder: false, fLocal: false, coll: null, sort: "featured", showAll: false };

/** Shop by category: round tiles linking to each department's shop page. */
export function Categories({ items }: { items: MarketItem[] }) {
  const depts = activeDepartments(items);
  return (
    <section className={styles.section} aria-labelledby="mk-cats-t">
      <div className={styles.head}>
        <h2 id="mk-cats-t" className={styles.h2}>
          Shop by category
        </h2>
        <Link href="/shop" className={styles.underline}>
          All categories ↗
        </Link>
      </div>
      <div className={styles.cats}>
        {depts.map((d) => (
          <Link key={d.id} href={"/shop?category=" + d.categorySlug}>
            <span className={styles.catCircle + " " + theme[d.tint]}>
              <img
                src={d.img}
                alt=""
                width={160}
                height={160}
                {...responsiveImage(
                  d.img,
                  SLIDES.some((slide) => slide.img === d.img) ? portraitSizes : "120px",
                )}
                loading="lazy"
                decoding="async"
              />
            </span>
            <span className={styles.catLabel}>{d.label}</span>
          </Link>
        ))}
      </div>
    </section>
  );
}

/** The campaign's offers band: countdown, terms, the 12 Days calendar and offer cards. */
export function Deals({ items, state, nowMs }: { items: MarketItem[]; state: CampaignState; nowMs: number }) {
  const [terms, setTerms] = useState(false);
  const [all, setAll] = useState(false);
  if (!state.id) return null;
  const deals = [...items]
    .sort((a, b) => offerPct(state, b) - offerPct(state, a) || a.rank - b.rank);
  // Offers are real (DR-073): with no live offer there is nothing to show, whatever the calendar says.
  if (deals.length === 0) return null;
  const termList = [
    "Selected products only, while stock lasts.",
    state.id === "12-days" ? "Each day’s deal ends at 23:59, Kigali time." : state.endsText + ", Kigali time.",
    "Offer prices are off our regular shelf price.",
    "Promo codes don’t apply to items already on offer.",
    "The delivery fee is separate and shown before you pay.",
  ];
  return (
    <section id="mk-deals" className={styles.section} aria-labelledby="mk-deals-t">
      <div className={styles.dealsBox}>
        <div className={styles.dealHead}>
          <div className={styles.dealIntro}>
            <p className={styles.kicker}>{state.name}</p>
            <h2 id="mk-deals-t" className={styles.dealTitle}>
              {state.dealTitle}
            </h2>
            <p className={styles.dealSub}>{state.dealSub}</p>
          </div>
          <div className={styles.dealTools}>
            <div className={styles.clock}>
              <span>{state.id === "12-days" ? "Today’s deal ends in" : "Ends in"}</span>
              <span>{state.endMs ? countdown(state.endMs, nowMs) : state.dates}</span>
            </div>
            <button
              type="button"
              className={styles.lineBtn}
              aria-expanded={terms}
              aria-controls="mk-terms"
              onClick={() => setTerms(!terms)}
            >
              {terms ? "Hide offer terms" : "Offer terms"}
            </button>
          </div>
        </div>
        {terms ? (
          <ul id="mk-terms" className={styles.terms}>
            {termList.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
        ) : null}
        {state.id === "12-days" ? (
          <ol aria-label="12 Days of Beauty calendar" className={styles.days}>
            {DAYS.map((d, i) => {
              const n = i + 1;
              const past = n < state.dayNo,
                today = n === state.dayNo;
              return (
                <li key={d.t} aria-current={today ? "date" : undefined} className={past ? styles.dayPast : undefined}>
                  <span>{today ? "Today · " + n + " Dec" : n + " Dec"}</span>
                  <span>{past || today ? d.t : "Opens " + n + " Dec"}</span>
                </li>
              );
            })}
          </ol>
        ) : null}
        <ul id="mk-deals-rail" className={styles.cardGrid + (all ? "" : " " + styles.dealsCollapsed)} aria-label={state.dealTitle}>
          {deals.map((p) => (
            <li key={p.id}>
              <ProductTile item={p} state={state} />
            </li>
          ))}
        </ul>
        {deals.length > 4 ? (
          <div className={deals.length > 6 ? styles.center : styles.center + " " + styles.dealsMoreMid}>
            <button
              type="button"
              className={styles.lineBtnL}
              aria-controls="mk-deals-rail"
              onClick={() => setAll(!all)}
            >
              {all ? "Show fewer offers" : "Show all " + deals.length + " offers"}
            </button>
          </div>
        ) : null}
      </div>
    </section>
  );
}

/** "On the shelf now": tabs, filters, sort and the product grid (12, or 8 on phones). */
export function Shelf({
  items,
  state,
  shelf,
  setShelf,
}: {
  items: MarketItem[];
  state: CampaignState;
  shelf: ShelfState;
  setShelf: (next: Partial<ShelfState>) => void;
}) {
  const price = (p: MarketItem) => offerPrice(state, p);
  const rankOf = (p: MarketItem) => {
    const r = BEST.indexOf(p.id);
    return r < 0 ? 99 : r;
  };
  let list = items.filter((p) => {
    if (shelf.tab === "new" && !p.isNew) return false;
    if (shelf.tab === "best" && !BEST.includes(p.id)) return false;
    if (!["all", "new", "best"].includes(shelf.tab) && p.dept !== shelf.tab) return false;
    if (shelf.fUnder && price(p) > 10000) return false;
    if (shelf.fLocal && !p.local) return false;
    if (shelf.coll && !(COLLECTIONS[shelf.coll].ids as readonly string[]).includes(p.id)) return false;
    return true;
  });
  const sortKey: Sort = shelf.tab === "best" && shelf.sort === "featured" ? "best" : shelf.sort;
  const sorters: Record<Sort, (a: MarketItem, b: MarketItem) => number> = {
    featured: (a, b) => a.rank - b.rank,
    new: (a, b) => a.age - b.age,
    low: (a, b) => price(a) - price(b),
    high: (a, b) => price(b) - price(a),
    best: (a, b) => rankOf(a) - rankOf(b),
  };
  list = [...list].sort(sorters[sortKey]);
  if (state.id && sortKey === "featured" && shelf.tab === "all" && !shelf.fUnder && !shelf.fLocal && !shelf.coll) {
    // Offer items already have their own band: show the rest of the shelf first.
    const onOffer = (p: MarketItem) => offerPct(state, p) > 0 && p.id !== POW;
    list = [...list.filter((p) => !onOffer(p)), ...list.filter(onOffer)];
  }
  const shown = shelf.showAll ? list : list.slice(0, 12);
  const countText = list.length + (list.length === 1 ? " product" : " products");
  const depts = activeDepartments(items);
  const deptIds = new Set<string>(depts.map((d) => d.id));
  const tabs = SHELF_TABS.filter((t) =>
    t.id === "all" || deptIds.has(t.id) ||
    (t.id === "new" && items.some((p) => p.isNew)) ||
    (t.id === "best" && items.some((p) => BEST.includes(p.id))) ||
    t.id === shelf.tab
  );
  const hasLocal = items.some((p) => p.local);
  const filters: { key: "fUnder" | "fLocal"; label: string }[] = [
    { key: "fUnder", label: "Under RWF 10,000" },
    ...(hasLocal ? [{ key: "fLocal" as const, label: "Made in Rwanda" }] : []),
  ];

  function selectTab(id: string) {
    setShelf({ tab: id, showAll: false, fLocal: false, coll: null });
  }

  return (
    <section id="mk-shelf" className={styles.sectionL} aria-labelledby="mk-shelf-t">
      <div className={styles.shelfHead}>
        <div className={styles.shelfTitle}>
          <h2 id="mk-shelf-t" className={styles.h2}>
            On the shelf now
          </h2>
          <div role="tablist" aria-label="Product groups" className={styles.tabs}>
            {tabs.map((t, i) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                id={"mk-tab-" + t.id}
                tabIndex={shelf.tab === t.id ? 0 : -1}
                onKeyDown={(e) => {
                  const positions: Record<string, number> = {
                    Home: 0,
                    End: tabs.length - 1,
                    ArrowRight: (i + 1) % tabs.length,
                    ArrowLeft: (i + tabs.length - 1) % tabs.length,
                  };
                  const next = positions[e.key];
                  if (next === undefined) return;
                  e.preventDefault();
                  const id = tabs[next]!.id;
                  selectTab(id);
                  document.getElementById("mk-tab-" + id)?.focus();
                }}
                className={styles.tab}
                aria-selected={shelf.tab === t.id}
                aria-controls="mk-shelf-grid"
                onClick={() => selectTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>
        <span className={styles.srOnly} role="status">{countText}</span>
        <span className={styles.countLg} aria-hidden="true">{countText}</span>
      </div>
      <div className={styles.toolbar}>
        <div role="group" aria-label="Filters" className={styles.filters}>
          {filters.map((f) => (
            <button
              key={f.key}
              type="button"
              className={styles.chip}
              aria-pressed={shelf[f.key]}
              onClick={() => setShelf({ [f.key]: !shelf[f.key], showAll: false })}
            >
              {f.label}
            </button>
          ))}
          {shelf.coll ? (
            <button
              type="button"
              className={styles.chip + " " + styles.chipColl}
              aria-label={"Remove filter: " + COLLECTIONS[shelf.coll].label}
              onClick={() => setShelf({ coll: null })}
            >
              {COLLECTIONS[shelf.coll].label} ✕
            </button>
          ) : null}
        </div>
        <span className={styles.countXs} aria-hidden="true">
          {countText}
        </span>
        <label className={styles.sort}>
          <span className={styles.sortWord}>Sort by</span>
          <select
            className={styles.select}
            value={shelf.sort}
            onChange={(e) => setShelf({ sort: e.target.value as Sort })}
          >
            <option value="featured">Featured</option>
            <option value="best">Bestsellers</option>
            <option value="new">Newest</option>
            <option value="low">Price: low to high</option>
            <option value="high">Price: high to low</option>
          </select>
        </label>
      </div>
      <div id="mk-shelf-grid" role="tabpanel" aria-labelledby={"mk-tab-" + shelf.tab}>
        {list.length ? (
          <ul
            className={styles.shelfGrid + (shelf.showAll ? "" : " " + styles.shelfPaged)}
            aria-label="On the shelf now"
          >
            {shown.map((p, i) => (
              <li key={p.id}>
                <ProductTile item={p} state={state} eager={i < 4} quickLook />
              </li>
            ))}
          </ul>
        ) : (
          <div className={styles.noResults}>
            <p>No products match this selection.</p>
            <button type="button" className={styles.chip} onClick={() => {
              setShelf(SHELF_START);
              document.getElementById("mk-tab-all")?.focus();
            }}>Show all products</button>
          </div>
        )}
      </div>
      {list.length > 8 ? (
        <div className={styles.showMore + (list.length > 12 ? "" : " " + styles.xsOnly)}>
          <button type="button" aria-expanded={shelf.showAll} onClick={() => setShelf({ showAll: !shelf.showAll })}>
            {shelf.showAll ? "Show fewer" : "Show all " + list.length + " products"}
          </button>
        </div>
      ) : null}
    </section>
  );
}
