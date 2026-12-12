"use client";

import Link from "next/link";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { rwf } from "@/lib/marketplace";
import { responsiveImage } from "@/lib/responsive-image";
import { bandForDistanceKm, DELIVERY_BANDS } from "@/modules/delivery/bands";
import {
  headerBottom,
  progressFor,
  usePointerDepth,
  useScrollProgress,
} from "./motion";
import styles from "./about.module.css";

// The About page as a scroll story (scroll-craft, 12 December 2026). Brief and score:
// docs/design-explorations/about-story/BRIEF.md. Every chapter reads completely with
// motion off; the motion only adds depth and pacing.

/** Pinned chapters need a wide and tall enough screen; elsewhere they flow. Matches about.module.css. */
const PIN_MEDIA = "(min-width: 960px) and (min-height: 700px)";

type Print = { src: string; className: string; width: number; height: number };

const PRINTS: Print[] = [
  {
    src: "/images/marketplace/portrait-braids.webp",
    className: styles.printFar!,
    width: 900,
    height: 1200,
  },
  {
    src: "/images/marketplace/cat-makeup.webp",
    className: styles.printMid!,
    width: 900,
    height: 1205,
  },
  {
    src: "/images/marketplace/p-perfume.webp",
    className: styles.printNear!,
    width: 900,
    height: 1200,
  },
];

/** Title chapter: the shop's own photographs as prints at three depths. On scroll they
 * separate at different rates; on a fine pointer they lean with the visitor. The copy
 * never moves. */
export function Hero({ headline, intro }: { headline: string; intro: string }) {
  const ref = useRef<HTMLElement>(null);
  useScrollProgress(ref, { mode: "exit" });
  usePointerDepth(ref);
  return (
    <section ref={ref} className={styles.hero} aria-labelledby="about-title">
      <div className={styles.heroCopy}>
        <h1 id="about-title" className={styles.kicker}>
          About BeautyBOX
        </h1>
        <p className={styles.display}>{headline}</p>
        <p className={styles.heroIntro}>{intro}</p>
        <Link href="/shop" className={styles.cta}>
          Explore the shop
        </Link>
      </div>
      <div className={styles.prints} aria-hidden="true">
        {PRINTS.map((p, i) => (
          <img
            key={p.src}
            className={styles.print + " " + p.className}
            src={p.src}
            {...responsiveImage(p.src, "(min-width: 960px) 30vw, 45vw")}
            width={p.width}
            height={p.height}
            alt=""
            fetchPriority={i === 0 ? "high" : undefined}
            decoding="async"
          />
        ))}
      </div>
    </section>
  );
}

export type ShelfDept = {
  label: string;
  href: string;
  img: string;
  tint: string;
  types: string[];
};

/** Range chapter: the departments travel sideways while the page scrolls down (wide
 * screens). On phones, with reduced motion or without script, it is a native swipe rail. */
export function Shelves({
  heading,
  body,
  depts,
}: {
  heading: string;
  body: string;
  depts: ShelfDept[];
}) {
  const ref = useRef<HTMLElement>(null);
  const track = useRef<HTMLUListElement>(null);
  useScrollProgress(ref, { mode: "pinned", media: PIN_MEDIA });

  // The sideways travel is the track's overflow; the chapter is that much taller.
  useEffect(() => {
    const el = ref.current;
    const list = track.current;
    if (!el || !list) return;
    const measure = () => {
      const stage = list.parentElement;
      const travel = stage
        ? Math.max(0, list.scrollWidth - stage.clientWidth)
        : 0;
      el.style.setProperty("--travel", String(travel));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(list);
    return () => ro.disconnect();
  }, []);

  // Keyboard focus on a department off to the side scrolls the page to the point where
  // the rail shows it.
  const onFocus = (e: React.FocusEvent<HTMLElement>) => {
    const el = ref.current;
    const list = track.current;
    const item = (e.target as HTMLElement).closest("li");
    if (!el || !list || !item || el.dataset.live !== "pinned") return;
    const travel = Number(el.style.getPropertyValue("--travel")) || 0;
    if (!travel) return;
    const stage = list.parentElement!;
    const want = Math.min(
      1,
      Math.max(
        0,
        (item.offsetLeft + item.offsetWidth - stage.clientWidth * 0.85) /
          travel,
      ),
    );
    const now = progressFor(el, "pinned", headerBottom());
    if (Math.abs(want - now) < 0.02) return;
    const stick = headerBottom();
    const top = el.getBoundingClientRect().top + window.scrollY - stick;
    window.scrollTo({
      top: top + want * (el.offsetHeight - (window.innerHeight - stick)),
      behavior: "instant",
    });
  };

  return (
    <section
      ref={ref}
      className={styles.shelves}
      aria-labelledby="about-shelves"
      onFocus={onFocus}
    >
      <div className={styles.shelvesStage}>
        <div className={styles.shelvesHead}>
          <h2 id="about-shelves" className={styles.h2}>
            {heading}
          </h2>
          <p className={styles.lede}>{body}</p>
        </div>
        <div className={styles.railWindow}>
          <ul ref={track} className={styles.rail}>
            {depts.map((d) => (
              <li key={d.href} className={styles.dept}>
                <Link href={d.href} className={styles.deptLink}>
                  <span className={styles.deptPhoto + " " + d.tint}>
                    <img
                      src={d.img}
                      {...responsiveImage(
                        d.img,
                        "(min-width: 960px) 22vw, 60vw",
                      )}
                      alt=""
                      loading="lazy"
                      decoding="async"
                    />
                  </span>
                  <span className={styles.deptName}>{d.label}</span>
                  {d.types.length ? (
                    <span className={styles.deptTypes}>
                      {d.types.join(", ")}
                    </span>
                  ) : null}
                  <span className={styles.deptGo}>
                    Shop {d.label.toLowerCase()}{" "}
                    <span aria-hidden="true">→</span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}

export type Step = { word: string; title: string; body: string };

function StepItem({ step }: { step: Step }) {
  const ref = useRef<HTMLLIElement>(null);
  useScrollProgress(ref, { mode: "enter" });
  return (
    <li ref={ref} className={styles.step}>
      <span className={styles.stepWord} aria-hidden="true">
        {step.word}
      </span>
      <h3 className={styles.stepTitle}>{step.title}</h3>
      <p className={styles.stepBody}>{step.body}</p>
    </li>
  );
}

/** Substance chapter: three steps, each word wiped in by the scroll. */
export function Steps({ heading, steps }: { heading: string; steps: Step[] }) {
  return (
    <section className={styles.steps} aria-labelledby="about-steps">
      <div className={styles.wrap}>
        <h2 id="about-steps" className={styles.h2}>
          {heading}
        </h2>
        <ol className={styles.stepList}>
          {steps.map((s) => (
            <StepItem key={s.word} step={s} />
          ))}
        </ol>
      </div>
    </section>
  );
}

// Ring geometry, in viewBox units: 13.5 per kilometre, so the 20 km band edge sits at 270.
const C = 320;
const K = 13.5;
const OUTER = 300;
const radius = (km: number) =>
  km <= 20 ? km * K : Math.min(OUTER + 14, 270 + (km - 20) * 6);
const annulus = (r0: number, r1: number) =>
  `M ${C - r1} ${C} a ${r1} ${r1} 0 1 0 ${r1 * 2} 0 a ${r1} ${r1} 0 1 0 ${-r1 * 2} 0 Z` +
  (r0 > 0
    ? ` M ${C - r0} ${C} a ${r0} ${r0} 0 1 0 ${r0 * 2} 0 a ${r0} ${r0} 0 1 0 ${-r0 * 2} 0 Z`
    : "");

const PAID = DELIVERY_BANDS.filter((b) => !b.staffReview);
const KM_MAX = 25;

function describe(km: number) {
  const hit = bandForDistanceKm(km);
  const dist = km.toLocaleString("en-US") + " km";
  if (!hit || hit.band.staffReview)
    return {
      dist,
      fee: "Our team sets the fee",
      band: "over 20 km",
      review: true,
    };
  return {
    dist,
    fee: rwf(hit.feeRwf),
    band: hit.band.label + " band",
    review: false,
  };
}

/** The peak: delivery fees spread out from the shop in rings, one per real distance band
 * (the same table checkout uses), and the visitor drags their pin onto them. */
export function Rings({ shopLabel }: { shopLabel: string }) {
  const ref = useRef<HTMLElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const dragging = useRef(false);
  const [km, setKm] = useState(5);
  const sliderId = useId();
  useScrollProgress(ref, {
    mode: "pinned",
    media: PIN_MEDIA,
    narrowMode: "enter",
  });
  const hit = bandForDistanceKm(km);
  const selected = hit ? DELIVERY_BANDS.indexOf(hit.band) : -1;
  const info = describe(km);

  const fromPointer = (e: ReactPointerEvent<SVGSVGElement>) => {
    const el = svg.current;
    const m = el?.getScreenCTM();
    if (!el || !m) return;
    const pt = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
    const d = Math.hypot(pt.x - C, pt.y - C);
    const next = d <= 270 ? d / K : 20 + (d - 270) / 6;
    setKm(Math.min(KM_MAX, Math.max(0.5, Math.round(next * 2) / 2)));
  };

  const youR = radius(km);
  return (
    <section ref={ref} className={styles.rings} aria-labelledby="about-rings">
      <div className={styles.ringsStage}>
        <div className={styles.ringsCopy}>
          <h2 id="about-rings" className={styles.h2}>
            Delivered from our shop
          </h2>
          <p className={styles.lede}>
            Every order leaves our shop at {shopLabel}. The fee depends on how
            far your pin is from the shop, in a straight line, and you see it
            before you pay.
          </p>
          <div className={styles.finder}>
            <label htmlFor={sliderId} className={styles.finderLabel}>
              How far is your pin from our shop?
            </label>
            <input
              id={sliderId}
              className={styles.slider}
              type="range"
              min={0.5}
              max={KM_MAX}
              step={0.5}
              value={km}
              aria-valuetext={`${info.dist}: ${info.fee}`}
              onChange={(e) => setKm(Number(e.target.value))}
            />
            <p className={styles.readout}>
              <span className={styles.readoutDist}>
                {info.dist} from our shop
              </span>
              <span className={styles.readoutFee}>{info.fee}</span>
              <span className={styles.readoutBand}>
                {info.review
                  ? "Over 20 km, you see the fee before you pay."
                  : info.band}
              </span>
            </p>
          </div>
          <ul
            className={styles.legend}
            aria-label="Delivery fees by distance from our shop"
          >
            {DELIVERY_BANDS.map((b, i) => (
              <li key={b.label} data-on={i === selected ? "" : undefined}>
                <span>{b.label}</span>
                <span>{b.staffReview ? "Set by our team" : rwf(b.feeRwf)}</span>
              </li>
            ))}
          </ul>
          <p className={styles.note}>
            Distances are measured on the map, not by road. Checkout works out
            the exact fee from the pin you confirm.
          </p>
        </div>
        <svg
          ref={svg}
          className={styles.ringSvg}
          viewBox="0 0 640 640"
          role="img"
          aria-label="Rings of delivery fees around our shop"
          onPointerDown={(e) => {
            dragging.current = true;
            e.currentTarget.setPointerCapture(e.pointerId);
            fromPointer(e);
          }}
          onPointerMove={(e) => {
            if (dragging.current) fromPointer(e);
          }}
          onPointerUp={() => (dragging.current = false)}
          onPointerCancel={() => (dragging.current = false)}
        >
          <g className={styles.ring} data-step={PAID.length}>
            <path
              className={styles.band}
              d={annulus(270, OUTER)}
              data-on={selected === PAID.length ? "" : undefined}
            />
            <circle className={styles.edgeOuter} cx={C} cy={C} r={OUTER} />
            <text className={styles.kmLabel} x={C + 8} y={C - OUTER - 8}>
              Over 20 km
            </text>
          </g>
          {PAID.map((b, i) => {
            const r0 = radius(b.km.min);
            const r1 = radius(b.km.max ?? 20);
            return (
              <g
                key={b.label}
                className={styles.ring}
                data-step={i}
                data-minor={(b.km.max ?? 20) < 8 ? "" : undefined}
              >
                <path
                  className={styles.band}
                  d={annulus(r0, r1)}
                  data-on={i === selected ? "" : undefined}
                />
                <circle className={styles.edge} cx={C} cy={C} r={r1} />
                <text className={styles.kmLabel} x={C + 6} y={C - r1 + 13}>
                  {(b.km.max ?? 20) + " km"}
                </text>
                <text className={styles.feeLabel} x={C} y={C + r1 - 7}>
                  {b.feeRwf.toLocaleString("en-US")}
                </text>
              </g>
            );
          })}
          <circle className={styles.shop} cx={C} cy={C} r={7} />
          <text className={styles.shopLabel} x={C - 12} y={C + 4}>
            BeautyBOX
          </text>
          <g className={styles.you} transform={`translate(${youR} 0)`}>
            <line x1={C} y1={C - 16} x2={C} y2={C + 16} />
            <circle cx={C} cy={C} r={8} />
            <text x={C} y={C + 34}>
              Your pin
            </text>
          </g>
        </svg>
      </div>
    </section>
  );
}
