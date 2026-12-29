"use client";

import Link from "next/link";
import { useId, useRef, useState } from "react";
import { BEST, COLLECTIONS, FAQS, HAIR_LENGTHS, HAIR_SHADES, type CollectionId } from "@/content/marketplace";
import { businessContact } from "@/content/beautybox";
import { firstVariant, offerPrice, rwf, type CampaignState, type MarketBundle, type MarketItem } from "@/lib/marketplace";
import { bundleSetPrice } from "@/lib/bundle-price";
import theme from "@/components/market/theme.module.css";
import { useDeliveryPicker } from "@/components/delivery/DeliveryPicker";
import { feeText } from "@/lib/delivery-location";
import { useDeliveryLocation } from "@/lib/use-delivery-location";
import { pickVisibleOriginRect } from "@/lib/bag-drop";
import { filterAvailableDropItems, useCartAdd } from "./cart";
import { Dot, ProductTile } from "./ProductTile";
import styles from "./home.module.css";

const byIdIn = (items: MarketItem[]) => (id: string) => items.find((i) => i.id === id);

/** Bundle & save (DR-075): live bundles from the database. The price is what the cart charges
 * for one set: each product at the better of its current price (offer or regular) and its
 * bundle price (src/lib/bundle-price.ts). "Bought separately" is the sum of current prices. */
export function Bundles({ items, bundles: live, state }: { items: MarketItem[]; bundles: MarketBundle[]; state: CampaignState }) {
  const { add, action, busy, error, qty } = useCartAdd();
  const [all, setAll] = useState(false);
  const byId = byIdIn(items);
  const bundles = live
    .map((b) => {
      const list = b.itemIds.map(byId).filter((x): x is MarketItem => Boolean(x));
      const sum = list.reduce((a, p) => a + offerPrice(state, p), 0);
      const price = bundleSetPrice(
        list.map((p) => ({ unitPriceRwf: offerPrice(state, p), regularUnitPriceRwf: p.price })),
        b.percentOff,
      );
      return { b, list, sum, price };
    })
    .filter((x) => x.list.length === x.b.itemIds.length);
  if (!bundles.length) return null;
  return (
    <section id="mk-bundles" className={styles.section} aria-labelledby="mk-bundles-t">
      <div className={styles.head + " " + styles.headGap}>
        <div className={styles.stack6}>
          <h2 id="mk-bundles-t" className={styles.h2}>
            Bundle &amp; save
          </h2>
          <p className={styles.sub}>Sets that work together, priced lower than buying each one.</p>
        </div>
      </div>
      <div className={styles.grid4 + " " + styles.bundleGrid + (all ? " " + styles.all : "")}>
        {bundles.map(({ b, list, sum, price }) => {
          const ids = list.map((p) => firstVariant(p)?.id).filter((x): x is string => Boolean(x));
          const on = ids.length === list.length && ids.every(id => qty(id) > 0);
          return (
            <article key={b.id} id={"bundle-" + b.id} className={styles.boxCard}>
              <div className={styles.bundleThumbs + " " + theme[b.tint]} aria-hidden="true">
                {list.map((p) =>
                  p.img ? (
                    <img key={p.id} src={p.img} alt="" width={140} height={140} loading="lazy" className={theme[p.tint]} />
                  ) : null,
                )}
              </div>
              <div className={styles.boxBody}>
                <h3 className={styles.boxTitle}>{b.name}</h3>
                <p className={styles.boxInside}>{list.map((p) => p.name).join(" + ")}</p>
                <span className={styles.bundlePrice}>
                  <span className="tabular">{rwf(price)}</span>
                  <span className={styles.srOnly}>Bought separately</span>
                  <s>{rwf(sum)}</s>
                </span>
                {sum > price ? <span className={styles.save}>Save {rwf(sum - price)}</span> : null}
                <button
                  type="button"
                  className={styles.bundleBtn + (on ? " " + styles.bundleBtnOn : "")}
                  aria-label={action(ids,on ? "In cart, add another" : "Add bundle") + ": " + b.name + ", " + rwf(price)}
                  disabled={busy}
                  onClick={async (event) => {
                    const card = event.currentTarget.closest("article");
                    const thumbs = card ? [...card.querySelectorAll("img")] : [];
                    const fallbackRect = pickVisibleOriginRect(
                      thumbs[0],
                      event.currentTarget,
                    );
                    const dropItems = filterAvailableDropItems(
                      list,
                      (p) => firstVariant(p)?.id,
                      (p, idx) => ({
                        title: p.name, detail: firstVariant(p)?.label, swatchHex: firstVariant(p)?.hex,
                        imageUrl: p.img ?? null,
                        originEl: thumbs[idx], originRect:
                          pickVisibleOriginRect(thumbs[idx]) ?? fallbackRect,
                      }),
                    );
                    await add(ids, b.name + " bundle", dropItems, event.currentTarget);
                  }}
                >
                  {action(ids,on ? "✓ In cart · add another" : "Add bundle")}
                </button>
              </div>
            </article>
          );
        })}
      </div>
      <div className={styles.xsOnly + " " + styles.center}>
        <button type="button" className={styles.outlineBtn} onClick={() => setAll(!all)}>
          {all ? "Show fewer bundles" : "Show all " + bundles.length + " bundles"}
        </button>
      </div>
      {error ? (
        <p role="alert" className={styles.cardError}>
          {error}
        </p>
      ) : null}
    </section>
  );
}

export function Collections({ items, onPick }: { items: MarketItem[]; onPick: (c: CollectionId) => void }) {
  const hasMen = items.some((i) => (COLLECTIONS.men.ids as readonly string[]).includes(i.id));
  const hasPro = items.some((i) => (COLLECTIONS.pro.ids as readonly string[]).includes(i.id));
  if (!hasMen && !hasPro) return null;
  return (
    <section className={styles.sectionL + " " + styles.collSection} aria-labelledby="mk-coll-t">
      <h2 id="mk-coll-t" className={styles.h2}>
        Collections
      </h2>
      <div className={styles.coll}>
        {hasMen ? (
          <a href="#mk-shelf" className={styles.collTile + " " + styles.collMen} onClick={() => onPick("men")}>
            <img src="/images/marketplace/p-beard.webp" alt="Beard oil" width={300} height={200} loading="lazy" />
            <span className={styles.collText}>
              <span className={styles.collTitle}>Men’s Grooming</span>
              <span className={styles.collDesc}>Beard, skin and hair care →</span>
            </span>
          </a>
        ) : null}
        {hasPro ? (
          <a href="#mk-shelf" className={styles.collTile + " " + styles.collPro} onClick={() => onPick("pro")}>
            <img src="/images/marketplace/p-comb.webp" alt="Detangling comb" width={300} height={200} loading="lazy" />
            <span className={styles.collText}>
              <span className={styles.collTitle}>Professional Essentials</span>
              <span className={styles.collDesc}>Supplies for stylists and nail techs →</span>
            </span>
          </a>
        ) : null}
      </div>
    </section>
  );
}

/** The design's fee check (DR-093). It opens the shop's delivery location picker (current
 * location, place search or a Kigali area) and then shows the saved location's fee;
 * checkout confirms the exact fee from the pin before payment. */
export function FeeBand() {
  const location = useDeliveryLocation();
  const { openPicker, openedBy } = useDeliveryPicker();
  const id = useId();
  return (
    <section id="mk-fee" className={styles.sectionL} aria-label="Delivery">
      <div className={styles.feeBox}>
        <div className={styles.feeText}>
          <span className={styles.feeTitle}>See your delivery fee before you pay.</span>
          <span>Use your location or pick your area. We deliver in Kigali from our shop at Silverback Mall.</span>
        </div>
        <div className={styles.feeForm}>
          <button
            type="button"
            className={styles.feeBtn}
            aria-haspopup="dialog"
            aria-expanded={openedBy === id}
            onClick={(event) => openPicker(event.currentTarget, id)}
          >
            {location ? "Change delivery location" : "Check my delivery fee"}
          </button>
          <p className={styles.feeStatus}>
            {location ? (
              <>
                <strong>Delivering to {location.label}: </strong>
                <span>
                  {location.status === "STAFF_REVIEW"
                    ? "it is over 20 km from our shop, so our team sets the fee before you pay. "
                    : location.feeRwf === null
                      ? "your delivery fee is shown at checkout, before you pay. "
                      : `${feeText(location)}. Your exact fee is confirmed at checkout, before you pay. `}
                </span>
              </>
            ) : null}
            <Link href="/help/delivery-returns">How delivery works</Link>
          </p>
        </div>
      </div>
    </section>
  );
}

export function BudgetRail({
  items,
  state,
  onSeeAll,
}: {
  items: MarketItem[];
  state: CampaignState;
  onSeeAll: () => void;
}) {
  const under = items.filter((p) => offerPrice(state, p) <= 10000);
  const rail = under.filter((p) => !p.local).sort((a, b) => offerPrice(state, a) - offerPrice(state, b));
  if (!rail.length) return null;
  return (
    <section id="mk-budget" className={styles.sectionL} aria-labelledby="mk-budget-t">
      <div className={styles.head}>
        <h2 id="mk-budget-t" className={styles.h2}>
          Under RWF 10,000
        </h2>
        <a href="#mk-shelf" className={styles.underline} onClick={onSeeAll}>
          See all {under.length} ↗
        </a>
      </div>
      <ul id="mk-budget-rail" className={styles.cardGrid + " " + styles.budgetGrid} aria-label="Under RWF 10,000">
        {rail.map((p) => (
          <li key={p.id}>
            <ProductTile item={p} state={state} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Braiding hair: colour and length pick the real variant (DEMO-MK-07-C*-L*). */
export function Braids({ items }: { items: MarketItem[] }) {
  const { add, action, busy, error } = useCartAdd();
  const prevImgRef = useRef<HTMLImageElement>(null);
  const [shade, setShade] = useState(1);
  const [length, setLength] = useState(1);
  const [added, setAdded] = useState(false);
  const hair = items.find((i) => i.id === "braidhair");
  if (!hair) return null;
  const colour = HAIR_SHADES[shade]!;
  const len = HAIR_LENGTHS[length]!;
  const variant = hair?.variants.find((v) => v.colour === colour.name && v.length === len);
  return (
    <section id="mk-braids" className={styles.sectionL} aria-labelledby="mk-braids-t">
      <div className={styles.braidBox}>
        <div className={styles.braidPort}>
          <img src="/images/marketplace/portrait-braids.webp" alt="Woman with long box braids" width={400} height={480} loading="lazy" />
        </div>
        <div className={styles.braidMain}>
          <h2 id="mk-braids-t" className={styles.braidTitle}>
            Braiding hair, in your colour.
          </h2>
          <p className={styles.braidLead}>
            Pre-stretched and ready to braid. Pick a colour and length — we only show what’s in stock.
          </p>
          <div className={styles.optGroup}>
            <span className={styles.optLabel}>
              Colour: <span>{colour.name}</span>
            </span>
            <div role="radiogroup" aria-label="Colour" className={styles.optRow}>
              {HAIR_SHADES.map((s, i) => (
                <button
                  key={s.name}
                  type="button"
                  role="radio"
                  aria-checked={i === shade}
                  aria-label={s.name}
                  className={styles.shadeBtn}
                  onClick={() => {
                    setShade(i);
                    setAdded(false);
                  }}
                >
                  <Dot hex={s.hex} size={36} ring={i === shade ? "selected" : "plain"} />
                </button>
              ))}
            </div>
          </div>
          <div className={styles.optGroup}>
            <span className={styles.optLabel}>Length</span>
            <div role="radiogroup" aria-label="Length" className={styles.optRow}>
              {HAIR_LENGTHS.map((l, i) => (
                <button
                  key={l}
                  type="button"
                  role="radio"
                  aria-checked={i === length}
                  className={styles.lengthBtn}
                  onClick={() => {
                    setLength(i);
                    setAdded(false);
                  }}
                >
                  {l}
                </button>
              ))}
            </div>
          </div>
          <div className={styles.braidBuy}>
            <span className={styles.braidPrice}>
              {rwf(variant?.priceRwf ?? hair?.price ?? 3500)} <span>/ pack</span>
            </span>
            <button
              type="button"
              className={styles.deepBtn}
              disabled={busy || !variant?.available}
              onClick={async (event) => {
                if (!variant) return;
                const originRect = pickVisibleOriginRect(
                  prevImgRef.current,
                  event.currentTarget,
                );
                if (
                  await add(
                    [variant.id],
                    "Braiding hair, " + colour.name + ", " + len,
                    [
                      {
                        title: hair.name, originEl: prevImgRef.current, detail: colour.name + ", " + len, swatchHex: colour.hex,
                        imageUrl: colour.img ?? hair.img ?? null,
                        originRect,
                      },
                    ], event.currentTarget,
                  )
                )
                  setAdded(true);
              }}
            >
              {action(variant ? [variant.id] : [], added ? "✓ Added" : variant?.available === false ? "Out of stock" : "Add to cart")}
            </button>
          </div>
          {error ? (
            <p role="alert" className={styles.cardError}>
              {error}
            </p>
          ) : null}
        </div>
        <div className={styles.braidPrev}>
          <img
            ref={prevImgRef}
            src={colour.img}
            alt={"Braiding hair pack in " + colour.name.replace(/^[^·]*· /, "") + ", " + len.replace('"', " inch")}
            width={300}
            height={400}
            loading="lazy"
          />
          <span aria-live="polite" className={styles.braidCaption}>
            {colour.name} · {len}
          </span>
        </div>
      </div>
    </section>
  );
}

export function Local({
  items,
  state,
  onShop,
}: {
  items: MarketItem[];
  state: CampaignState;
  onShop: () => void;
}) {
  const local = items.filter((p) => p.local);
  if (!local.length) return null;
  return (
    <section id="mk-local" className={styles.sectionL} aria-labelledby="mk-local-t">
      <div className={styles.localBox}>
        <div className={styles.localText}>
          <h2 id="mk-local-t" className={styles.localTitle}>
            Made in Rwanda
          </h2>
          <p>Beauty and body care from local makers — stocked and delivered with everything else.</p>
          <a href="#mk-shelf" className={styles.deepLink} onClick={onShop}>
            Shop local ↗
          </a>
        </div>
        <ul className={styles.localGrid} aria-label="Made in Rwanda">
          {local.map((p) => (
            <li key={p.id}>
              <ProductTile item={p} state={state} hideBadge />
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

export function Brands({ items }: { items: MarketItem[] }) {
  const score = (brand: string) =>
    items
      .filter((p) => p.brand === brand)
      .reduce((a, p) => {
        const r = BEST.indexOf(p.id);
        return a + (r < 0 ? 0 : 10 - r);
      }, 0);
  const brands: string[] = [];
  for (const p of items) if (!brands.includes(p.brand)) brands.push(p.brand);
  // The design lists named brands by bestseller score, then the two synthetic makers.
  const synthetic = ["Sample Studio", "Sample Makers Kigali"];
  const named = brands.filter((b) => !synthetic.includes(b)).sort((a, b) => score(b) - score(a));
  const list = [...named, ...synthetic.filter((b) => brands.includes(b))];
  if (!list.length) return null;
  return (
    <section className={styles.sectionXL} aria-labelledby="mk-brands-t">
      <h2 id="mk-brands-t" className={styles.h2 + " " + styles.brandsH}>
        Top brands
      </h2>
      <div className={styles.brandGrid}>
        {list.map((b) => (
          <Link key={b} href={"/shop?brand=" + encodeURIComponent(b)}>
            <span className={styles.brandName}>{b}</span>
          </Link>
        ))}
      </div>
    </section>
  );
}

const STEPS = [
  { t: "Fill your cart", b: "Everything ships together from our Kigali shop." },
  { t: "Drop your pin", b: "See the delivery fee and full total first." },
  { t: "Pay on your phone", b: "Approve the MTN MoMo or Airtel Money prompt." },
  { t: "Track it", b: "With the private order link we send you." },
];

/** How ordering works, and the design's "Where's my order?" form. Orders open from their
 * private link (there is no lookup by order number), so the form says where to find it. */
export function Help() {
  const [result, setResult] = useState<{ order: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  return (
    <section id="mk-help" className={styles.sectionXL} aria-labelledby="mk-how-t">
      <div className={styles.helpBox}>
        <div className={styles.how}>
          <h2 id="mk-how-t" className={styles.h2}>
            How ordering works
          </h2>
          <ol className={styles.steps}>
            {STEPS.map((s, i) => (
              <li key={s.t}>
                <span className={styles.stepNo} aria-hidden="true">
                  {i + 1}
                </span>
                <span className={styles.stepT}>{s.t}</span>
                <span className={styles.stepB}>{s.b}</span>
              </li>
            ))}
          </ol>
        </div>
        <form
          className={styles.track}
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            const f = e.currentTarget.elements;
            const order = ((f.namedItem("mk-order") as HTMLInputElement).value ?? "").trim();
            const phone = ((f.namedItem("mk-phone") as HTMLInputElement).value ?? "").trim();
            if (!order || !phone) {
              setResult(null);
              setErr(
                !order && !phone
                  ? "Enter your order number and the phone you paid with."
                  : !order
                    ? "Enter your order number."
                    : "Enter the phone you paid with.",
              );
              (f.namedItem(!order ? "mk-order" : "mk-phone") as HTMLInputElement).focus();
              return;
            }
            setErr(null);
            setResult({ order: order.toUpperCase() });
          }}
        >
          <h3>Where’s my order?</h3>
          <label htmlFor="mk-order">Order number</label>
          {/* No names: pressed before the page's code arrives, the form would put the phone number in the address. */}
          <input id="mk-order" type="text" placeholder="BB-000000" />
          <label htmlFor="mk-phone">Phone you paid with</label>
          <input id="mk-phone" type="tel" placeholder="07X XXX XXXX" />
          <button type="submit">Track order</button>
          <div role="status">
            {err ? <p className={styles.trackErr}>{err}</p> : null}
            {result ? (
              <div className={styles.trackResult}>
                <strong>Order {result.order}</strong>
                <span>
                  Open the private order link from your order message to see its live status. For security we don’t show
                  orders by number here.
                </span>
                <Link href={"/order-access?order=" + encodeURIComponent(result.order)}>
                  Open order tracking
                </Link>
                <Link href="/help">Get help with an order</Link>
              </div>
            ) : null}
          </div>
        </form>
      </div>
    </section>
  );
}

export function Faq({ open, setOpen }: { open: number; setOpen: (i: number) => void }) {
  return (
    <section id="mk-faq" className={styles.faq} aria-labelledby="mk-faq-t">
      <div className={styles.faqIntro}>
        <h2 id="mk-faq-t" className={styles.h2}>
          Good to know
        </h2>
        <p>
          Still stuck? Call {businessContact.phone}, {businessContact.hours}.
        </p>
      </div>
      <div className={styles.faqList}>
        {FAQS.map((f, i) => (
          <div key={f.q} className={styles.faqItem}>
            <h3>
              <button type="button" aria-expanded={open === i} onClick={() => setOpen(open === i ? -1 : i)}>
                <span>{f.q}</span>
                <span aria-hidden="true">{open === i ? "−" : "+"}</span>
              </button>
            </h3>
            {open === i ? <p>{f.a}</p> : null}
          </div>
        ))}
      </div>
    </section>
  );
}
