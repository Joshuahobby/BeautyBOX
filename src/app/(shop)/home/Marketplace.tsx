"use client";

import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { BUDGETS, FAQS, GUIDES, POW, type CollectionId } from "@/content/marketplace";
import { campaignState, type MarketBundle, type MarketItem } from "@/lib/marketplace";
import { Gifts } from "./Gifts";
import { Hero } from "./Hero";
import { BudgetRail, Braids, Brands, Bundles, Collections, Faq, FeeBand, Help, Local } from "./Sections";
import { Categories, Deals, Shelf, SHELF_START, type ShelfState } from "./Shelf";
import styles from "./home.module.css";

/** Ticks every 30 s so the offer countdown stays current (the design's clock). Starts from
 * the server's time so the first render matches the server HTML. */
function useNow(initial: number) {
  const [now, setNow] = useState(initial);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

const VIEWS: Record<string, Partial<ShelfState>> = {
  new: { tab: "new" },
  best: { tab: "best" },
  local: { fLocal: true, showAll: true },
  men: { coll: "men", showAll: true },
  pro: { coll: "pro", showAll: true },
  under: { fUnder: true, sort: "low", showAll: true },
};

/** The marketplace homepage of the 28 November 2026 design (DR-070). Links from the header
 * menus ("/?view=new#mk-shelf", "/?guide=him#mk-guides", "/?build=50000#mk-build",
 * "/?faq=returns#mk-faq") set the matching shelf view, guide, budget or open question. */
export function Marketplace({ items, bundles, nowMs }: { items: MarketItem[]; bundles: MarketBundle[]; nowMs: number }) {
  const now = useNow(nowMs);
  const state = campaignState(now);
  const deals = items.filter((item) => item.offerPct > 0 && item.id !== POW);
  const params = useSearchParams();
  const [shelf, setShelfState] = useState<ShelfState>(SHELF_START);
  const [guide, setGuide] = useState(GUIDES[0]!.id);
  const [budget, setBudget] = useState(50000);
  const [exampleTick, setExampleTick] = useState(0);
  const [faq, setFaq] = useState(0);
  const setShelf = (next: Partial<ShelfState>) => setShelfState((s) => ({ ...s, ...next }));
  const view = (next: Partial<ShelfState>) => setShelfState({ ...SHELF_START, ...next });

  const query = params.toString();
  useEffect(() => {
    const p = new URLSearchParams(query);
    const v = p.get("view");
    const g = p.get("guide");
    const b = Number(p.get("build"));
    const f = p.get("faq");
    // Deferred so the state change is not made synchronously inside the effect.
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (cancelled) return;
      if (v && VIEWS[v]) setShelfState({ ...SHELF_START, ...VIEWS[v] });
      if (g && GUIDES.some((x) => x.id === g)) setGuide(g);
      if (b && BUDGETS.includes(b)) {
        setBudget(b);
        setExampleTick((t) => t + 1);
      }
      if (f === "returns") setFaq(FAQS.findIndex((x) => x.q.startsWith("Can I return")));
    });
    return () => {
      cancelled = true;
    };
  }, [query]);

  return (
    <div className={styles.root}>
      <Hero items={items} state={state} hasDeals={deals.length > 0} bundle={bundles[0]} />
      <Categories items={items} />
      <Deals items={deals} state={state} nowMs={now} />
      <Shelf items={items} state={state} shelf={shelf} setShelf={setShelf} />
      <Gifts
        items={items}
        state={state}
        hasBundles={bundles.length > 0}
        guide={guide}
        setGuide={setGuide}
        budget={budget}
        setBudget={setBudget}
        exampleTick={exampleTick}
      />
      <Bundles items={items} bundles={bundles} state={state} />
      <Collections items={items} onPick={(c: CollectionId) => view({ coll: c, showAll: true })} />
      <FeeBand />
      <BudgetRail items={items} state={state} onSeeAll={() => view({ fUnder: true, sort: "low", showAll: true })} />
      <Braids items={items} />
      <Local items={items} state={state} onShop={() => view({ fLocal: true, showAll: true })} />
      <Brands items={items} />
      <Help />
      <Faq open={faq} setOpen={setFaq} />
    </div>
  );
}
