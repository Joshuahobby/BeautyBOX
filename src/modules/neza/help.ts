import "server-only";
import {
  ANSWER_PAIRS,
  FALLBACK,
  ORIGINAL_TEXT_LABEL,
  SETTING_TRANSLATIONS,
  type AnswerPair,
  type Review,
  type SettingField,
  type SettingTranslation,
} from "@/content/neza/answers";
import { businessContact } from "@/content/beautybox";
import { POLICIES } from "@/content/policies";
import { promiseSentence } from "@/lib/delivery-promise";
import { messages } from "@/messages";
import { serverEnv } from "@/server/env";
import { fingerprintText, passageFingerprint, type PolicyDocument } from "./answer-source";
import type { KnowledgeFacts } from "./knowledge";
import type { HelpAnswer, Locale, Topic } from "./turn";

/**
 * Reviewed shop answers for Neza, in English and French (plan task 3).
 *
 * The storefront owns every claim: wording comes from reviewed pairs in
 * `src/content/neza/answers.ts`, live values come from the same sources the storefront
 * uses, and nothing here is generated. A pair is published only when
 *   - a named bilingual reviewer and review date are recorded, and
 *   - the policy passage it was written against still has the reviewed fingerprint.
 * Otherwise the shopper gets a localized fallback that names the English source and Help.
 *
 * Reads are limited to what the requested topics need: settings (delivery promise,
 * support contact), the active dispatch location's hours, and enabled payment methods.
 * No catalog, order, session or shopper data is read, and nothing is persisted.
 */

export type HelpSettings = {
  supportContact: unknown;
  deliveryPromise: string | null;
  activeLocationId: string;
};

export type HelpFacts = {
  settings(): Promise<HelpSettings | null>;
  /** Raw `hours` JSON of the active dispatch location. */
  dispatchHours(locationId: string): Promise<unknown>;
  paymentMethods(): Promise<{ methods: readonly string[]; temporarilyUnavailable: boolean }>;
};

export type HelpSources = {
  pairs: readonly AnswerPair[];
  translations: readonly SettingTranslation[];
  policies: Record<string, PolicyDocument>;
  /** Static strings interpolated into policy passages that Neza must not rely on. */
  ignoredBoilerplate: readonly string[];
  facts: HelpFacts;
};

const MAX_FREE_TEXT = 240;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A review counts only with a named reviewer and a calendar date. */
export function isReviewed(review: Review): boolean {
  return (
    review.status === "reviewed" &&
    typeof review.reviewer === "string" &&
    review.reviewer.trim().length > 0 &&
    typeof review.reviewedOn === "string" &&
    ISO_DATE.test(review.reviewedOn)
  );
}

function liveFacts(): HelpFacts {
  return {
    async settings() {
      const { currentSettings } = await import("@/modules/settings/settings");
      const s = await currentSettings();
      return {
        supportContact: s.supportContact,
        deliveryPromise: s.deliveryPromise,
        activeLocationId: s.activeLocationId,
      };
    },
    async dispatchHours(locationId) {
      const { db } = await import("@/server/db");
      const location = await db().dispatchLocation.findUnique({
        where: { id: locationId },
        select: { hours: true },
      });
      return location?.hours ?? null;
    },
    async paymentMethods() {
      const { enabledPaymentMethods } = await import("@/modules/payments/methods");
      return enabledPaymentMethods();
    },
  };
}

function liveSources(): HelpSources {
  return {
    pairs: ANSWER_PAIRS,
    translations: SETTING_TRANSLATIONS,
    policies: POLICIES,
    ignoredBoilerplate: [businessContact.hours],
    facts: liveFacts(),
  };
}

function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => (pending ??= fn());
}

/** One-line, bounded, non-empty text from a staff-typed setting; otherwise null. */
function cleanFreeText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  return text && text.length <= MAX_FREE_TEXT ? text : null;
}

function fill(template: string, values: Record<string, string>): string | null {
  const wanted = [...template.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? "");
  if (wanted.some((key) => !(key in values))) return null;
  // One pass: a value that itself contains "{...}" is never re-expanded.
  return template.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "");
}

/**
 * Locale-correct rendering of a free-text setting. French uses a reviewed translation of
 * this exact English value, or else the English original, labelled as English.
 */
function renderFreeText(
  field: SettingField,
  english: string,
  locale: Locale,
  src: HelpSources,
  allowDraft: boolean,
  shape: (text: string) => string = (t) => t,
): string {
  if (locale === "en") return shape(english);
  const key = fingerprintText(english);
  const translation = src.translations.find(
    (t) =>
      t.field === field &&
      t.fingerprint === key &&
      cleanFreeText(t.fr) !== null &&
      (allowDraft || isReviewed(t)),
  );
  if (translation) return shape(cleanFreeText(translation.fr)!);
  return fill(ORIGINAL_TEXT_LABEL.fr, { value: shape(english) }) ?? shape(english);
}

type Chosen = { variant: string; values: Record<string, string> };

function fallbackAnswer(topic: Topic, locale: Locale, pair: AnswerPair | undefined): HelpAnswer {
  const policySource = pair !== undefined && pair.source.kind === "policy";
  const text = fill(FALLBACK.text[locale], { topic: FALLBACK.topicName[topic][locale] }) ?? "";
  return {
    topic,
    text,
    href: policySource ? pair!.href : FALLBACK.helpHref,
    linkLabel: policySource ? FALLBACK.sourceLabel[locale] : FALLBACK.helpLabel[locale],
    ...(locale === "en" ? {} : { sourceLocale: "en" as const }),
  };
}

async function chooseVariant(
  topic: Topic,
  locale: Locale,
  src: HelpSources,
  settings: () => Promise<HelpSettings | null>,
  allowDraft: boolean,
): Promise<Chosen> {
  switch (topic) {
    case "delivery": {
      const s = await settings();
      const promise = cleanFreeText(s?.deliveryPromise);
      if (!promise) return { variant: "base", values: {} };
      const shown = renderFreeText("deliveryPromise", promise, locale, src, allowDraft, (t) => promiseSentence(t) ?? t);
      return { variant: "promise", values: { promise: shown } };
    }
    case "payment": {
      const result = await src.facts.paymentMethods().catch(() => null);
      const names = (result?.methods ?? [])
        .map((code) => (messages.methods as Record<string, string | undefined>)[code])
        .filter((name): name is string => typeof name === "string");
      if (!result || result.temporarilyUnavailable || names.length === 0) {
        return { variant: "unavailable", values: {} };
      }
      const list = new Intl.ListFormat(locale, { style: "long", type: "conjunction" });
      return { variant: "methods", values: { methods: list.format(names) } };
    }
    case "support-hours": {
      // The public Help page shows hours only beside the support phone number. Use the
      // same condition so Neza never states hours the shopper cannot find on Help.
      const contact = (await settings())?.supportContact;
      const record = contact && typeof contact === "object" && !Array.isArray(contact)
        ? (contact as { phone?: unknown; hours?: unknown })
        : null;
      const phone = cleanFreeText(record?.phone);
      const hours = cleanFreeText(record?.hours);
      if (!phone || !hours) return { variant: "unknown", values: {} };
      return {
        variant: "hours",
        values: { hours: renderFreeText("supportContact.hours", hours, locale, src, allowDraft) },
      };
    }
    case "dispatch-hours": {
      const s = await settings();
      if (!s) return { variant: "unknown", values: {} };
      const raw = await src.facts.dispatchHours(s.activeLocationId).catch(() => null);
      const hours = raw && typeof raw === "object" && !Array.isArray(raw)
        ? cleanFreeText((raw as { text?: unknown }).text)
        : null;
      if (!hours) return { variant: "unknown", values: {} };
      return {
        variant: "hours",
        values: { hours: renderFreeText("dispatchLocation.hours", hours, locale, src, allowDraft) },
      };
    }
    // Opening hours are never inferred; order and health are fixed wording.
    default:
      return { variant: "base", values: {} };
  }
}

/** Resolve topics against explicit sources. Exported for tests; use `answerTopics`. */
export async function resolveHelpAnswers(
  topics: readonly Topic[],
  locale: Locale,
  src: HelpSources,
  options: { allowDraft?: boolean } = {},
): Promise<HelpAnswer[]> {
  const allowDraft = options.allowDraft === true;
  const settings = once(() => src.facts.settings().catch(() => null));
  const answers: HelpAnswer[] = [];

  for (const topic of new Set(topics)) {
    const pair = src.pairs.find((p) => p.topic === topic);
    if (!pair || !(allowDraft || isReviewed(pair)) || !sourceIsCurrent(pair, src)) {
      answers.push(fallbackAnswer(topic, locale, pair));
      continue;
    }
    try {
      const chosen = await chooseVariant(topic, locale, src, settings, allowDraft);
      const variant = pair.variants[chosen.variant]?.[locale];
      const text = variant ? fill(variant.text, chosen.values) : null;
      if (!variant || text === null) {
        answers.push(fallbackAnswer(topic, locale, pair));
        continue;
      }
      answers.push({
        topic,
        text,
        href: pair.href,
        linkLabel: variant.linkLabel,
        ...(locale === "en" ? {} : { sourceLocale: "en" as const }),
      });
    } catch {
      answers.push(fallbackAnswer(topic, locale, pair));
    }
  }
  return answers;
}

function sourceIsCurrent(pair: AnswerPair, src: HelpSources): boolean {
  if (pair.source.kind !== "policy") return true;
  const current = passageFingerprint(
    src.policies[pair.source.policy],
    pair.source.headings,
    src.ignoredBoilerplate,
  );
  return current !== null && current === pair.source.fingerprint;
}

/**
 * Public path: reviewed, source-current wording only. Anything else is a localized
 * fallback. Topics are answered independently of product matching.
 */
export function answerTopics(topics: Topic[], locale: Locale): Promise<HelpAnswer[]> {
  return resolveHelpAnswers(topics, locale, liveSources());
}

/** True only where synthetic data is guaranteed: local and test environments. */
function syntheticEnvironment(): boolean {
  const env = process.env.APP_ENV ?? (process.env.NODE_ENV === "test" ? "test" : "");
  return env === "local" || env === "test";
}

/**
 * Synthetic-only evaluation path (plan task 7): shows DRAFT wording so a bilingual
 * reviewer and the offline suite can exercise the whole answer flow before sign-off.
 * The source check still applies, and it refuses to run outside local and test
 * environments. Draft output must never reach a shopper.
 */
export function answerTopicsForEvaluation(topics: Topic[], locale: Locale): Promise<HelpAnswer[]> {
  if (!syntheticEnvironment()) {
    throw new Error("Draft Neza answers can be read only in local or test environments.");
  }
  return resolveHelpAnswers(topics, locale, liveSources(), { allowDraft: true });
}

/**
 * Everything still waiting for the bilingual reviewer. Empty means every pair, setting
 * translation and fallback has a named reviewer. A readiness check for enabling the
 * pilot can use this; stale sources are reported separately by `staleAnswerSources`.
 */
export function unreviewedAnswerItems(src: Pick<HelpSources, "pairs" | "translations"> = liveSources()): string[] {
  return [
    ...src.pairs.filter((p) => !isReviewed(p)).map((p) => `answer:${p.topic}`),
    ...src.translations.filter((t) => !isReviewed(t)).map((t) => `setting:${t.field}`),
    ...(isReviewed(FALLBACK.review) ? [] : ["fallback"]),
  ];
}

/** Pairs whose policy passage no longer matches the fingerprint they were written for. */
export function staleAnswerSources(src: HelpSources = liveSources()): Topic[] {
  return src.pairs.filter((p) => !sourceIsCurrent(p, src)).map((p) => p.topic);
}

/** True when the topic has a reviewed, source-current answer a shopper may see. */
export function hasReviewedAnswer(topic: Topic, src: HelpSources = liveSources()): boolean {
  const pair = src.pairs.find((p) => p.topic === topic);
  return pair !== undefined && isReviewed(pair) && sourceIsCurrent(pair, src);
}

/**
 * Facts for Neza's shop knowledge (DR-113), read from the same places the storefront
 * reads them. Each read fails soft: a missing fact is left out, never guessed.
 */
export async function liveKnowledgeFacts(): Promise<KnowledgeFacts> {
  const facts = liveFacts();
  const settings = await import("@/modules/settings/settings")
    .then(({ currentSettings }) => currentSettings())
    .catch(() => null);
  const contact = settings?.supportContact;
  const support =
    contact && typeof contact === "object" && !Array.isArray(contact)
      ? (contact as { phone?: string; email?: string; hours?: string })
      : null;
  const [methods, dispatch] = await Promise.all([
    facts.paymentMethods().catch(() => null),
    settings ? facts.dispatchHours(settings.activeLocationId).catch(() => null) : null,
  ]);
  const paymentMethods =
    methods && !methods.temporarilyUnavailable
      ? methods.methods
          .map((code) => (messages.methods as Record<string, string | undefined>)[code])
          .filter((name): name is string => typeof name === "string")
      : null;
  const dispatchHours =
    dispatch && typeof dispatch === "object" && !Array.isArray(dispatch)
      ? cleanFreeText((dispatch as { text?: unknown }).text)
      : null;
  // Same rule as the policy pages: unapproved policies are not published in production.
  const production = serverEnv().APP_ENV === "production";
  return {
    deliveryPromise: cleanFreeText(settings?.deliveryPromise),
    support,
    paymentMethods,
    dispatchHours,
    policiesPublished: settings?.policiesApproved === true || !production,
  };
}
