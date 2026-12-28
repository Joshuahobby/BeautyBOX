"use client";

import { useEffect, useState } from "react";
import {
  BOXES,
  BUDGETS,
  BUILD_IDS,
  BUILD_MAX,
  EXAMPLES,
  FEST,
  GUIDES,
} from "@/content/marketplace";
import { firstVariant, offerPrice, rwf, type CampaignState, type MarketItem } from "@/lib/marketplace";
import theme from "@/components/market/theme.module.css";
import { pickVisibleOriginRect } from "@/lib/bag-drop";
import { filterAvailableDropItems, useCartAdd } from "./cart";
import { ProductTile } from "./ProductTile";
import styles from "./home.module.css";

const variantIds = (list: MarketItem[]) =>
  list.map((p) => firstVariant(p)?.id).filter((x): x is string => Boolean(x));

/** The gift shop: season band, ready-made boxes, the box builder and gift guides. Boxes,
 * the builder and "full look" add each product at its own price (its offer price when it has
 * one); the cart applies a bundle when a complete set is in it (DR-075). */
export function Gifts({
  items,
  state,
  guide,
  setGuide,
  budget,
  setBudget,
  exampleTick,
  hasBundles,
}: {
  hasBundles: boolean;
  items: MarketItem[];
  state: CampaignState;
  guide: string;
  setGuide: (id: string) => void;
  budget: number;
  setBudget: (b: number) => void;
  exampleTick: number;
}) {
  const byId = (id: string) => items.find((i) => i.id === id);
  const listOf = (ids: string[]) => ids.map(byId).filter((x): x is MarketItem => Boolean(x));
  const hasBoxes = BOXES.some((b) => listOf(b.ids).length === b.ids.length);
  const hasGuides = GUIDES.some((g) => listOf(g.ids).length > 0);
  if (!items.length) return null;
  return (
    <section id="mk-gifts" className={styles.section} aria-labelledby="mk-gifts-t">
      <div className={styles.giftBand}>
        <div className={styles.giftTxt}>
          <p className={styles.kicker}>
            {state.id === "new-year" ? "New Year gifts" : state.inSeason ? "Christmas gifts" : "Gifts"}
          </p>
          <h2 id="mk-gifts-t" className={styles.giftTitle}>
            {state.inSeason ? "The Season to Glow" : "Gifts they’ll actually use"}
          </h2>
          <p className={styles.giftLead}>
            {hasBoxes
              ? "For the friend who always has lip gloss in their bag. Choose a ready-made set or fill a box with their favourites."
              : "Think of the things they reach for every morning. Pick a budget and build a box around them."}
          </p>
          <nav aria-label="Gift shop" className={styles.giftNav}>
            {hasBoxes ? <a href="#mk-boxes">Gift boxes</a> : null}
            <a href="#mk-build">Build your own</a>
            {hasGuides ? <a href="#mk-guides">Gift guides</a> : hasBundles && <a href="#mk-bundles">Bundle &amp; save</a>}
          </nav>
        </div>
        <img
          className={styles.giftHeroImg}
          src={FEST.gift}
          alt="Burgundy gift box with a gold ribbon, filled with skincare and a lip gloss"
          width={700}
          height={394}
          loading="lazy"
        />
      </div>
      {hasBoxes ? <Boxes listOf={listOf} state={state} /> : null}
      <Builder items={items} state={state} listOf={listOf} budget={budget} setBudget={setBudget} exampleTick={exampleTick} />
      {hasGuides ? <Guides items={items} state={state} listOf={listOf} guide={guide} setGuide={setGuide} /> : null}
    </section>
  );
}

function Boxes({ listOf, state }: { listOf: (ids: string[]) => MarketItem[]; state: CampaignState }) {
  const { add, action, busy, error } = useCartAdd();
  const [done, setDone] = useState<string | null>(null);
  return (
    <div id="mk-boxes" className={styles.giftBlock}>
      <div className={styles.headGap}>
        <h3 className={styles.h3}>BeautyBOX gift boxes</h3>
        <p className={styles.sub}>See what’s inside each set and what it costs.</p>
      </div>
      <div className={styles.grid4}>
        {BOXES.map((b) => {
          const list = listOf(b.ids);
          if (list.length !== b.ids.length) return null;
          // The plain total at today's prices, offer prices included, as the cart charges it.
          const total = list.reduce((a, p) => a + offerPrice(state, p), 0);
          const isDone = done === b.id;
          return (
            <article key={b.id} className={styles.boxCard}>
              <img className={styles.boxImg} src={b.img} alt={b.alt} width={400} height={400} loading="lazy" />
              <div className={styles.boxBody}>
                <span className={styles.boxRange}>{list.length} products</span>
                <h4 className={styles.boxTitle}>{b.name}</h4>
                <p className={styles.boxInside}>Inside: {list.map((p) => p.name).join(" · ")}</p>
                <span className={styles.boxPrice + " tabular"}>{rwf(total)}</span>
                <button
                  type="button"
                  className={styles.boxBtn + (isDone ? " " + styles.boxBtnDone : "")}
                  aria-label={action(variantIds(list), isDone ? "Added to cart" : "Add gift box") + ": " + b.name + ", " + rwf(total)}
                  disabled={busy}
                  onClick={async (event) => {
                    const card = event.currentTarget.closest("article");
                    const originRect = pickVisibleOriginRect(
                      card?.querySelector("img"),
                      event.currentTarget,
                    );
                    const dropItems = filterAvailableDropItems(
                      list,
                      (p) => firstVariant(p)?.id,
                      (p) => ({
                        title: p.name, detail: firstVariant(p)?.label, swatchHex: firstVariant(p)?.hex,
                        imageUrl: p.img ?? b.img ?? null, originEl: card?.querySelector("img"),
                        originRect,
                      }),
                    );
                    if (await add(variantIds(list), b.name, dropItems, event.currentTarget)) {
                      setDone(b.id);
                      window.setTimeout(() => setDone(null), 1800);
                    }
                  }}
                >
                  {action(variantIds(list), isDone ? "✓ Added to cart" : "Add gift box")}
                </button>
              </div>
            </article>
          );
        })}
      </div>
      {error ? (
        <p role="alert" className={styles.cardError}>
          {error}
        </p>
      ) : null}
    </div>
  );
}

function Builder({
  items,
  state,
  listOf,
  budget,
  setBudget,
  exampleTick,
}: {
  items: MarketItem[];
  state: CampaignState;
  listOf: (ids: string[]) => MarketItem[];
  budget: number;
  setBudget: (b: number) => void;
  exampleTick: number;
}) {
  const { add, action, busy, error } = useCartAdd();
  const [build, setBuild] = useState<string[]>([]);
  const [done, setDone] = useState(false);
  const [allPicks, setAllPicks] = useState(false);
  const seededPicks = listOf(BUILD_IDS);
  const picks = seededPicks.length > 0 ? seededPicks : items.slice(0, 20);
  const exampleFor = (targetBudget: number): string[] => {
    const preset = listOf(EXAMPLES[targetBudget] ?? []);
    if (preset.length > 0) return preset.map((p) => p.id);
    const chosen: string[] = [];
    let spent = 0;
    for (const p of picks) {
      if (chosen.length >= 4) break;
      const price = offerPrice(state, p);
      if (spent + price <= targetBudget) {
        chosen.push(p.id);
        spent += price;
      }
    }
    return chosen;
  };
  // "What RWF 50,000 gets you" from the Gifts menu fills the box with the example.
  useEffect(() => {
    if (!exampleTick) return;
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (cancelled) return;
      setBuild(exampleFor(budget));
      setDone(false);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exampleTick]);
  const inBox = listOf(build);
  const total = inBox.reduce((a, p) => a + offerPrice(state, p), 0);
  const full = build.length >= BUILD_MAX;
  const over = total > budget;
  const pct = Math.min(100, Math.round((total / budget) * 100));
  const msg = done
    ? "✓ Your BeautyBOX is in the cart."
    : (!build.length
        ? "Choose your first product."
        : over
          ? rwf(total - budget) + " over your budget"
          : rwf(budget - total) + " left to spend") + (full ? " · Box full" : "");
  const countText = build.length + " of " + BUILD_MAX + " products";
  void items;
  return (
    <div id="mk-build" className={styles.giftBlockL}>
      <div className={styles.headGap}>
        <div className={styles.stack6}>
          <h3 className={styles.h3}>Build your own BeautyBOX</h3>
          <p className={styles.sub}>Pick a budget, then fill the box with up to 6 products.</p>
        </div>
        <div role="group" aria-label="Budget" className={styles.budgets}>
          {BUDGETS.map((v) => (
            <button
              key={v}
              type="button"
              aria-pressed={budget === v}
              onClick={() => {
                setBudget(v);
                setDone(false);
              }}
            >
              {rwf(v)}
            </button>
          ))}
        </div>
      </div>
      <div className={styles.build}>
        <div className={styles.buildLeft}>
          <div className={styles.pickGrid + (allPicks ? "" : " " + styles.picksCollapsed)}>
            {picks.map((p) => {
              const on = build.includes(p.id);
              return (
                <button
                  key={p.id}
                  type="button"
                  className={styles.pick}
                  aria-pressed={on}
                  disabled={full && !on}
                  onClick={() => {
                    setDone(false);
                    setBuild((b) => (b.includes(p.id) ? b.filter((x) => x !== p.id) : b.length >= BUILD_MAX ? b : [...b, p.id]));
                  }}
                >
                  {p.img ? <img src={p.img} alt="" width={50} height={50} loading="lazy" className={theme[p.tint]} /> : null}
                  <span className={styles.pickText}>
                    <span>{p.name}</span>
                    <span>{rwf(offerPrice(state, p))}</span>
                  </span>
                  <span className={styles.mark} aria-hidden="true">
                    {on ? "✓" : "+"}
                  </span>
                </button>
              );
            })}
          </div>
          {picks.length > 8 ? (
            <button type="button" className={styles.outlineBtn + " " + styles.xsOnly + " " + styles.center} onClick={() => setAllPicks(!allPicks)}>
              {allPicks ? "Show fewer products" : "Show all " + picks.length + " products"}
            </button>
          ) : null}
          {build.length ? (
            <div className={styles.xsOnly + " " + styles.buildBar}>
              <span role="status">
                <strong>{rwf(total)}</strong>
                <br />
                <span>{countText}</span>
              </span>
              <a href="#mk-build-box" className={styles.goldBtn}>
                See your box ↓
              </a>
            </div>
          ) : null}
        </div>
        <div id="mk-build-box" className={styles.buildBox}>
          <div className={styles.buildBoxHead}>
            <span>Your BeautyBOX</span>
            <span>{countText}</span>
          </div>
          <ul aria-label="In your box" className={styles.slots}>
            {Array.from({ length: BUILD_MAX }, (_, i) => {
              const p = inBox[i];
              return p ? (
                <li key={i} className={styles.slot + " " + styles.slotFilled + " " + theme[p.tint]}>
                  {p.img ? <img src={p.img} alt={p.name} width={120} height={120} /> : null}
                  <button
                    type="button"
                    aria-label={"Remove " + p.name}
                    onClick={() => {
                      setDone(false);
                      setBuild((b) => b.filter((x) => x !== p.id));
                    }}
                  >
                    ✕
                  </button>
                </li>
              ) : (
                <li key={i} className={styles.slot}>
                  <span aria-hidden="true">+</span>
                </li>
              );
            })}
          </ul>
          <div className={styles.stack6}>
            <div className={styles.budgetRow}>
              <span>Budget {rwf(budget)}</span>
              <strong className="tabular">{rwf(total)}</strong>
            </div>
            <div role="progressbar" aria-label="Budget used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
              <svg className={styles.bar} viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true">
                <rect x="0" y="0" width="100" height="8" fill="rgba(255,255,255,0.18)" />
                <rect x="0" y="0" width={pct} height="8" fill={over ? "#F28C7C" : "#E8D3A8"} />
              </svg>
            </div>
            <span role="status" className={styles.buildMsg + (over ? " " + styles.buildMsgOver : "")}>
              {msg}
            </span>
          </div>
          <button
            type="button"
            className={styles.buildAdd + (build.length ? " " + styles.buildAddOn : "")}
            aria-disabled={build.length ? "false" : "true"}
            disabled={busy}
            onClick={async (event) => {
              if (!build.length) return;
              const originRect = pickVisibleOriginRect(
                document.getElementById("mk-build-box"),
                event.currentTarget,
              );
              const dropItems = filterAvailableDropItems(
                inBox,
                (p) => firstVariant(p)?.id,
                (p) => ({
                  title: p.name, detail: firstVariant(p)?.label, swatchHex: firstVariant(p)?.hex,
                  imageUrl: p.img ?? null, originEl: document.getElementById("mk-build-box"),
                  originRect,
                }),
              );
              if (await add(variantIds(inBox), "Your BeautyBOX", dropItems, event.currentTarget)) {
                setBuild([]);
                setDone(true);
              }
            }}
          >
            {build.length ? action(variantIds(inBox),"Add my BeautyBOX to cart · " + rwf(total)) : "Add products to your box"}
          </button>
          {error ? (
            <p role="alert" className={styles.trackErr}>
              {error}
            </p>
          ) : null}
          <div className={styles.buildLinks}>
            <button
              type="button"
              onClick={() => {
                setBuild(exampleFor(budget));
                setDone(false);
              }}
            >
              What {rwf(budget)} gets you
            </button>
            <button
              type="button"
              onClick={() => {
                setBuild([]);
                setDone(false);
              }}
            >
              Empty the box
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function Guides({
  state,
  listOf,
  guide,
  setGuide,
}: {
  items: MarketItem[];
  state: CampaignState;
  listOf: (ids: string[]) => MarketItem[];
  guide: string;
  setGuide: (id: string) => void;
}) {
  const { add, action, busy, error } = useCartAdd();
  const [all, setAll] = useState(false);
  const [added, setAdded] = useState<string | null>(null);
  const g = GUIDES.find((x) => x.id === guide) ?? GUIDES[0]!;
  const list = listOf(g.ids);
  const lookTotal = list.reduce((a, p) => a + offerPrice(state, p), 0);
  return (
    <div id="mk-guides" className={styles.giftBlockL}>
      <h3 className={styles.h3}>Gift guides</h3>
      <label className={styles.guideSelect}>
        Choose a guide
        <select value={g.id} aria-controls="mk-guide-panel" onChange={(e) => setGuide(e.target.value)}>
          {GUIDES.map((x) => (
            <option key={x.id} value={x.id}>
              {x.label}
            </option>
          ))}
        </select>
      </label>
      <div role="tablist" aria-label="Gift guides" className={styles.chips}>
        {GUIDES.map((x) => (
          <button
            key={x.id}
            type="button"
            role="tab"
            className={styles.chip}
            aria-selected={x.id === g.id}
            aria-controls="mk-guide-panel"
            onClick={() => setGuide(x.id)}
          >
            {x.label}
          </button>
        ))}
      </div>
      <div id="mk-guide-panel" role="tabpanel" aria-label={g.label} className={styles.guidePanel}>
        <div className={styles.headGap}>
          <div className={styles.stack6}>
            <p className={styles.guideTitle}>{g.title}</p>
            <p className={styles.guideBody}>{g.body}</p>
          </div>
          {g.look ? (
            <div className={styles.look}>
              <button
                type="button"
                disabled={busy}
                onClick={async (event) => {
                  const originRect = pickVisibleOriginRect(event.currentTarget);
                  const dropItems = filterAvailableDropItems(
                    list,
                    (p) => firstVariant(p)?.id,
                    (p) => ({
                      title: p.name, detail: firstVariant(p)?.label, swatchHex: firstVariant(p)?.hex,
                      imageUrl: p.img ?? null,
                      originRect,
                    }),
                  );
                  if (await add(variantIds(list), g.label, dropItems, event.currentTarget)) {
                    setAdded(g.id);
                    window.setTimeout(() => setAdded(null), 1800);
                  }
                }}
              >
                {action(variantIds(list), added === g.id ? "✓ Added to cart" : "Add the full look · " + rwf(lookTotal))}
              </button>
              {error && <p role="alert" className={styles.trackErr}>{error}</p>}
                <span>Shade products go in their first shade.</span>
            </div>
          ) : null}
        </div>
        <ul className={styles.cardGrid + " " + styles.guideGrid + (all ? " " + styles.all : "")} aria-label={g.label}>
          {list.map((p) => (
            <li key={p.id}>
              <ProductTile item={p} state={state} />
            </li>
          ))}
        </ul>
        <div className={styles.xsOnly + " " + styles.guideMore}>
          <button type="button" className={styles.outlineBtn} onClick={() => setAll(!all)}>
            {all ? "Show fewer" : "Show all " + list.length + " in this guide"}
          </button>
        </div>
      </div>
    </div>
  );
}
