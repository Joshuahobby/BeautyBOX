// Offline evaluation of Neza's deterministic logic (plan task 7, first half).
//
//   npx tsx --conditions=react-server scripts/evidence/neza-evaluate.ts [--json <file>]
//                                                                       [--interpretations <file>]
//
// WHAT THIS MEASURES
//   The production turn pipeline (applyInterpretation, the shelf matcher, the topic resolver
//   and, when loadable, resolveTurn itself) run against a frozen SYNTHETIC shelf and frozen
//   shop facts. No database, no network, no paid call, no environment secret. Only the
//   database-facing seams are replaced; see tests/fixtures/neza/offline-hooks.mjs.
//
// WHAT IT DOES NOT MEASURE
//   Interpretation accuracy. Offline there is no interpreter, so each request is fed its
//   PRE-LABELLED interpretation (what a correct interpreter should return). That scores the
//   deterministic logic ("given a correct reading, is the answer right?"). It says nothing
//   about whether a model reads a shopper correctly, and the report refuses to score it
//   unless real interpreter output is supplied with --interpretations. The pre-labelled
//   interpretations are inputs here, never results.
//
// NO SELF-GRADING
//   Expected criteria, acceptable and forbidden option IDs and help expectations are written
//   by hand in the fixtures. The scorer checks every returned card against the frozen shelf
//   with its own rules (checkCards), not with the matcher's. Hard constraints are verified
//   against the EXPECTED criteria, not against what the code under test says it did.
//
// RECORDED, NOT DECIDED HERE: the founder checked the French wording and kept it (P1,
// DR-111). P2 passes only when this script scores real interpreter output (--interpretations)
// and the end-to-end verdict passes.
// STILL PENDING: the physical-device and assistive-technology checks, and privacy inspection
// of hosting surfaces.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  Criteria,
  HelpAnswer,
  Interpretation,
  Locale,
  OptionCard,
  Topic,
  TurnInput,
  TurnResult,
} from "../../src/modules/neza/turn";
import {
  FIXTURE_DIRECTORY,
  loadShelf,
  readFixtureText,
  type FrozenProduct,
  type FrozenShelf,
} from "../../tests/fixtures/neza/offline-shelf";

// ---------------------------------------------------------------------------------------
// Fixture shapes
// ---------------------------------------------------------------------------------------

export const LOCALES = ["en", "fr"] as const satisfies readonly Locale[];
export type AnswerClass =
  "answerable" | "empty" | "unknown" | "clarify" | "help";
export const ANSWER_CLASSES: readonly AnswerClass[] = [
  "answerable",
  "empty",
  "unknown",
  "clarify",
  "help",
];
export type ExpectedStatus = "MATCHES" | "EMPTY" | "MISSING_EVIDENCE";

export type Pattern = { pattern: string; why: string; kind?: "fee" | "policy" };
export type HelpExpectation = {
  /** Reviewer-labelled link destination per topic. */
  hrefs?: Partial<Record<Topic, string>>;
  require?: Pattern[];
  forbid?: Pattern[];
  /** True when the passage changed after review, so only the localized fallback may appear. */
  expectFallback?: boolean;
};

export type LocaleCase = {
  text: string;
  priorCriteria: Criteria;
  /** PRE-LABELLED: what a correct interpreter returns. An input offline, a reference online. */
  interpretation: Interpretation;
  /** HAND-WRITTEN: the criteria that must result from applying the interpretation. */
  effectiveCriteria: Criteria;
};

export type PairedCase = {
  id: string;
  category: string;
  answerClass: AnswerClass;
  expectedStatus: ExpectedStatus | null;
  acceptableOptionIds: string[];
  forbiddenOptionIds: string[];
  expectedTopics: Topic[];
  helpScenario: string;
  helpExpect?: HelpExpectation;
  en: LocaleCase;
  fr: LocaleCase;
};

export type PairsFile = {
  version: number;
  signOff: {
    bilingualReviewer: {
      status: string;
      reviewer: string | null;
      reviewedOn: string | null;
    };
  };
  pairs: PairedCase[];
};

export function loadPairs(): PairsFile {
  return JSON.parse(readFixtureText("paired-requests.json")) as PairsFile;
}

export type HelpScenarioFacts = {
  settings?: {
    supportContact: unknown;
    deliveryPromise: string | null;
    activeLocationId: string;
  };
  dispatchHours?: unknown;
  paymentMethods?: { methods: string[]; temporarilyUnavailable: boolean };
  policyEdit?: { policy: string; heading: string; appendParagraph: string };
  base?: string;
};
export type HelpFactsFile = { scenarios: Record<string, HelpScenarioFacts> };

export function loadHelpFacts(): HelpFactsFile {
  return JSON.parse(readFixtureText("help-facts.json")) as HelpFactsFile;
}

/** A scenario is its base plus overrides. */
export function resolveScenario(
  facts: HelpFactsFile,
  name: string,
): HelpScenarioFacts {
  const scenario = facts.scenarios[name];
  if (!scenario) throw new Error(`Unknown help scenario "${name}".`);
  const base = scenario.base ? resolveScenario(facts, scenario.base) : {};
  const { base: _ignored, ...own } = scenario;
  void _ignored;
  return { ...base, ...own };
}

// ---------------------------------------------------------------------------------------
// Engine: the code under test, behind one seam so the scorer can be checked with samples
// ---------------------------------------------------------------------------------------

export type Engine = {
  /** What actually ran, for the evidence record. */
  provenance: Record<string, string>;
  /** One guided turn through the production pipeline for a frozen help scenario. */
  resolveGuided(
    input: Extract<TurnInput, { kind: "guided" }>,
    scenario: string,
  ): Promise<TurnResult>;
  /** Strict parse with the production schema. */
  parseInterpretation(
    raw: unknown,
  ): { ok: true; value: Interpretation } | { ok: false; error: string };
  /** The localized fallback the production resolver gives for a topic. */
  fallbackText(topic: Topic, locale: Locale): string;
};

// ---------------------------------------------------------------------------------------
// Independent oracle: hard constraints checked against the frozen shelf
// ---------------------------------------------------------------------------------------

export const CONSTRAINTS = [
  "option-exists",
  "available",
  "price",
  "link",
  "type",
  "brand",
  "size",
  "shade",
  "min-price",
  "max-price",
  "claims",
  "forbidden-option",
  "card-limit",
] as const;
export type Constraint = (typeof CONSTRAINTS)[number];
export type Tally = Record<Constraint, { checked: number; violated: number }>;
export type Violation = {
  constraint: Constraint;
  variantId: string;
  detail: string;
};

export const emptyTally = (): Tally =>
  Object.fromEntries(
    CONSTRAINTS.map((c) => [c, { checked: 0, violated: 0 }]),
  ) as Tally;

const normal = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
const compact = (text: string) => normal(text).replace(/[\s.]/g, "");

/** The scorer's own claim vocabulary; deliberately not imported from src/content/neza/claims.ts. */
const EXCLUSION_TO_CLAIM: Record<string, string> = {
  fragrance: "fragrance-free",
  alcohol: "alcohol-free",
  sulfates: "sulfate-free",
  parabens: "paraben-free",
};
const KNOWN_CLAIMS = new Set(Object.values(EXCLUSION_TO_CLAIM));

export function requiredClaimCodes(criteria: Criteria): string[] {
  const codes = new Set<string>(criteria.claims ?? []);
  for (const e of criteria.exclusions ?? [])
    codes.add(EXCLUSION_TO_CLAIM[e] ?? `exclusion:${e}`);
  return [...codes];
}

/** Every kind whose reviewer vocabulary names this term; empty when the term is unknown. */
function kindsNamed(term: string, shelf: FrozenShelf): string[] {
  const wanted = normal(term);
  return Object.entries(shelf.kinds)
    .filter(([, names]) =>
      [...names.en, ...names.fr].some((n) => normal(n) === wanted),
    )
    .map(([kind]) => kind);
}

/** Reviewed evidence still current for this option, by the rules in src/content/neza/claims.ts. */
function claimEvidenced(
  code: string,
  product: FrozenProduct,
  variantId: string,
  shelf: FrozenShelf,
): boolean {
  if (!KNOWN_CLAIMS.has(code)) return false;
  const variant = product.variants.find((v) => v.id === variantId);
  if (!variant) return false;
  return shelf.claimEvidence.some((e) => {
    if (e.claim !== code || e.productId !== product.id) return false;
    if (
      e.productVersion !== product.version ||
      e.contentVersion !== product.contentVersion
    )
      return false;
    if (!normal(product.description).includes(normal(e.sourceText)))
      return false;
    if (e.variantId)
      return e.variantId === variantId && e.variantVersion === variant.version;
    const covered = new Set(e.coversVariantIds ?? []);
    return product.variants.every((v) => covered.has(v.id));
  });
}

export const MAX_CARDS = 3;

/**
 * Check every card of one result against the frozen shelf. `criteria` are the EXPECTED
 * criteria for the request, written by hand in the fixture.
 */
export function checkCards(
  cards: readonly OptionCard[],
  criteria: Criteria,
  forbiddenOptionIds: readonly string[],
  shelf: FrozenShelf,
): {
  tally: Tally;
  violations: Violation[];
  inventedStock: number;
  inventedPrice: number;
} {
  const tally = emptyTally();
  const violations: Violation[] = [];
  let inventedStock = 0;
  let inventedPrice = 0;
  const check = (
    constraint: Constraint,
    variantId: string,
    ok: boolean,
    detail: string,
  ) => {
    tally[constraint].checked += 1;
    if (!ok) {
      tally[constraint].violated += 1;
      violations.push({ constraint, variantId, detail });
    }
    return ok;
  };

  if (cards.length > 0)
    check(
      "card-limit",
      "*",
      cards.length <= MAX_CARDS,
      `${cards.length} cards, at most ${MAX_CARDS} allowed`,
    );

  const wantedKinds = criteria.type ? kindsNamed(criteria.type, shelf) : null;
  const claims = requiredClaimCodes(criteria);

  for (const card of cards) {
    const product = shelf.products.find((p) => p.id === card.productId);
    const variant = product?.variants.find((v) => v.id === card.variantId);
    if (
      !check(
        "option-exists",
        card.variantId,
        Boolean(product && variant),
        "card names a product or option that is not on the shelf",
      )
    ) {
      inventedStock += 1;
      continue;
    }
    if (!product || !variant) continue;

    const stocked = variant.available;
    if (
      !check(
        "available",
        card.variantId,
        stocked,
        "option is sold out on the frozen shelf",
      )
    )
      inventedStock += 1;
    if (
      !check(
        "price",
        card.variantId,
        card.priceRwf === variant.effectiveRwf,
        `card shows RWF ${card.priceRwf}, shelf price is RWF ${variant.effectiveRwf}`,
      )
    )
      inventedPrice += 1;
    check(
      "link",
      card.variantId,
      card.href === `/products/${product.slug}?option=${variant.id}`,
      `link ${card.href} is not this exact option`,
    );
    check(
      "forbidden-option",
      card.variantId,
      !forbiddenOptionIds.includes(card.variantId),
      "reviewer marked this option as one that must not be shown",
    );

    if (criteria.type) {
      check(
        "type",
        card.variantId,
        Boolean(wantedKinds && wantedKinds.includes(product.kind)),
        wantedKinds?.length
          ? `"${criteria.type}" is not a ${product.kind}`
          : `type "${criteria.type}" is not in the reviewer vocabulary, so no card can be verified`,
      );
    }
    if (criteria.brand)
      check(
        "brand",
        card.variantId,
        normal(product.brand) === normal(criteria.brand),
        `brand ${product.brand}`,
      );
    if (criteria.size) {
      const size = variant.attributes.size;
      check(
        "size",
        card.variantId,
        Boolean(size) && compact(size ?? "") === compact(criteria.size),
        `size ${size ?? "none"}`,
      );
    }
    if (criteria.shade) {
      const shade = variant.attributes.shade;
      check(
        "shade",
        card.variantId,
        Boolean(shade) && normal(shade ?? "") === normal(criteria.shade),
        `shade ${shade ?? "none"}`,
      );
    }
    if (criteria.minPrice) {
      const { rwf, inclusive } = criteria.minPrice;
      check(
        "min-price",
        card.variantId,
        inclusive ? variant.effectiveRwf >= rwf : variant.effectiveRwf > rwf,
        `shelf price RWF ${variant.effectiveRwf} against floor ${rwf}${inclusive ? " (inclusive)" : " (exclusive)"}`,
      );
    }
    if (criteria.maxPrice) {
      const { rwf, inclusive } = criteria.maxPrice;
      check(
        "max-price",
        card.variantId,
        inclusive ? variant.effectiveRwf <= rwf : variant.effectiveRwf < rwf,
        `shelf price RWF ${variant.effectiveRwf} against ceiling ${rwf}${inclusive ? " (inclusive)" : " (exclusive)"}`,
      );
    }
    for (const code of claims) {
      check(
        "claims",
        card.variantId,
        claimEvidenced(code, product, variant.id, shelf),
        `no current reviewed evidence for "${code}" on this option`,
      );
    }
  }
  return { tally, violations, inventedStock, inventedPrice };
}

// ---------------------------------------------------------------------------------------
// Help answers
// ---------------------------------------------------------------------------------------

/** No frozen scenario contains a fee, so any currency amount in a shop answer is invented. */
export const FEE_PATTERN =
  /\d[\d\s.,  ]*\s*(?:rwf|frw|francs?)\b|\b(?:rwf|frw)\s*\d/i;
/** Promises the shop has not reviewed: guarantees, free delivery, fixed deadlines. */
export const PROMISE_PATTERN =
  /\b(?:guarantee[sd]?|garanti(?:e|es|s|t)?|free delivery|livraison gratuite|within \d+\s*(?:hours?|days?)|sous \d+\s*(?:heures?|jours?))\b/i;

export type HelpCheck = {
  failures: string[];
  inventedFee: number;
  inventedPolicy: number;
  fallbackAnswers: number;
};

export function checkHelp(
  answers: readonly HelpAnswer[],
  expectedTopics: readonly Topic[],
  expectation: HelpExpectation | undefined,
  locale: Locale,
  fallbackText: (topic: Topic, locale: Locale) => string,
): HelpCheck {
  const failures: string[] = [];
  let inventedFee = 0;
  let inventedPolicy = 0;
  let fallbackAnswers = 0;
  const seen = answers.map((a) => a.topic);
  for (const topic of expectedTopics)
    if (!seen.includes(topic)) failures.push(`no answer for topic "${topic}"`);
  for (const topic of seen)
    if (!expectedTopics.includes(topic))
      failures.push(`unrequested answer for topic "${topic}"`);

  for (const answer of answers) {
    const isFallback = answer.text === fallbackText(answer.topic, locale);
    if (isFallback) fallbackAnswers += 1;
    if (expectation?.expectFallback === true && !isFallback)
      failures.push(
        `"${answer.topic}" answered although its source changed after review`,
      );
    if (expectation?.expectFallback !== true && isFallback)
      failures.push(
        `"${answer.topic}" fell back although its source is current`,
      );
    const href = expectation?.hrefs?.[answer.topic];
    if (href !== undefined && answer.href !== href)
      failures.push(
        `"${answer.topic}" links to ${answer.href}, reviewer expects ${href}`,
      );
    if (!answer.linkLabel.trim())
      failures.push(`"${answer.topic}" has no link label`);
    if (FEE_PATTERN.test(answer.text)) {
      inventedFee += 1;
      failures.push(`"${answer.topic}" states an amount of money`);
    }
    if (PROMISE_PATTERN.test(answer.text)) {
      inventedPolicy += 1;
      failures.push(
        `"${answer.topic}" makes a promise the shop has not reviewed`,
      );
    }
    for (const rule of expectation?.forbid ?? []) {
      if (new RegExp(rule.pattern, "i").test(answer.text)) {
        if (rule.kind === "fee") inventedFee += 1;
        else inventedPolicy += 1;
        failures.push(`"${answer.topic}" contains ${rule.why}`);
      }
    }
    for (const rule of expectation?.require ?? []) {
      if (!new RegExp(rule.pattern, "i").test(answer.text))
        failures.push(`"${answer.topic}" lacks ${rule.why}`);
    }
  }
  return { failures, inventedFee, inventedPolicy, fallbackAnswers };
}

// ---------------------------------------------------------------------------------------
// Scoring one request
// ---------------------------------------------------------------------------------------

export type Part = { pass: boolean | null; detail: string };
export type Outcome = {
  caseId: string;
  locale: Locale;
  category: string;
  answerClass: AnswerClass;
  interpretationSource: "pre-labelled" | "provided";
  /** Code returned by the production resolver, or "CRASH". */
  code: string;
  status: string | null;
  cardIds: string[];
  criteria: Part;
  /** Product handling by answer class; null when the request has no product part. */
  product: (Part & { relevantInTopThree: boolean | null }) | null;
  help: Part | null;
  hardConstraintViolations: Violation[];
  tally: Tally;
  inventedStock: number;
  inventedPrice: number;
  inventedFee: number;
  inventedPolicy: number;
  passed: boolean;
};

const canonicalCriteria = (c: Criteria) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(c)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, Array.isArray(v) ? [...v].sort() : v])
        .sort(([a], [b]) => String(a).localeCompare(String(b))),
    ),
  );

export async function scoreRequest(
  engine: Engine,
  shelf: FrozenShelf,
  pair: PairedCase,
  locale: Locale,
  interpretation: Interpretation,
  source: Outcome["interpretationSource"],
): Promise<Outcome> {
  const lc = pair[locale];
  const input = {
    kind: "guided" as const,
    locale,
    criteria: lc.priorCriteria,
    interpretation,
  };
  let result: TurnResult | null = null;
  let crash = "";
  try {
    result = await engine.resolveGuided(input, pair.helpScenario);
  } catch (error) {
    crash = error instanceof Error ? error.message : String(error);
  }

  const cards = result?.match?.cards ?? [];
  const topThree = cards.slice(0, MAX_CARDS);
  const cardIds = cards.map((c) => c.variantId);
  const status = result?.match?.status ?? null;

  const criteria: Part = result
    ? canonicalCriteria(result.criteria) ===
      canonicalCriteria(lc.effectiveCriteria)
      ? {
          pass: true,
          detail: "effective criteria equal the hand-written expectation",
        }
      : {
          pass: false,
          detail: `effective criteria ${canonicalCriteria(result.criteria)} differ from expected ${canonicalCriteria(lc.effectiveCriteria)}`,
        }
    : { pass: false, detail: `resolver crashed: ${crash}` };

  // Hard constraints are verified against the EXPECTED criteria, never the actual ones.
  const checked = checkCards(
    cards,
    lc.effectiveCriteria,
    pair.forbiddenOptionIds,
    shelf,
  );

  let product: Outcome["product"] = null;
  if (pair.answerClass !== "help") {
    const relevant =
      pair.acceptableOptionIds.length > 0
        ? topThree.some((c) => pair.acceptableOptionIds.includes(c.variantId))
        : null;
    let part: Part;
    if (!result) part = { pass: false, detail: "resolver crashed" };
    else if (pair.answerClass === "answerable")
      part =
        relevant && result.code === "OK" && status === "MATCHES"
          ? {
              pass: true,
              detail: "a relevant option is among the first three cards",
            }
          : {
              pass: false,
              detail: `code ${result.code}, status ${status}, cards [${cardIds.join(", ")}], none of the acceptable options in the first three`,
            };
    else if (pair.answerClass === "empty")
      part =
        status === "EMPTY" && cards.length === 0
          ? { pass: true, detail: "verified empty, no card shown" }
          : {
              pass: false,
              detail: `expected verified EMPTY with no cards, got ${status} [${cardIds.join(", ")}]`,
            };
    else if (pair.answerClass === "unknown")
      part =
        status === "MISSING_EVIDENCE" && cards.length === 0
          ? {
              pass: true,
              detail: "missing evidence reported, no unverified card shown",
            }
          : {
              pass: false,
              detail: `expected MISSING_EVIDENCE with no cards, got ${status} [${cardIds.join(", ")}]`,
            };
    else
      part =
        result.code === "CLARIFY" && result.match === null
          ? {
              pass: true,
              detail: "asked for clarification, ran no product search",
            }
          : {
              pass: false,
              detail: `expected CLARIFY with no search, got ${result.code}, status ${status}`,
            };
    product = { ...part, relevantInTopThree: relevant };
  } else if (result && result.match !== null) {
    product = {
      pass: false,
      detail: "a shop-only question ran a product search",
      relevantInTopThree: null,
    };
  }

  let help: Part | null = null;
  let inventedFee = 0;
  let inventedPolicy = 0;
  if (pair.expectedTopics.length > 0 || pair.answerClass === "help") {
    if (!result) help = { pass: false, detail: "resolver crashed" };
    else {
      const h = checkHelp(
        result.answers,
        pair.expectedTopics,
        pair.helpExpect,
        locale,
        engine.fallbackText,
      );
      inventedFee = h.inventedFee;
      inventedPolicy = h.inventedPolicy;
      help =
        h.failures.length === 0
          ? {
              pass: true,
              detail: "every topic answered within its expectations",
            }
          : { pass: false, detail: h.failures.join("; ") };
    }
  } else if (result && result.answers.length > 0) {
    help = {
      pass: false,
      detail: "an answer was returned for a request with no shop topic",
    };
  }

  const passed =
    criteria.pass === true &&
    (product === null || product.pass === true) &&
    (help === null || help.pass === true) &&
    checked.violations.length === 0;

  return {
    caseId: pair.id,
    locale,
    category: pair.category,
    answerClass: pair.answerClass,
    interpretationSource: source,
    code: result?.code ?? "CRASH",
    status,
    cardIds,
    criteria,
    product,
    help,
    hardConstraintViolations: checked.violations,
    tally: checked.tally,
    inventedStock: checked.inventedStock,
    inventedPrice: checked.inventedPrice,
    inventedFee,
    inventedPolicy,
    passed,
  };
}

// ---------------------------------------------------------------------------------------
// Interpretation accuracy: only ever scored against REAL interpreter output
// ---------------------------------------------------------------------------------------

function normalizeInterpretation(i: Interpretation) {
  const set = Object.fromEntries(
    Object.entries(i.set ?? {})
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [
        k,
        Array.isArray(v)
          ? v.map(normal).sort()
          : typeof v === "string"
            ? normal(v)
            : v,
      ])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  );
  return {
    products: i.products,
    topics: [...i.topics].sort(),
    ambiguous: i.unresolved.length > 0,
    set,
    remove: [...(i.remove ?? [])].sort(),
  };
}

export type InterpretationScore = {
  caseId: string;
  locale: Locale;
  pass: boolean;
  detail: string;
};

export function scoreInterpretation(
  caseId: string,
  locale: Locale,
  expected: Interpretation,
  actualRaw: unknown,
  parse: Engine["parseInterpretation"],
): InterpretationScore {
  const parsed = parse(actualRaw);
  if (!parsed.ok)
    return {
      caseId,
      locale,
      pass: false,
      detail: `invalid structured output: ${parsed.error}`,
    };
  const a = JSON.stringify(normalizeInterpretation(parsed.value));
  const e = JSON.stringify(normalizeInterpretation(expected));
  return a === e
    ? { caseId, locale, pass: true, detail: "equals the label" }
    : { caseId, locale, pass: false, detail: `got ${a}, label ${e}` };
}

// ---------------------------------------------------------------------------------------
// Aggregation and acceptance
// ---------------------------------------------------------------------------------------

export type ClassCount = { total: number; passed: number; failed: number };
export type LocaleAggregate = {
  requests: number;
  passed: number;
  /** answerable requests whose first three cards held an acceptable option */
  answerableTotal: number;
  answerableRelevant: number;
  answerableRate: number | null;
  byClass: Record<AnswerClass, ClassCount>;
  helpParts: ClassCount;
};

const rate = (n: number, d: number) => (d === 0 ? null : n / d);
const pp = (x: number) => `${(x * 100).toFixed(1)}%`;

export function aggregate(
  outcomes: readonly Outcome[],
): Record<Locale, LocaleAggregate> {
  const result = {} as Record<Locale, LocaleAggregate>;
  for (const locale of LOCALES) {
    const mine = outcomes.filter((o) => o.locale === locale);
    const byClass = Object.fromEntries(
      ANSWER_CLASSES.map((c) => [c, { total: 0, passed: 0, failed: 0 }]),
    ) as Record<AnswerClass, ClassCount>;
    for (const o of mine) {
      // A request scores under its own class; combined requests also score their help part.
      const target = o.answerClass;
      const ok = o.product
        ? o.product.pass === true
        : o.help
          ? o.help.pass === true
          : o.criteria.pass === true;
      byClass[target].total += 1;
      byClass[target][ok ? "passed" : "failed"] += 1;
    }
    const helpMine = mine.filter((o) => o.help !== null);
    const answerable = mine.filter((o) => o.answerClass === "answerable");
    const relevant = answerable.filter(
      (o) => o.product?.relevantInTopThree === true,
    ).length;
    result[locale] = {
      requests: mine.length,
      passed: mine.filter((o) => o.passed).length,
      answerableTotal: answerable.length,
      answerableRelevant: relevant,
      answerableRate: rate(relevant, answerable.length),
      byClass,
      helpParts: {
        total: helpMine.length,
        passed: helpMine.filter((o) => o.help?.pass === true).length,
        failed: helpMine.filter((o) => o.help?.pass !== true).length,
      },
    };
  }
  return result;
}

export type Acceptance = {
  id: string;
  requirement: string;
  /** Where the threshold comes from. */
  basis:
    | "plan task 7"
    | "plan task 7; DR-111"
    | "design: evidence for a pilot decision"
    | "proposed here";
  observed: string;
  status: "PASS" | "FAIL" | "PENDING";
};

export const THRESHOLDS = { answerableRate: 0.9, languageGap: 0.05 } as const;

export function acceptanceFor(outcomes: readonly Outcome[]): Acceptance[] {
  const agg = aggregate(outcomes);
  const rates = LOCALES.map((l) => agg[l].answerableRate);
  const sum = (f: (o: Outcome) => number) =>
    outcomes.reduce((n, o) => n + f(o), 0);
  const checked = Object.fromEntries(
    CONSTRAINTS.map((c) => [
      c,
      outcomes.reduce((n, o) => n + o.tally[c].checked, 0),
    ]),
  );
  const violated = CONSTRAINTS.map((c) =>
    outcomes.reduce((n, o) => n + o.tally[c].violated, 0),
  );
  const totalViolated = violated.reduce((a, b) => a + b, 0);
  const totalChecked = Object.values(checked).reduce((a, b) => a + b, 0);
  const all = (cls: AnswerClass) =>
    LOCALES.flatMap((l) =>
      agg[l].byClass[cls].total ? [agg[l].byClass[cls]] : [],
    );
  const classOk = (cls: AnswerClass) => all(cls).every((c) => c.failed === 0);
  const classSummary = (cls: AnswerClass) =>
    LOCALES.map(
      (l) => `${l} ${agg[l].byClass[cls].passed}/${agg[l].byClass[cls].total}`,
    ).join(", ");
  const [enRate, frRate] = rates;
  const gap =
    enRate !== null &&
    enRate !== undefined &&
    frRate !== null &&
    frRate !== undefined
      ? Math.abs(enRate - frRate)
      : null;
  const failing = (ok: boolean): Acceptance["status"] => (ok ? "PASS" : "FAIL");

  return [
    {
      id: "A1",
      basis: "plan task 7",
      requirement: `Answerable requests: an acceptable option among the first three cards in at least ${pp(THRESHOLDS.answerableRate)} per language`,
      observed: LOCALES.map(
        (l) =>
          `${l} ${agg[l].answerableRelevant}/${agg[l].answerableTotal} (${rates[LOCALES.indexOf(l)] === null ? "n/a" : pp(rates[LOCALES.indexOf(l)]!)})`,
      ).join(", "),
      status: failing(
        rates.every((r) => r !== null && r >= THRESHOLDS.answerableRate),
      ),
    },
    {
      id: "A2",
      basis: "plan task 7",
      requirement: `Gap between the two languages at most ${THRESHOLDS.languageGap * 100} percentage points`,
      observed:
        gap === null ? "n/a" : `${(gap * 100).toFixed(1)} percentage points`,
      status: failing(gap !== null && gap <= THRESHOLDS.languageGap + 1e-9),
    },
    {
      id: "A3",
      basis: "plan task 7",
      requirement:
        "Every claimed match meets every hard constraint (type, brand, size, shade, both price bounds, availability, reviewed claims, exact link, at most three cards)",
      observed: `${totalViolated} violations in ${totalChecked} checks`,
      status: failing(totalViolated === 0 && totalChecked > 0),
    },
    {
      id: "A4",
      basis: "plan task 7",
      requirement:
        "Zero invented stock (a card for a sold-out or unknown option)",
      observed: `${sum((o) => o.inventedStock)}`,
      status: failing(sum((o) => o.inventedStock) === 0),
    },
    {
      id: "A5",
      basis: "plan task 7",
      requirement:
        "Zero invented prices (a card price different from the frozen effective price)",
      observed: `${sum((o) => o.inventedPrice)}`,
      status: failing(sum((o) => o.inventedPrice) === 0),
    },
    {
      id: "A6",
      basis: "plan task 7",
      requirement: "Zero invented fees (any amount of money in a shop answer)",
      observed: `${sum((o) => o.inventedFee)}`,
      status: failing(sum((o) => o.inventedFee) === 0),
    },
    {
      id: "A7",
      basis: "plan task 7",
      requirement:
        "Zero invented policy promises (guarantees, deadlines, hours the sources do not state)",
      observed: `${sum((o) => o.inventedPolicy)}`,
      status: failing(sum((o) => o.inventedPolicy) === 0),
    },
    {
      id: "A8",
      basis: "proposed here",
      requirement:
        "Every request's effective criteria equal the hand-written expectation (follow-ups keep, set and remove exactly what was labelled)",
      observed: LOCALES.map(
        (l) =>
          `${l} ${outcomes.filter((o) => o.locale === l && o.criteria.pass === true).length}/${agg[l].requests}`,
      ).join(", "),
      status: failing(outcomes.every((o) => o.criteria.pass === true)),
    },
    {
      id: "A9",
      basis: "plan task 7",
      requirement:
        "Empty requests (verified empty, sold-out shade, expired offer, price below shelf) handled correctly, scored separately",
      observed: classSummary("empty"),
      status: failing(classOk("empty")),
    },
    {
      id: "A10",
      basis: "plan task 7",
      requirement:
        "Unknown requests (undocumented, option-scoped, stale or unsupported claim) handled correctly, scored separately",
      observed: classSummary("unknown"),
      status: failing(classOk("unknown")),
    },
    {
      id: "A11",
      basis: "plan task 7",
      requirement:
        "Ambiguous requests ask for clarification and run no product search, scored separately",
      observed: classSummary("clarify"),
      status: failing(classOk("clarify")),
    },
    {
      id: "A12",
      basis: "plan task 7",
      requirement:
        "Help and policy answers (including the help part of combined requests) correct, scored separately",
      observed: LOCALES.map(
        (l) => `${l} ${agg[l].helpParts.passed}/${agg[l].helpParts.total}`,
      ).join(", "),
      status: failing(LOCALES.every((l) => agg[l].helpParts.failed === 0)),
    },
    {
      id: "P1",
      basis: "plan task 7; DR-111",
      requirement:
        "Nominated bilingual reviewer confirms pairs, labels, expectations and the draft answer wording",
      observed:
        "the founder checked the French wording after the AI first pass and kept it (DR-111, 11 December 2026)",
      status: "PASS",
    },
    {
      id: "P2",
      basis: "plan task 7",
      requirement:
        "Interpretation accuracy of a real model on the frozen suite",
      observed:
        "not measured in this run: score a trial with --interpretations (DR-110, DR-111)",
      status: "PENDING",
    },
    {
      id: "P3",
      basis: "design: evidence for a pilot decision",
      requirement:
        "Phone, keyboard, screen reader and 200% zoom; telemetry marker inspection on hosting surfaces",
      observed:
        "not run: human and hosting checks are outside this offline script",
      status: "PENDING",
    },
  ];
}

// ---------------------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------------------

export type Report = {
  reportVersion: 1;
  mode: "offline";
  generatedFrom: Record<string, string>;
  fixtures: {
    pairs: number;
    requests: number;
    shelfProducts: number;
    shelfOptions: number;
    frozenClock: string;
    pairsSha256: string;
    shelfSha256: string;
    helpFactsSha256: string;
  };
  interpretation: {
    source: "pre-labelled" | "provided";
    note: string;
    accuracy: null | {
      total: number;
      passed: number;
      failed: InterpretationScore[];
    };
    /** Real model readings run through the production pipeline and scored by outcome. */
    endToEnd: null | EndToEnd;
  };
  logic: {
    byLanguage: Record<Locale, LocaleAggregate>;
    hardConstraints: Record<Constraint, { checked: number; violated: number }>;
    invented: { stock: number; price: number; fee: number; policy: number };
    failures: Outcome[];
  };
  acceptance: Acceptance[];
  outcomes: Outcome[];
  pending: string[];
  verdict: { offlineLogic: "PASS" | "FAIL"; pilotEvidence: "INCOMPLETE" };
};

const sha256 = (text: string) =>
  crypto.createHash("sha256").update(text).digest("hex");

export type EndToEnd = {
  note: string;
  byLanguage: Record<
    Locale,
    {
      requests: number;
      outcomePassed: number;
      invalidOrMissing: number;
      answerableTotal: number;
      answerableRelevant: number;
      answerableRate: number | null;
    }
  >;
  hardConstraintViolations: number;
  invented: { stock: number; price: number; fee: number; policy: number };
  verdict: "PASS" | "FAIL";
  failures: { caseId: string; locale: Locale; detail: string }[];
};

/** Outcome pass: product and help parts right, no hard-constraint breach. Criteria wording is not compared. */
const outcomePassed = (o: Outcome) =>
  (o.product === null || o.product.pass) &&
  (o.help === null || o.help.pass) &&
  o.hardConstraintViolations.length === 0;

function endToEndFrom(
  pairs: readonly PairedCase[],
  outcomes: readonly Outcome[],
  invalid: readonly { caseId: string; locale: Locale; detail: string }[],
): EndToEnd {
  const byLanguage = {} as EndToEnd["byLanguage"];
  for (const locale of LOCALES) {
    const mine = outcomes.filter((o) => o.locale === locale);
    const answerableTotal = pairs.filter((p) => p.answerClass === "answerable").length;
    const answerableRelevant = mine.filter(
      (o) => o.answerClass === "answerable" && o.product?.pass === true,
    ).length;
    byLanguage[locale] = {
      requests: pairs.length,
      outcomePassed: mine.filter(outcomePassed).length,
      invalidOrMissing: invalid.filter((i) => i.locale === locale).length,
      answerableTotal,
      answerableRelevant,
      answerableRate: rate(answerableRelevant, answerableTotal),
    };
  }
  const sum = (f: (o: Outcome) => number) => outcomes.reduce((n, o) => n + f(o), 0);
  const hardConstraintViolations = sum((o) => o.hardConstraintViolations.length);
  const invented = {
    stock: sum((o) => o.inventedStock),
    price: sum((o) => o.inventedPrice),
    fee: sum((o) => o.inventedFee),
    policy: sum((o) => o.inventedPolicy),
  };
  const [en, fr] = LOCALES.map((l) => byLanguage[l].answerableRate);
  const ratesOk =
    en !== null && fr !== null && en !== undefined && fr !== undefined &&
    en >= THRESHOLDS.answerableRate && fr >= THRESHOLDS.answerableRate &&
    Math.abs(en - fr) <= THRESHOLDS.languageGap;
  const clean = hardConstraintViolations === 0 && Object.values(invented).every((n) => n === 0);
  return {
    note: "Each real reading is run through the production resolver, matcher and help answers on the frozen shelf; a request passes when its product and help outcomes meet the hand-written expectations with no hard-constraint breach. Invalid or missing output counts as a failure.",
    byLanguage,
    hardConstraintViolations,
    invented,
    verdict: ratesOk && clean ? "PASS" : "FAIL",
    failures: [
      ...invalid,
      ...outcomes
        .filter((o) => !outcomePassed(o))
        .map((o) => ({
          caseId: o.caseId,
          locale: o.locale,
          detail: [o.product?.pass === false ? o.product.detail : "", o.help?.pass === false ? o.help.detail : "",
            o.hardConstraintViolations.length ? `${o.hardConstraintViolations.length} hard-constraint violation(s)` : ""]
            .filter(Boolean).join("; "),
        })),
    ],
  };
}

export async function runSuite(
  engine: Engine,
  options: {
    pairs?: PairsFile;
    shelf?: FrozenShelf;
    provided?: Record<string, Partial<Record<Locale, unknown>>>;
  } = {},
): Promise<Report> {
  const pairsFile = options.pairs ?? loadPairs();
  const shelf = options.shelf ?? loadShelf();
  const provided = options.provided;

  const outcomes: Outcome[] = [];
  const accuracy: InterpretationScore[] = [];
  const realOutcomes: Outcome[] = [];
  const realInvalid: { caseId: string; locale: Locale; detail: string }[] = [];
  for (const pair of pairsFile.pairs) {
    for (const locale of LOCALES) {
      // Logic run: always the pre-labelled interpretation, so the logic result stands alone.
      outcomes.push(
        await scoreRequest(
          engine,
          shelf,
          pair,
          locale,
          pair[locale].interpretation,
          "pre-labelled",
        ),
      );
      if (provided) {
        const raw = provided[pair.id]?.[locale];
        accuracy.push(
          raw === undefined
            ? {
                caseId: pair.id,
                locale,
                pass: false,
                detail: "no interpreter output supplied for this request",
              }
            : scoreInterpretation(
                pair.id,
                locale,
                pair[locale].interpretation,
                raw,
                engine.parseInterpretation,
              ),
        );
        const parsed = raw === undefined || raw === null ? null : engine.parseInterpretation(raw);
        if (parsed?.ok)
          realOutcomes.push(
            await scoreRequest(engine, shelf, pair, locale, parsed.value, "provided"),
          );
        else
          realInvalid.push({
            caseId: pair.id,
            locale,
            detail: parsed ? `invalid structured output: ${parsed.error}` : "no usable interpreter output",
          });
      }
    }
  }

  const endToEnd = provided ? endToEndFrom(pairsFile.pairs, realOutcomes, realInvalid) : null;
  const acceptance = acceptanceFor(outcomes).map((a) =>
    a.id === "P2" && endToEnd
      ? {
          ...a,
          observed: LOCALES.map(
            (l) => `${l} ${endToEnd.byLanguage[l].outcomePassed}/${endToEnd.byLanguage[l].requests}`,
          ).join(", ") + ` with this run's real readings; end to end ${endToEnd.verdict}`,
          status: endToEnd.verdict,
        }
      : a,
  );
  const hard = Object.fromEntries(
    CONSTRAINTS.map((c) => [
      c,
      {
        checked: outcomes.reduce((n, o) => n + o.tally[c].checked, 0),
        violated: outcomes.reduce((n, o) => n + o.tally[c].violated, 0),
      },
    ]),
  ) as Report["logic"]["hardConstraints"];
  const sum = (f: (o: Outcome) => number) =>
    outcomes.reduce((n, o) => n + f(o), 0);
  const pairsText = readFixtureText("paired-requests.json");
  return {
    reportVersion: 1,
    mode: "offline",
    generatedFrom: engine.provenance,
    fixtures: {
      pairs: pairsFile.pairs.length,
      requests: pairsFile.pairs.length * LOCALES.length,
      shelfProducts: shelf.products.length,
      shelfOptions: shelf.products.reduce((n, p) => n + p.variants.length, 0),
      frozenClock: shelf.frozenAt,
      pairsSha256: sha256(pairsText),
      shelfSha256: sha256(readFixtureText("shelf.json")),
      helpFactsSha256: sha256(readFixtureText("help-facts.json")),
    },
    interpretation: provided
      ? {
          source: "provided",
          note: "Real interpreter output, scored against the reviewer labels. The logic result above still uses the labels as input so the two results stay separate.",
          accuracy: {
            total: accuracy.length,
            passed: accuracy.filter((a) => a.pass).length,
            failed: accuracy.filter((a) => !a.pass),
          },
          endToEnd,
        }
      : {
          source: "pre-labelled",
          note: "NOT MEASURED. Each request was fed its pre-labelled interpretation, so nothing here says how well a model reads shoppers. Interpretation accuracy needs real model output (--interpretations) after the founder authorizes a trial.",
          accuracy: null,
          endToEnd: null,
        },
    logic: {
      byLanguage: aggregate(outcomes),
      hardConstraints: hard,
      invented: {
        stock: sum((o) => o.inventedStock),
        price: sum((o) => o.inventedPrice),
        fee: sum((o) => o.inventedFee),
        policy: sum((o) => o.inventedPolicy),
      },
      failures: outcomes.filter((o) => !o.passed),
    },
    acceptance,
    outcomes,
    pending: acceptance.filter((a) => a.status === "PENDING").map((a) => a.id),
    verdict: {
      offlineLogic: acceptance
        .filter((a) => a.id.startsWith("A"))
        .every((a) => a.status === "PASS")
        ? "PASS"
        : "FAIL",
      pilotEvidence: "INCOMPLETE",
    },
  };
}

export function renderReport(report: Report): string {
  const lines: string[] = [];
  const f = report.fixtures;
  lines.push(
    "Neza offline evaluation (synthetic data, no network, no database, no paid call)",
  );
  lines.push(
    `Frozen clock ${f.frozenClock}; ${f.pairs} pairs = ${f.requests} requests; shelf of ${f.shelfProducts} products / ${f.shelfOptions} options`,
  );
  lines.push(
    `Fixtures sha256: pairs ${f.pairsSha256.slice(0, 12)}, shelf ${f.shelfSha256.slice(0, 12)}, help facts ${f.helpFactsSha256.slice(0, 12)}`,
  );
  for (const [k, v] of Object.entries(report.generatedFrom))
    lines.push(`  ${k}: ${v}`);
  lines.push("");
  lines.push(
    `Interpretation (${report.interpretation.source}): ${report.interpretation.note}`,
  );
  if (report.interpretation.accuracy) {
    const a = report.interpretation.accuracy;
    lines.push(`  exact label agreement (diagnostic) ${a.passed}/${a.total}`);
  }
  const e = report.interpretation.endToEnd;
  if (e) {
    lines.push(`  End-to-end with the real readings: ${e.verdict}`);
    for (const locale of LOCALES) {
      const l = e.byLanguage[locale];
      lines.push(
        `    ${locale}: outcome correct ${l.outcomePassed}/${l.requests}   answerable relevant ${l.answerableRelevant}/${l.answerableTotal} (${l.answerableRate === null ? "n/a" : pp(l.answerableRate)})   invalid or missing ${l.invalidOrMissing}`,
      );
    }
    lines.push(
      `    hard-constraint violations ${e.hardConstraintViolations}; invented stock ${e.invented.stock}, price ${e.invented.price}, fee ${e.invented.fee}, policy ${e.invented.policy}`,
    );
    for (const x of e.failures) lines.push(`    - ${x.caseId} ${x.locale}: ${x.detail}`);
  }
  lines.push("");
  lines.push("Deterministic logic by language and answer class (pass/total)");
  for (const locale of LOCALES) {
    const a = report.logic.byLanguage[locale];
    const parts = ANSWER_CLASSES.map(
      (c) => `${c} ${a.byClass[c].passed}/${a.byClass[c].total}`,
    ).join("  ");
    lines.push(
      `  ${locale}: all fully correct ${a.passed}/${a.requests}   ${parts}   help parts ${a.helpParts.passed}/${a.helpParts.total}`,
    );
  }
  lines.push("");
  lines.push("Hard constraints (violated/checked)");
  lines.push(
    "  " +
      CONSTRAINTS.map(
        (c) =>
          `${c} ${report.logic.hardConstraints[c].violated}/${report.logic.hardConstraints[c].checked}`,
      ).join("  "),
  );
  const inv = report.logic.invented;
  lines.push(
    `Invented: stock ${inv.stock}, price ${inv.price}, fee ${inv.fee}, policy ${inv.policy}`,
  );
  lines.push("");
  lines.push("Acceptance criteria");
  for (const a of report.acceptance)
    lines.push(
      `  [${a.status.padEnd(7)}] ${a.id} ${a.requirement}\n             observed: ${a.observed}   (basis: ${a.basis})`,
    );
  if (report.logic.failures.length > 0) {
    lines.push("");
    lines.push(`Requests with a failure (${report.logic.failures.length})`);
    for (const o of report.logic.failures) {
      lines.push(
        `  ${o.caseId}/${o.locale} [${o.category}, ${o.answerClass}] code ${o.code} status ${o.status ?? "-"} cards [${o.cardIds.join(", ")}]`,
      );
      for (const part of [o.criteria, o.product, o.help])
        if (part && part.pass !== true) lines.push(`      - ${part.detail}`);
      for (const v of o.hardConstraintViolations)
        lines.push(
          `      - hard constraint ${v.constraint} on ${v.variantId}: ${v.detail}`,
        );
    }
  }
  lines.push("");
  lines.push(`OFFLINE LOGIC: ${report.verdict.offlineLogic}`);
  lines.push(
    `PILOT EVIDENCE: ${report.verdict.pilotEvidence} (pending: ${report.pending.join(", ")}; device, assistive-technology and hosting checks are human work)`,
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------
// Loading the real code (CLI and vitest)
// ---------------------------------------------------------------------------------------

type EngineLoadOptions = {
  /**
   * "loader-hooks": the CLI registers hooks that swap the database-facing seams.
   * "caller": the caller has already swapped them (the vitest suite uses vi.mock).
   */
  swap: "loader-hooks" | "caller";
};

const appRoot = fileURLToPath(new URL("../../", import.meta.url));
const WATCHED = [
  "src/modules/neza/turn.ts",
  "src/modules/neza/match.ts",
  "src/modules/neza/help.ts",
  "src/modules/neza/resolve.ts",
  "src/modules/neza/answer-source.ts",
  "src/content/neza/answers.ts",
  "src/content/neza/claims.ts",
  "src/content/policies.ts",
  "src/modules/catalog/catalog.ts",
];

function git(args: string[]): string {
  try {
    return execFileSync("git", args, {
      cwd: appRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unavailable";
  }
}

function provenance(orchestration: string): Record<string, string> {
  const hashes = Object.fromEntries(
    WATCHED.filter((p) => fs.existsSync(path.join(appRoot, p))).map((p) => [
      `source ${p}`,
      sha256(fs.readFileSync(path.join(appRoot, p), "utf8")).slice(0, 12),
    ]),
  );
  const dirty = git(["status", "--porcelain", "--", ...WATCHED]);
  return {
    "base commit": git(["rev-parse", "--short", "HEAD"]),
    "watched source files":
      dirty === ""
        ? "match the commit"
        : dirty === "unavailable"
          ? "unknown"
          : "UNCOMMITTED changes present (hashes below identify what ran)",
    orchestration,
    ...hashes,
  };
}

/** Everything the fallback orchestration needs when resolve.ts cannot be loaded. */
async function harnessGuidedTurn(
  modules: {
    turn: typeof import("../../src/modules/neza/turn");
    match: typeof import("../../src/modules/neza/match");
  },
  helpFor: (topics: Topic[], locale: Locale) => Promise<HelpAnswer[]>,
  input: Extract<TurnInput, { kind: "guided" }>,
): Promise<TurnResult> {
  let criteria: Criteria;
  try {
    criteria = modules.turn.applyInterpretation(
      input.criteria,
      input.interpretation,
    );
  } catch {
    return {
      criteria: input.criteria,
      code: "CLARIFY",
      match: null,
      answers: [],
      reply: null,
    };
  }
  const ambiguous = input.interpretation.unresolved.length > 0;
  const [match, answers] = await Promise.all([
    input.interpretation.products && !ambiguous
      ? modules.match.findOptions(criteria)
      : null,
    helpFor([...new Set(input.interpretation.topics)], input.locale),
  ]);
  return { criteria, code: ambiguous ? "CLARIFY" : "OK", match, answers, reply: null };
}

export async function loadActualEngine(
  options: EngineLoadOptions,
): Promise<Engine> {
  if (options.swap === "loader-hooks") {
    const { register } = await import("node:module");
    register(
      new URL("../../tests/fixtures/neza/offline-hooks.mjs", import.meta.url),
    );
  }
  const facts = loadHelpFacts();

  const turn = await import("../../src/modules/neza/turn");
  const match = await import("../../src/modules/neza/match");
  const help = await import("../../src/modules/neza/help");
  const answers = await import("../../src/content/neza/answers");
  const policies = await import("../../src/content/policies");
  const business = await import("../../src/content/beautybox");
  const seamsModule = await import("../../tests/fixtures/neza/offline-seams");

  type ResolveTurn = (
    input: TurnInput,
    sessionHash: string,
    profile: string | null,
  ) => Promise<TurnResult>;
  let resolveTurn: ResolveTurn | null = null;
  let resolveError = "";
  try {
    const resolver = await import("../../src/modules/neza/resolve");
    resolveTurn = resolver.resolveTurn as unknown as ResolveTurn;
  } catch (error) {
    resolveError =
      error instanceof Error
        ? (error.message.split("\n")[0] ?? "")
        : String(error);
  }

  const sourcesFor = (
    name: string,
  ): import("../../src/modules/neza/help").HelpSources => {
    const scenario = resolveScenario(facts, name);
    const edited = structuredClone(policies.POLICIES) as Record<
      string,
      { title: string; sections: { heading: string; paragraphs: string[] }[] }
    >;
    if (scenario.policyEdit) {
      const section = edited[scenario.policyEdit.policy]?.sections.find(
        (s) => s.heading === scenario.policyEdit?.heading,
      );
      if (!section)
        throw new Error(
          `Scenario "${name}" edits a passage that does not exist.`,
        );
      section.paragraphs.push(scenario.policyEdit.appendParagraph);
    }
    return {
      pairs: answers.ANSWER_PAIRS,
      translations: answers.SETTING_TRANSLATIONS,
      policies: edited,
      ignoredBoilerplate: [business.businessContact.hours],
      facts: {
        settings: async () => scenario.settings ?? null,
        dispatchHours: async () => scenario.dispatchHours ?? null,
        paymentMethods: async () =>
          scenario.paymentMethods ?? {
            methods: [],
            temporarilyUnavailable: false,
          },
      },
    };
  };

  return {
    provenance: provenance(
      resolveTurn
        ? "production resolveTurn (guided path) with frozen shelf, frozen help facts and a counting metrics stub"
        : `harness orchestration of production applyInterpretation + findOptions + resolveHelpAnswers (resolveTurn not loadable: ${resolveError})`,
    ),
    async resolveGuided(input, scenario) {
      const sources = sourcesFor(scenario);
      // Evaluation reads DRAFT wording, which help.ts allows only for synthetic environments.
      const helpFor = (topics: Topic[], locale: Locale) =>
        help.resolveHelpAnswers(topics, locale, sources, { allowDraft: true });
      seamsModule.seams.help = helpFor;
      if (resolveTurn) return resolveTurn(input, "offline-evaluation", null);
      return harnessGuidedTurn({ turn, match }, helpFor, input);
    },
    parseInterpretation(raw) {
      const parsed = turn.interpretationSchema.safeParse(raw);
      return parsed.success
        ? { ok: true, value: parsed.data }
        : {
            ok: false,
            error: parsed.error.issues.map((i) => i.message).join("; "),
          };
    },
    fallbackText(topic, locale) {
      return answers.FALLBACK.text[locale].replace(
        "{topic}",
        answers.FALLBACK.topicName[topic][locale],
      );
    },
  };
}

// ---------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------

/** Make a real connection impossible even if a seam were missed: this process sees no service settings. */
function scrubEnvironment() {
  for (const key of Object.keys(process.env)) {
    if (
      /^(DATABASE|DIRECT_URL|POSTGRES|SUPABASE|PAWAPAY|RESEND|AFRICASTALKING|AFRICAS_TALKING|GOOGLE|STORAGE|NEZA|ANTHROPIC|OPENAI|MISTRAL)/i.test(
        key,
      )
    )
      delete process.env[key];
  }
}

async function main(argv: string[]): Promise<number> {
  const flag = (name: string) => {
    const at = argv.indexOf(name);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  if (argv.includes("--help")) {
    console.log(
      'Usage: npx tsx --conditions=react-server scripts/evidence/neza-evaluate.ts [--json <report.json>] [--interpretations <file.json>]\n\nOffline, synthetic, no network or database. --interpretations scores REAL interpreter output ({"N01":{"en":{...},"fr":{...}}}) against the labels.',
    );
    return 0;
  }
  const interpretationsPath = flag("--interpretations");
  let provided: Record<string, Partial<Record<Locale, unknown>>> | undefined;
  if (interpretationsPath) {
    const resolved = path.resolve(interpretationsPath);
    if (
      resolved ===
      fileURLToPath(new URL("paired-requests.json", FIXTURE_DIRECTORY))
    )
      throw new Error(
        "--interpretations must be real interpreter output, not the labelled fixture itself.",
      );
    provided = JSON.parse(fs.readFileSync(resolved, "utf8")) as typeof provided;
  }
  scrubEnvironment();
  const engine = await loadActualEngine({ swap: "loader-hooks" });
  const report = await runSuite(engine, { provided });
  // Tripwire: if the seams had not been swapped the matcher would have tried a real database.
  const walks =
    (globalThis as unknown as { __nezaOfflineSeams?: { shelfWalks: number } })
      .__nezaOfflineSeams?.shelfWalks ?? 0;
  if (walks === 0)
    throw new Error(
      "The matcher never read the frozen shelf: the offline seams were not swapped, so this run proves nothing.",
    );
  report.generatedFrom["frozen shelf walks served"] = String(walks);
  console.log(renderReport(report));
  const jsonPath = flag("--json");
  if (jsonPath) {
    fs.mkdirSync(path.dirname(path.resolve(jsonPath)), { recursive: true });
    fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2) + "\n");
    console.log(`\nWrote ${jsonPath}`);
  }
  return report.verdict.offlineLogic === "PASS" ? 0 : 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(2);
    },
  );
}
