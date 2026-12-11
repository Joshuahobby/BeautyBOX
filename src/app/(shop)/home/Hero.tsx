"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { activeDepartments, BOXES, BUNDLES, FEST, POW, SLIDES, type Tint } from "@/content/marketplace";
import { offerPct, offerPrice, rwf, firstVariant, type CampaignState, type MarketItem } from "@/lib/marketplace";
import theme from "@/components/market/theme.module.css";
import { useCartAdd } from "./cart";
import styles from "./home.module.css";

const SLIDE_MS = 8000;

type HeroSlide = {
  t1: string;
  t2: string;
  body: string;
  cta: string;
  img: string;
  alt: string;
  href: string;
  bg: Tint | "rose" | "campaign";
};

const subscribeMotion = (onChange: () => void) => {
  const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
};

/** Hero slider (campaign slide first, then the design's three slides) and the two promo
 * tiles: product of the week, and gift boxes in season or the best-value bundle. */
export function Hero({ items, state }: { items: MarketItem[]; state: CampaignState }) {
  const activeSlugs = new Set(activeDepartments(items).map((d) => d.categorySlug));
  const visibleSlides = SLIDES.filter((s) => {
    const match = /[?&]category=([^&]+)/.exec(s.href);
    return !match || activeSlugs.has(match[1]!);
  });
  const slides: HeroSlide[] = [
    ...(state.slide ? [{ ...state.slide, href: "#mk-deals", bg: "campaign" as const }] : []),
    ...visibleSlides.map((s) => ({ ...s })),
  ];
  const reduce = useSyncExternalStore(
    subscribeMotion,
    () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    () => false,
  );
  const [index, setIndex] = useState(0);
  // False until the first slide change, so the first paint (the LCP headline) never animates.
  const [moved, setMoved] = useState(false);
  const [playing, setPlaying] = useState(true);
  const [userSet, setUserSet] = useState(false);
  const hover = useRef(false);
  const focus = useRef(false);
  const touch = useRef<{ x: number; y: number } | null>(null);
  const [tick, setTick] = useState(0);
  const isPlaying = userSet ? playing : playing && !reduce;
  const count = slides.length;

  useEffect(() => {
    if (!isPlaying) return;
    const timer = window.setInterval(() => {
      if (hover.current || focus.current || document.hidden) return;
      setIndex((i) => (i + 1) % count);
      setMoved(true);
    }, SLIDE_MS);
    return () => window.clearInterval(timer);
  }, [isPlaying, count, tick]);

  const go = useCallback(
    (i: number) => {
      setIndex(((i % count) + count) % count);
      setMoved(true);
      setTick((t) => t + 1);
    },
    [count],
  );

  const s = slides[index]!;
  const camp = s.bg === "campaign";
  const dark = camp && state.dark;
  const bgClass = camp ? styles.heroCamp : theme[s.bg];

  return (
    <section className={styles.heroRow} aria-label="Featured">
      <div
        className={styles.hero + " " + bgClass + (dark ? " " + styles.heroDark : "")}
        role="region"
        aria-roledescription="carousel"
        aria-label="Featured collections"
        onMouseEnter={() => (hover.current = true)}
        onMouseLeave={() => (hover.current = false)}
        onFocus={(e) => {
          let kb = true;
          try {
            kb = (e.target as HTMLElement).matches(":focus-visible");
          } catch {}
          focus.current = kb;
        }}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) focus.current = false;
        }}
        onTouchStart={(e) => {
          const t = e.touches[0];
          if (t) touch.current = { x: t.clientX, y: t.clientY };
        }}
        onTouchEnd={(e) => {
          const t = e.changedTouches[0];
          const start = touch.current;
          touch.current = null;
          if (!t || !start) return;
          const dx = t.clientX - start.x,
            dy = t.clientY - start.y;
          if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.5) go(index + (dx < 0 ? 1 : -1));
        }}
      >
        <div
          className={styles.heroTxt}
          aria-live={isPlaying ? "off" : "polite"}
        >
          <h1
            key={"h" + index}
            className={styles.h1 + (camp ? " " + styles.h1Camp : "") + (moved ? " " + styles.enter : "")}
          >
            <span>{s.t1}</span>
            <br />
            {s.t2}
          </h1>
          <p key={"p" + index} className={styles.heroBody + (moved ? " " + styles.enter : "")}>
            {s.body}
          </p>
          <Link href={s.href} className={styles.heroCta}>
            {s.cta} <span aria-hidden="true">↗</span>
          </Link>
        </div>
        <div className={styles.heroImg}>
          {slides.map((x, i) => (
            <img
              key={x.img + i}
              className={styles.layer}
              src={x.img}
              alt={i === index ? x.alt : ""}
              aria-hidden={i === index ? undefined : true}
              data-active={i === index ? "" : undefined}
              width={600}
              height={516}
              fetchPriority={i === 0 ? "high" : undefined}
              loading={i === 0 ? "eager" : "lazy"}
            />
          ))}
        </div>
        <div className={styles.dots}>
          {slides.map((x, i) => (
            <button
              key={x.t1 + i}
              type="button"
              className={styles.dot}
              aria-label={"Show slide " + (i + 1) + ": " + x.t1 + " " + x.t2}
              aria-current={i === index ? "true" : "false"}
              onClick={() => go(i)}
            >
              <span />
            </button>
          ))}
          <button
            type="button"
            className={styles.pause}
            aria-label={isPlaying ? "Pause slides" : "Play slides"}
            onClick={() => {
              setUserSet(true);
              setPlaying(!isPlaying);
            }}
          >
            {isPlaying ? (
              <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
                <rect x="5" y="4" width="5" height="16" rx="1" />
                <rect x="14" y="4" width="5" height="16" rx="1" />
              </svg>
            ) : (
              <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
                <path d="M7 4l13 8-13 8z" />
              </svg>
            )}
          </button>
        </div>
      </div>
      <div className={styles.side}>
        <PowTile items={items} state={state} />
        <SecondTile items={items} state={state} />
      </div>
    </section>
  );
}

function PowTile({ items, state }: { items: MarketItem[]; state: CampaignState }) {
  const { add, qty, busy } = useCartAdd();
  const pow = items.find((i) => i.id === POW) ?? items[0];
  if (!pow) return null;
  const pct = offerPct(state, pow);
  const v = firstVariant(pow);
  const q = v ? qty(v.id) : 0;
  return (
    <div className={styles.promo + " " + theme[pow.tint]}>
      {pow.img ? <img className={styles.promoImg} src={pow.img} alt="" width={300} height={400} loading="lazy" decoding="async" /> : null}
      {pct ? <span className={styles.saleTag + " " + styles.saleTR}>{"−" + pct + "%"}</span> : null}
      <div className={styles.promoTxt}>
        <span className={styles.promoKicker}>Product of the week</span>
        <Link href={pow.href} className={styles.promoT}>
          {pow.name}
        </Link>
        <span className={styles.promoPrice}>
          <span className={pct ? styles.red : undefined}>{rwf(offerPrice(state, pow))}</span>
          {pct ? (
            <>
              <span className={styles.srOnly}>Regular price</span>
              <s>{rwf(pow.price)}</s>
            </>
          ) : null}
        </span>
        <button
          type="button"
          className={styles.promoBtn}
          aria-label={(q ? "In cart, add one more" : "Add to cart") + ": " + pow.name}
          disabled={busy || !v}
          onClick={() => v && void add([v.id], pow.name)}
        >
          {q ? "✓ In cart · add one more" : "Add to cart"}
        </button>
      </div>
    </div>
  );
}

function SecondTile({ items, state }: { items: MarketItem[]; state: CampaignState }) {
  const { add, busy } = useCartAdd();
  const [added, setAdded] = useState(false);
  const byId = (id: string) => items.find((i) => i.id === id);
  const hasBoxes = BOXES.some((b) => b.ids.every((id) => Boolean(byId(id))));
  if (state.inSeason) {
    return (
      <div className={styles.promo + " " + styles.giftPromo + " " + styles.hideSm}>
        <img className={styles.promoImg} src={FEST.mini} alt="" width={300} height={400} loading="lazy" decoding="async" />
        <div className={styles.promoTxt}>
          <span className={styles.promoKicker}>
            {state.id === "new-year" ? "New Year gifts" : "Christmas gifts"}
          </span>
          <Link href="#mk-gifts" className={styles.promoT}>
            {hasBoxes ? "Gift boxes" : "Build a gift box"}
          </Link>
          <span className={styles.giftSub}>
            {hasBoxes ? "From RWF 20,000, or build your own BeautyBOX." : "Pick a budget and build your own BeautyBOX."}
          </span>
          <Link href="#mk-gifts" className={styles.goldBtn}>
            Shop gifts
          </Link>
        </div>
      </div>
    );
  }
  const best = BUNDLES.map((b) => {
    const list = b.ids.map(byId).filter((x): x is MarketItem => Boolean(x));
    const sum = list.reduce((a, p) => a + p.price, 0);
    const price = Math.floor((sum * (1 - b.off / 100)) / 500) * 500;
    return { b, list, sum, price };
  })
    .filter((x) => x.list.length === x.b.ids.length)
    .sort((x, y) => y.sum - y.price - (x.sum - x.price))[0];
  if (!best) return null;
  return (
    <div className={styles.promo + " " + theme[best.b.tint] + " " + styles.hideSm}>
      <span className={styles.promoThumbs} aria-hidden="true">
        {best.list.map((p) =>
          p.img ? <img key={p.id} src={p.img} alt="" className={theme[p.tint]} width={100} height={200} loading="lazy" decoding="async" /> : null,
        )}
      </span>
      <span className={styles.saveTag}>Save {rwf(best.sum - best.price)}</span>
      <div className={styles.promoTxt}>
        <span className={styles.promoKicker}>Bundle &amp; save</span>
        <Link href="#mk-bundles" className={styles.promoT}>
          {best.b.name}
        </Link>
        <span className={styles.promoPrice}>
          <span className={styles.red}>{rwf(best.price)}</span>
          <span className={styles.srOnly}>Bought separately</span>
          <s>{rwf(best.sum)}</s>
        </span>
        <button
          type="button"
          className={styles.promoBtn}
          aria-label={(added ? "In cart" : "Add bundle") + ": " + best.b.name + ", " + rwf(best.price)}
          disabled={busy}
          onClick={async () => {
            const ids = best.list.map((p) => firstVariant(p)?.id).filter((x): x is string => Boolean(x));
            if (await add(ids, best.b.name + " bundle")) setAdded(true);
          }}
        >
          {added ? "✓ In cart" : "Add bundle"}
        </button>
      </div>
    </div>
  );
}
