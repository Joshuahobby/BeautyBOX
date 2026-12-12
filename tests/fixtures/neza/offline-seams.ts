import type { HelpAnswer, Locale, Topic } from "../../../src/modules/neza/turn";

// The three places the production turn pipeline touches a database or the clock, replaced
// for the offline run (plan task 7). Nothing here decides a shopper-facing outcome.
//
//   catalogue shelf   -> offline-shelf.ts (frozen synthetic shelf)
//   help facts        -> answerTopics below, which delegates to the evaluator's frozen scenario
//   metrics counters  -> recordMetric below, which only remembers that it was called
//
// State lives on globalThis so the evaluator and the loader-hook stubs share one copy even
// if a loader gives the same file two module instances.

type HelpImpl = (topics: Topic[], locale: Locale) => Promise<HelpAnswer[]>;
type Seams = { help: HelpImpl | null; metrics: unknown[]; shelfWalks: number };

const KEY = "__nezaOfflineSeams";
const holder = globalThis as unknown as Record<string, Seams | undefined>;
export const seams: Seams = (holder[KEY] ??= {
  help: null,
  metrics: [],
  shelfWalks: 0,
});

export async function answerTopics(
  topics: Topic[],
  locale: Locale,
): Promise<HelpAnswer[]> {
  if (!seams.help) throw new Error("The offline help seam is not installed.");
  return seams.help(topics, locale);
}

export async function recordMetric(event: unknown): Promise<void> {
  seams.metrics.push(event);
}
