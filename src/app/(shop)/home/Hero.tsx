"use client";

import Link from "next/link";
import { responsiveImage } from "@/lib/responsive-image";
import { portraitSizes, productSizes } from "./image-sizes";
import { SaveProduct } from "@/components/pwa/SaveProduct";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { activeDepartments, FEST, POW, SLIDES, type Tint } from "@/content/marketplace";
import { offerPct, offerPrice, rwf, firstVariant, type CampaignState, type MarketBundle, type MarketItem } from "@/lib/marketplace";
import theme from "@/components/market/theme.module.css";
import { QuickLook } from "./QuickLook";
import { useCartAdd } from "./cart";
import { pickVisibleOriginRect } from "@/lib/bag-drop";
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
 * tiles: product of the week, and the gift builder in season or a live bundle. */
export function Hero({ items, state, hasDeals, bundle }: { items: MarketItem[]; state: CampaignState; hasDeals: boolean; bundle?: MarketBundle }) {
  const activeSlugs = new Set(activeDepartments(items).map((d) => d.categorySlug));
  const visibleSlides = SLIDES.filter((s) => {
    const match = /[?&]category=([^&]+)/.exec(s.href);
    return !match || activeSlugs.has(match[1]!);
  });
  const slides: HeroSlide[] = [
    ...(state.slide && (state.id === "christmas" || hasDeals)
      ? [{ ...state.slide, href: state.id === "christmas" ? "#mk-gifts" : "#mk-deals", bg: "campaign" as const }]
      : []),
    ...visibleSlides.map((s) => ({ ...s })),
  ];
  const reduce = useSyncExternalStore(
    subscribeMotion,
    () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    () => false,
  );
  const [position, setIndex] = useState(0);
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
  const index = position % count;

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
              {...responsiveImage(
                x.img,
                x.bg === "campaign"
                  ? "(max-width: 640px) 320px, (max-width: 1140px) 50vw, 600px"
                  : portraitSizes,
              )}
              fetchPriority={i === 0 ? "high" : "low"}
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
        <SecondTile items={items} state={state} bundle={bundle} />
      </div>
    </section>
  );
}

function PowTile({ items, state }: { items: MarketItem[]; state: CampaignState }) {
  const { add, action, qty, busy, error } = useCartAdd();
  const imgRef = useRef<HTMLImageElement>(null);
  const pow = items.find((i) => i.id === POW) ?? items[0];
  if (!pow) return null;
  const pct = offerPct(state, pow);
  const v = firstVariant(pow);
  const q = v ? qty(v.id) : 0;
  return (
    <div className={styles.promo + " " + theme[pow.tint]}>
      <SaveProduct item={pow} />
      {pow.img ? (
        <img
          ref={imgRef}
          className={styles.promoImg}
          src={pow.img}
          alt=""
          width={300}
          height={400}
          {...responsiveImage(pow.img, productSizes)}
          loading="lazy"
          decoding="async"
        />
      ) : null}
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
        {pow.variants.length > 1 ? <QuickLook item={pow} featured /> : <button
          type="button"
          className={styles.promoBtn}
          aria-label={action(v ? [v.id] : [],q ? "In cart, add one more" : "Add to cart") + ": " + pow.name}
          disabled={busy || !v}
          onClick={(event) => {
            if (!v) return;
            const originRect = pickVisibleOriginRect(
              imgRef.current,
              event.currentTarget,
            );
            void add([v.id], pow.name, [
              { title: pow.name, originEl:imgRef.current, detail:v.label, swatchHex:v.hex, imageUrl: pow.img ?? null, originRect },
            ],event.currentTarget);
          }}
        >
          {action(v ? [v.id] : [],q ? "✓ In cart · add one more" : "Add to cart")}
        </button>}
        {error && <p role="alert" className={styles.cardError}>{error}</p>}
      </div>
    </div>
  );
}

function SecondTile({ items, state, bundle }: { items: MarketItem[]; state: CampaignState; bundle?: MarketBundle }) {
  const byId = (id: string) => items.find((i) => i.id === id);
  if (state.inSeason) {
    return (
      <div className={styles.promo + " " + styles.giftPromo + " " + styles.hideSm}>
        <img className={styles.promoImg} src={FEST.mini} alt="" width={300} height={400} loading="lazy" decoding="async" />
        <div className={styles.promoTxt}>
          <span className={styles.promoKicker}>
            {state.id === "new-year" ? "New Year gifts" : "Christmas gifts"}
          </span>
          <Link href="#mk-build" className={styles.promoT}>
            Build a gift box
          </Link>
          <span className={styles.giftSub}>
            Set a budget and choose up to six favourites.
          </span>
          <Link href="#mk-build" className={styles.goldBtn}>
            Start a box
          </Link>
        </div>
      </div>
    );
  }
  if (!bundle) return null;
  const list = bundle.itemIds.map(byId).filter((p): p is MarketItem => Boolean(p));
  return (
    <div className={styles.promo + " " + theme[bundle.tint] + " " + styles.hideSm}>
      <span className={styles.promoThumbs} aria-hidden="true">
        {list.map((p) => p.img && <img key={p.id} src={p.img} alt="" width={100} height={200} loading="lazy" />)}
      </span>
      <div className={styles.promoTxt}>
        <span className={styles.promoKicker}>Bundle &amp; save</span>
        <Link href={"#bundle-" + bundle.id} className={styles.promoT}>{bundle.name}</Link>
        <Link href={"#bundle-" + bundle.id} className={styles.goldBtn}>See what’s inside</Link>
      </div>
    </div>
  );
}
