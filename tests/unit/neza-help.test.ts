import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ANSWER_PAIRS,
  FALLBACK,
  SETTING_TRANSLATIONS,
  type AnswerPair,
  type SettingTranslation,
} from "@/content/neza/answers";
import { businessContact } from "@/content/beautybox";
import { POLICIES } from "@/content/policies";
import { fingerprintText, passageFingerprint } from "@/modules/neza/answer-source";
import {
  answerTopics,
  answerTopicsForEvaluation,
  isReviewed,
  resolveHelpAnswers,
  staleAnswerSources,
  unreviewedAnswerItems,
  type HelpSources,
} from "@/modules/neza/help";
import type { Locale, Topic } from "@/modules/neza/turn";

// Everything below is synthetic. The "reviewed" status in these fixtures is a TEST
// FIXTURE so the answer logic can be exercised; it is not a bilingual review, and the
// shipped content stays draft (first describe block).
const FIXTURE_REVIEW = {
  status: "reviewed",
  reviewer: "Synthetic test fixture",
  reviewedOn: "2000-01-01",
} as const;

const ALL_TOPICS: Topic[] = [
  "delivery",
  "payment",
  "returns",
  "support-hours",
  "dispatch-hours",
  "opening-hours",
  "order",
  "health",
];
const LOCALES: Locale[] = ["en", "fr"];

type State = {
  settings: {
    supportContact: unknown;
    deliveryPromise: string | null;
    activeLocationId: string;
  } | null;
  settingsFails: boolean;
  dispatchHours: unknown;
  dispatchFails: boolean;
  methods: string[];
  methodsUnavailable: boolean;
  methodsFail: boolean;
  calls: { settings: number; dispatchHours: number; paymentMethods: number };
};

function freshState(): State {
  return {
    settings: {
      supportContact: { phone: "+250 700 000 000", email: "help@example.test", hours: "Mon-Fri 09:00-17:00" },
      deliveryPromise: null,
      activeLocationId: "loc-1",
    },
    settingsFails: false,
    dispatchHours: { text: "Mon-Sat 08:00-18:00" },
    dispatchFails: false,
    methods: ["MTN_MOMO_RWA", "AIRTEL_RWA"],
    methodsUnavailable: false,
    methodsFail: false,
    calls: { settings: 0, dispatchHours: 0, paymentMethods: 0 },
  };
}

function build(
  state: State,
  overrides: Partial<Omit<HelpSources, "facts">> = {},
  reviewed = true,
): HelpSources {
  const pairs: AnswerPair[] = ANSWER_PAIRS.map((p) => (reviewed ? { ...p, ...FIXTURE_REVIEW } : p));
  return {
    pairs,
    translations: [],
    policies: POLICIES,
    ignoredBoilerplate: [businessContact.hours],
    ...overrides,
    facts: {
      async settings() {
        state.calls.settings++;
        if (state.settingsFails) throw new Error("settings unavailable");
        return state.settings;
      },
      async dispatchHours() {
        state.calls.dispatchHours++;
        if (state.dispatchFails) throw new Error("location unavailable");
        return state.dispatchHours;
      },
      async paymentMethods() {
        state.calls.paymentMethods++;
        if (state.methodsFail) throw new Error("provider down");
        return { methods: state.methods, temporarilyUnavailable: state.methodsUnavailable };
      },
    },
  };
}

function reviewedTranslation(
  field: SettingTranslation["field"],
  english: string,
  fr: string,
  review: Partial<SettingTranslation> = {},
): SettingTranslation {
  return { field, fingerprint: fingerprintText(english), fr, ...FIXTURE_REVIEW, ...review };
}

/** A copy of the policies with one phrase replaced everywhere it appears. */
function policiesWith(from: string, to: string): HelpSources["policies"] {
  const copy = structuredClone(POLICIES) as typeof POLICIES;
  for (const policy of Object.values(copy)) {
    for (const section of policy.sections) {
      section.paragraphs = section.paragraphs.map((p) => p.split(from).join(to));
    }
  }
  return copy;
}

async function one(topic: Topic, locale: Locale, src: HelpSources, allowDraft = false) {
  const [answer] = await resolveHelpAnswers([topic], locale, src, { allowDraft });
  if (!answer) throw new Error(`no answer for ${topic}`);
  return answer;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("shipped answer content", () => {
  it("is all draft: no bilingual review is recorded, so no wording is published", () => {
    expect(ANSWER_PAIRS.map((p) => p.topic).sort()).toEqual([...ALL_TOPICS].sort());
    for (const pair of ANSWER_PAIRS) {
      expect(pair.status, pair.topic).toBe("draft");
      expect(isReviewed(pair)).toBe(false);
    }
    expect(FALLBACK.review.status).toBe("draft");
    expect(unreviewedAnswerItems()).toEqual([...ANSWER_PAIRS.map((p) => `answer:${p.topic}`), "fallback"]);
  });

  it("only ever records a review with a named reviewer and an ISO date", () => {
    for (const item of [...ANSWER_PAIRS, ...SETTING_TRANSLATIONS, FALLBACK.review]) {
      if (item.status === "reviewed") {
        expect(item.reviewer?.trim()).toBeTruthy();
        expect(item.reviewedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      }
    }
  });

  it("keeps every pair's fingerprint equal to the current policy passage", () => {
    // If this fails, a passage in src/content/policies.ts changed. The pair is withdrawn
    // at runtime; have the bilingual reviewer re-check it, then record the new value.
    const stale = ANSWER_PAIRS.filter(
      (p) =>
        p.source.kind === "policy" &&
        passageFingerprint(POLICIES[p.source.policy], p.source.headings, [businessContact.hours]) !== p.source.fingerprint,
    ).map((p) => p.topic);
    expect(stale).toEqual([]);
    expect(staleAnswerSources()).toEqual([]);
  });

  it("has English and French for every variant, with the same live slots and a labelled English-only link", () => {
    for (const pair of ANSWER_PAIRS) {
      for (const [name, variant] of Object.entries(pair.variants)) {
        const slots = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
        expect(variant.en.text.length, `${pair.topic}/${name}`).toBeGreaterThan(20);
        expect(variant.fr.text.length, `${pair.topic}/${name}`).toBeGreaterThan(20);
        expect(slots(variant.fr.text), `${pair.topic}/${name}`).toEqual(slots(variant.en.text));
        expect(variant.fr.linkLabel).toContain("(en anglais)");
        expect(variant.en.linkLabel).not.toContain("(en anglais)");
      }
    }
  });

  it("shows only a localized fallback on the public path while everything is draft", async () => {
    const state = freshState();
    const src = build(state, {}, false);
    for (const locale of LOCALES) {
      const answers = await resolveHelpAnswers(ALL_TOPICS, locale, src);
      expect(answers.map((a) => a.topic)).toEqual(ALL_TOPICS);
      for (const answer of answers) {
        const draftTexts = ANSWER_PAIRS.flatMap((p) =>
          Object.values(p.variants).map((v) => v[locale].text),
        );
        expect(draftTexts).not.toContain(answer.text);
        expect(answer.text).toContain(FALLBACK.topicName[answer.topic][locale]);
      }
    }
    // Nothing live was read to build a fallback.
    expect(state.calls).toEqual({ settings: 0, dispatchHours: 0, paymentMethods: 0 });
  });

  it("answerTopics withholds draft wording without reading settings or the database", async () => {
    const fr = await answerTopics(["order", "health"], "fr");
    expect(fr.map((a) => a.topic)).toEqual(["order", "health"]);
    expect(fr[0]?.text).toContain("une commande");
    expect(fr[0]?.text).not.toBe(ANSWER_PAIRS[6]?.variants.base?.fr.text);
    expect(fr.every((a) => a.sourceLocale === "en" && a.href === "/help")).toBe(true);
    const en = await answerTopics(["order"], "en");
    expect(en[0]?.sourceLocale).toBeUndefined();
  });
});

describe("fallbacks", () => {
  it("names the source language and Help when a pair is stale, absent or incomplete", async () => {
    const state = freshState();
    const stalePolicies = policiesWith("seven calendar days", "ten calendar days");
    const stale = await one("returns", "fr", build(state, { policies: stalePolicies }));
    expect(stale).toMatchObject({
      topic: "returns",
      href: "/help/delivery-returns",
      linkLabel: "Lire la source (en anglais)",
      sourceLocale: "en",
    });
    expect(stale.text).toContain("en anglais");
    expect(stale.text).toContain("La page d’aide");

    const absent = await one("delivery", "en", build(state, { pairs: [] }));
    expect(absent.text).toContain("delivery");
    expect(absent.href).toBe("/help");
    expect(absent.linkLabel).toBe("Open Help");

    const noReviewer = build(state, {
      pairs: ANSWER_PAIRS.map((p) => ({ ...p, status: "reviewed" as const })),
    });
    expect((await one("order", "en", noReviewer)).text).toContain("can’t give a reviewed answer");
  });

  it("withdraws a pair whose source section was removed", async () => {
    const state = freshState();
    const policies = structuredClone(POLICIES) as typeof POLICIES;
    policies["delivery-returns"].sections = policies["delivery-returns"].sections.filter(
      (s) => s.heading !== "Delivery in Kigali",
    );
    const answer = await one("delivery", "en", build(state, { policies }));
    expect(answer.text).toContain("can’t give a reviewed answer");
    expect(state.calls.settings).toBe(0);
  });
});

describe("reviewed answers", () => {
  it("answers each topic in both languages with a storefront link", async () => {
    for (const locale of LOCALES) {
      const state = freshState();
      const answers = await resolveHelpAnswers(ALL_TOPICS, locale, build(state));
      expect(answers.map((a) => a.topic)).toEqual(ALL_TOPICS);
      for (const a of answers) {
        expect(a.text.length).toBeGreaterThan(40);
        expect(a.text).not.toMatch(/[{}]/);
        expect(a.href).toMatch(/^\/(help|order-access)/);
        expect(a.linkLabel.length).toBeGreaterThan(3);
        expect(a.sourceLocale).toBe(locale === "en" ? undefined : "en");
      }
    }
  });

  it("states no deadline once the passage it relied on has changed", async () => {
    const state = freshState();
    const current = await one("returns", "en", build(state));
    expect(current.text).toContain("seven calendar days");
    const changed = build(state, { policies: policiesWith("seven calendar days", "ten calendar days") });
    for (const locale of LOCALES) {
      const answer = await one("returns", locale, changed);
      expect(answer.text).not.toMatch(/seven|sept|\bten\b|\bdix\b|\b7\b|\b10\b/i);
      expect(answer.text).toContain(FALLBACK.topicName.returns[locale]);
    }
  });

  it("never guesses a delivery fee for a district", async () => {
    const state = freshState();
    state.settings!.deliveryPromise = "Same day in Kigali";
    for (const locale of LOCALES) {
      const answer = await one("delivery", locale, build(state));
      expect(answer.text).not.toMatch(/RWF|FRw|\bfrancs?\b|\d{3,}/i);
      expect(answer.text).toMatch(locale === "en" ? /can’t give you a fee/ : /ne peux donc pas vous indiquer de tarif/);
      expect(answer.text).toMatch(/Deliver to/);
    }
  });

  it("inserts the current delivery promise, and only the English original in French when it has no reviewed translation", async () => {
    const state = freshState();
    state.settings!.deliveryPromise = "Within 4 hours in Kigali";
    expect((await one("delivery", "en", build(state))).text).toContain("Within 4 hours in Kigali.");
    const original = await one("delivery", "fr", build(state));
    expect(original.text).toContain("« Within 4 hours in Kigali. » (texte d’origine, en anglais)");

    const translated = build(state, {
      translations: [reviewedTranslation("deliveryPromise", "Within 4 hours in Kigali", "Sous 4 heures à Kigali")],
    });
    const fr = await one("delivery", "fr", translated);
    expect(fr.text).toContain("Délai de livraison indiqué par la boutique : Sous 4 heures à Kigali.");
    expect(fr.text).not.toContain("texte d’origine");

    // The English setting is edited: the old translation no longer applies.
    state.settings!.deliveryPromise = "Within 6 hours in Kigali";
    const edited = await one("delivery", "fr", translated);
    expect(edited.text).not.toContain("Sous 4 heures");
    expect(edited.text).toContain("« Within 6 hours in Kigali. » (texte d’origine, en anglais)");
  });

  it("gives the delivery answer without a time promise when none is set", async () => {
    const state = freshState();
    for (const empty of [null, "", "   "]) {
      state.settings!.deliveryPromise = empty;
      const answer = await one("delivery", "en", build(state));
      expect(answer.text).not.toContain("Delivery time shown");
    }
  });

  it("uses the payment methods enabled now, in each language", async () => {
    const state = freshState();
    const src = build(state);
    expect((await one("payment", "en", src)).text).toContain("MTN MoMo and Airtel Money");
    expect((await one("payment", "fr", src)).text).toContain("MTN MoMo et Airtel Money");

    state.methods = ["AIRTEL_RWA"];
    const only = await one("payment", "en", src);
    expect(only.text).toContain("Airtel Money");
    expect(only.text).not.toContain("MTN");

    state.methods = ["PROVIDER_ONLY_X"];
    expect((await one("payment", "en", src)).text).toContain("can’t confirm which mobile-money methods");

    state.methods = ["MTN_MOMO_RWA"];
    state.methodsUnavailable = true;
    expect((await one("payment", "en", src)).text).not.toContain("MTN");
    state.methodsUnavailable = false;
    state.methodsFail = true;
    expect((await one("payment", "fr", src)).text).toContain("ne peux pas confirmer");
  });

  it("states support hours only when the public Help contact displays them", async () => {
    const state = freshState();
    const src = build(state);
    const shown = await one("support-hours", "en", src);
    expect(shown.text).toContain("Mon-Fri 09:00-17:00");
    expect(shown.href).toBe("/help");

    // Help renders hours only beside the phone number.
    state.settings!.supportContact = { email: "help@example.test", hours: "Mon-Fri 09:00-17:00" };
    expect((await one("support-hours", "en", src)).text).not.toContain("09:00");
    state.settings!.supportContact = { phone: "+250 700 000 000", hours: "   " };
    expect((await one("support-hours", "en", src)).text).toContain("has not published support hours");
    state.settings!.supportContact = null;
    expect((await one("support-hours", "fr", src)).text).toContain("n’a pas publié d’horaires du service client");
    state.settingsFails = true;
    expect((await one("support-hours", "en", src)).text).toContain("has not published support hours");
  });

  it("prefers configured hours to the static contact-hours boilerplate in policy passages", async () => {
    const state = freshState();
    state.settings!.supportContact = { phone: "+250 700 000 000", hours: "Mon-Fri 09:00-17:00" };
    // The damaged-item passage interpolates businessContact.hours ("24 hours a day, ...").
    const passage = POLICIES["delivery-returns"].sections
      .flatMap((s) => s.paragraphs)
      .find((p) => p.includes(businessContact.hours));
    expect(passage).toBeTruthy();

    for (const locale of LOCALES) {
      const configured = await one("support-hours", locale, build(state));
      expect(configured.text).toContain("Mon-Fri 09:00-17:00");
      expect(configured.text).not.toMatch(/24 hours|24 heures|7 days a week|7 jours/i);
      const returns = await one("returns", locale, build(state));
      expect(returns.text).not.toMatch(/24 hours|24 heures|7 days a week|7 jours/i);
    }

    state.settings!.supportContact = { phone: "+250 700 000 000" };
    expect((await one("support-hours", "en", build(state))).text).not.toMatch(/24 hours|7 days a week/);

    // Changing the boilerplate does not withdraw the returns answer: it is excluded from
    // the fingerprint, and the answer never states it.
    // (businessContact.hours feeds both policies.ts and the ignore list, so both move.)
    const newHours = "09:00 to 17:00, Monday to Friday";
    const edited = policiesWith(businessContact.hours, newHours);
    const returns = await one("returns", "en", build(state, { policies: edited, ignoredBoilerplate: [newHours] }));
    expect(returns.text).toContain("seven calendar days");
    // A change to wording outside the boilerplate still does.
    const worded = policiesWith("unopened and in its original packaging", "in any condition");
    expect((await one("returns", "en", build(state, { policies: worded }))).text).not.toContain("seven calendar days");
  });

  it("uses dispatch hours for dispatch only, never as opening hours", async () => {
    const state = freshState();
    const src = build(state);
    const dispatch = await one("dispatch-hours", "en", src);
    expect(dispatch.text).toContain("Mon-Sat 08:00-18:00");
    expect(dispatch.text).toContain("not the shop’s opening hours");
    for (const locale of LOCALES) {
      const opening = await one("opening-hours", locale, src);
      expect(opening.text).not.toContain("08:00");
      expect(opening.text).not.toContain("09:00");
      expect(opening.text).not.toMatch(/\d{1,2}[:h]\d{2}/);
      expect(opening.text).toMatch(locale === "en" ? /has not published opening hours/ : /n’a pas publié d’horaires d’ouverture/);
    }
    // Opening hours need no live read at all.
    const before = { ...state.calls };
    await one("opening-hours", "en", src);
    expect(state.calls).toEqual(before);

    state.dispatchHours = { text: "  " };
    expect((await one("dispatch-hours", "en", src)).text).toContain("has not published dispatch hours");
    state.dispatchHours = ["Mon"];
    expect((await one("dispatch-hours", "en", src)).text).toContain("has not published dispatch hours");
    state.dispatchHours = { text: "Mon-Sat 08:00-18:00" };
    state.dispatchFails = true;
    expect((await one("dispatch-hours", "fr", src)).text).toContain("n’a pas publié d’horaires d’expédition");
    state.dispatchFails = false;
    state.settingsFails = true;
    expect((await one("dispatch-hours", "en", src)).text).toContain("has not published dispatch hours");
  });

  it("falls back to the labelled English original when a free-text hours setting changes", async () => {
    const state = freshState();
    state.settings!.supportContact = { phone: "+250 700 000 000", hours: "Mon-Fri 09:00-17:00" };
    const translations = [
      reviewedTranslation("supportContact.hours", "Mon-Fri 09:00-17:00", "Du lundi au vendredi, 9 h–17 h"),
      reviewedTranslation("dispatchLocation.hours", "Mon-Sat 08:00-18:00", "Du lundi au samedi, 8 h–18 h"),
    ];
    const src = build(state, { translations });
    expect((await one("support-hours", "fr", src)).text).toContain("Du lundi au vendredi, 9 h–17 h");
    expect((await one("dispatch-hours", "fr", src)).text).toContain("Du lundi au samedi, 8 h–18 h");

    state.settings!.supportContact = { phone: "+250 700 000 000", hours: "Mon-Fri 08:00-17:00" };
    const changed = await one("support-hours", "fr", src);
    expect(changed.text).not.toContain("Du lundi au vendredi");
    expect(changed.text).toContain("« Mon-Fri 08:00-17:00 » (texte d’origine, en anglais)");
    expect((await one("support-hours", "en", src)).text).toContain("Mon-Fri 08:00-17:00");

    // A translation for the same text under another field never applies.
    const crossed = build(state, {
      translations: [reviewedTranslation("dispatchLocation.hours", "Mon-Fri 08:00-17:00", "Autre champ")],
    });
    expect((await one("support-hours", "fr", crossed)).text).not.toContain("Autre champ");
  });

  it("does not use an unreviewed or incomplete translation", async () => {
    const state = freshState();
    const english = "Mon-Fri 09:00-17:00";
    state.settings!.supportContact = { phone: "+250 700 000 000", hours: english };
    const draft = reviewedTranslation("supportContact.hours", english, "Brouillon", { status: "draft" });
    const nameless = reviewedTranslation("supportContact.hours", english, "Sans relecteur", { reviewer: " " });
    const dateless = reviewedTranslation("supportContact.hours", english, "Sans date", { reviewedOn: undefined });
    for (const t of [draft, nameless, dateless]) {
      const answer = await one("support-hours", "fr", build(state, { translations: [t] }));
      expect(answer.text).toContain("texte d’origine, en anglais");
      expect(answer.text).not.toContain(t.fr);
    }
    // Synthetic evaluation may read the draft translation.
    const evaluated = await one("support-hours", "fr", build(state, { translations: [draft] }), true);
    expect(evaluated.text).toContain("Brouillon");
  });

  it("never re-expands or breaks on odd free text", async () => {
    const state = freshState();
    state.settings!.supportContact = { phone: "1", hours: "{methods} $& $1 {hours}" };
    const answer = await one("support-hours", "en", build(state));
    expect(answer.text).toContain("{methods} $& $1 {hours}.");
    state.settings!.supportContact = { phone: "1", hours: "x".repeat(241) };
    expect((await one("support-hours", "en", build(state))).text).toContain("has not published support hours");
  });

  it("routes private order questions to existing access without asking for identifiers", async () => {
    const state = freshState();
    for (const locale of LOCALES) {
      const answer = await one("order", locale, build(state));
      expect(answer.href).toBe("/order-access");
      expect(answer.text).toMatch(locale === "en" ? /never ask for an order reference/ : /ne demande jamais de référence/);
    }
    expect(state.calls).toEqual({ settings: 0, dispatchHours: 0, paymentMethods: 0 });
  });

  it("gives treatment requests a fixed answer that promises no label or ingredient facts", async () => {
    const state = freshState();
    const en = await one("health", "en", build(state));
    expect(en.text).toContain("can’t advise on skin conditions, allergies or treatments");
    // Cards show brand, title, option and price only, so the answer must not offer label facts.
    expect(en.text).not.toMatch(/label|ingredient/i);
    expect(en.text).toContain("pharmacist");
    expect(en.text).not.toMatch(/\b(cures?|heals?)\b.*\bwill\b/);
    const fr = await one("health", "fr", build(state));
    expect(fr.text).toContain("Je ne peux pas vous conseiller");
    expect(fr.text).not.toMatch(/étiquette|ingrédient/i);
    expect(fr.text).toContain("pharmacien");
    expect(state.calls).toEqual({ settings: 0, dispatchHours: 0, paymentMethods: 0 });
  });
});

describe("combined requests and data reads", () => {
  it("answers several topics independently, in request order, once each", async () => {
    const state = freshState();
    const answers = await resolveHelpAnswers(
      ["payment", "support-hours", "payment", "delivery", "dispatch-hours"],
      "en",
      build(state),
    );
    expect(answers.map((a) => a.topic)).toEqual(["payment", "support-hours", "delivery", "dispatch-hours"]);
    expect(await resolveHelpAnswers([], "en", build(state))).toEqual([]);
  });

  it("isolates one failing topic from the others", async () => {
    const state = freshState();
    state.methodsFail = true;
    const answers = await resolveHelpAnswers(["payment", "returns"], "en", build(state));
    expect(answers[0]?.text).toContain("can’t confirm which mobile-money methods");
    expect(answers[1]?.text).toContain("seven calendar days");
  });

  it("reads only what the requested topics need, settings at most once", async () => {
    const state = freshState();
    await resolveHelpAnswers(["returns", "opening-hours", "order", "health"], "en", build(state));
    expect(state.calls).toEqual({ settings: 0, dispatchHours: 0, paymentMethods: 0 });

    await resolveHelpAnswers(["payment"], "en", build(state));
    expect(state.calls).toEqual({ settings: 0, dispatchHours: 0, paymentMethods: 1 });

    await resolveHelpAnswers(["delivery", "support-hours", "dispatch-hours"], "fr", build(state));
    expect(state.calls).toEqual({ settings: 1, dispatchHours: 1, paymentMethods: 1 });
  });
});

describe("synthetic draft evaluation", () => {
  it("shows draft wording when asked, but still checks the source", async () => {
    const state = freshState();
    const drafts = build(state, {}, false);
    const draft = await one("returns", "en", drafts, true);
    expect(draft.text).toContain("seven calendar days");

    const stale = build(state, { policies: policiesWith("seven calendar days", "ten calendar days") }, false);
    const withdrawn = await one("returns", "en", stale, true);
    expect(withdrawn.text).not.toContain("seven");
    expect(withdrawn.text).toContain("can’t give a reviewed answer");
  });

  it("reads draft wording through the exported entry point in test, not in production", async () => {
    const answers = await answerTopicsForEvaluation(["opening-hours", "order"], "fr");
    expect(answers.map((a) => a.text)).toEqual([
      ANSWER_PAIRS[5]?.variants.base?.fr.text,
      ANSWER_PAIRS[6]?.variants.base?.fr.text,
    ]);

    vi.stubEnv("APP_ENV", "production");
    expect(() => answerTopicsForEvaluation(["order"], "en")).toThrow(/local or test/);
    vi.stubEnv("APP_ENV", "staging");
    expect(() => answerTopicsForEvaluation(["order"], "en")).toThrow(/local or test/);
    vi.stubEnv("APP_ENV", "local");
    await expect(answerTopicsForEvaluation(["order"], "en")).resolves.toHaveLength(1);
  });
});
