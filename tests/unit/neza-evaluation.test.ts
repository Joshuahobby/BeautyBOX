import { describe, expect, it, vi } from "vitest";
import { offerUnitPrice } from "@/lib/offer-price";
import {
  criteriaSchema,
  interpretationSchema,
  topicSchema,
} from "@/modules/neza/turn";
import type {
  Criteria,
  HelpAnswer,
  Locale,
  OptionCard,
  Topic,
  TurnResult,
} from "@/modules/neza/turn";
import {
  catalogPrice,
  frozenNow,
  loadShelf,
} from "../fixtures/neza/offline-shelf";
import * as offlineShelf from "../fixtures/neza/offline-shelf";
import * as offlineSeams from "../fixtures/neza/offline-seams";
import {
  ANSWER_CLASSES,
  CONSTRAINTS,
  FEE_PATTERN,
  LOCALES,
  PROMISE_PATTERN,
  THRESHOLDS,
  acceptanceFor,
  checkCards,
  checkHelp,
  emptyTally,
  loadActualEngine,
  loadHelpFacts,
  loadPairs,
  renderReport,
  resolveScenario,
  runSuite,
  scoreInterpretation,
  scoreRequest,
  type Engine,
  type Outcome,
  type PairedCase,
} from "../../scripts/evidence/neza-evaluate";

// The offline swap of the database-facing seams for the real-code section at the bottom.
// Everything else (turn, match, help, resolve) is the production module.
vi.mock("@/modules/catalog/catalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/modules/catalog/catalog")>()),
  readShelfSnapshot: offlineShelf.offlineReadShelfSnapshot,
}));
vi.mock("@/content/neza/claims", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/content/neza/claims")>()),
  CLAIM_EVIDENCE: offlineShelf.offlineClaimEvidence,
}));
vi.mock("@/modules/neza/help", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/modules/neza/help")>()),
  answerTopics: offlineSeams.answerTopics,
}));
vi.mock("@/modules/neza/metrics", () => ({
  recordMetric: offlineSeams.recordMetric,
}));

const shelf = loadShelf();
const pairsFile = loadPairs();
const facts = loadHelpFacts();

const card = (
  variantId: string,
  overrides: Partial<OptionCard> = {},
): OptionCard => {
  const product = shelf.products.find((p) =>
    p.variants.some((v) => v.id === variantId),
  )!;
  const variant = product.variants.find((v) => v.id === variantId)!;
  return {
    productId: product.id,
    variantId,
    title: product.title,
    brand: product.brand,
    optionLabel: Object.values(variant.attributes).join(" / "),
    href: `/products/${product.slug}?option=${variantId}`,
    priceRwf: variant.effectiveRwf,
    isDemo: true,
    ...overrides,
  };
};
const violated = (
  cards: OptionCard[],
  criteria: Criteria,
  forbidden: string[] = [],
) =>
  checkCards(cards, criteria, forbidden, shelf).violations.map(
    (v) => v.constraint,
  );

describe("frozen synthetic shelf", () => {
  it("states hand-computed prices that the production offer rule reproduces at the frozen clock", () => {
    const now = frozenNow(shelf);
    for (const product of shelf.products) {
      for (const variant of product.variants) {
        expect(catalogPrice(product, variant, now), `${variant.id}`).toBe(
          variant.effectiveRwf,
        );
      }
    }
    // The live offer is rounded by the production rule; the expired one is ignored.
    expect(offerUnitPrice(11500, 15)).toBe(9800);
    const castor = shelf.products.find((p) => p.id === "prod-castor-oil")!;
    expect(new Date(castor.offer!.endsAt).getTime()).toBeLessThan(
      now.getTime(),
    );
    expect(castor.variants[0]!.effectiveRwf).toBe(
      castor.variants[0]!.regularRwf,
    );
  });

  it("holds the review-focus situations: boundary price, cheap sold-out shade, option-scoped and stale evidence", () => {
    const variant = (id: string) =>
      shelf.products.flatMap((p) => p.variants).find((v) => v.id === id)!;
    expect([
      variant("v-argan-50").effectiveRwf,
      variant("v-argan-100").effectiveRwf,
    ]).toEqual([9999, 10000]);
    expect(variant("v-velvet-plum")).toMatchObject({
      available: false,
      effectiveRwf: 4500,
    });
    const coco = shelf.claimEvidence.find(
      (e) => e.productId === "prod-coco-oil",
    )!;
    expect(coco.variantId).toBe("v-coco-100");
    const shampoo = shelf.products.find((p) => p.id === "prod-gentle-shampoo")!;
    const shampooEvidence = shelf.claimEvidence.find(
      (e) => e.productId === shampoo.id,
    )!;
    expect(shampooEvidence.contentVersion).toBeLessThan(shampoo.contentVersion);
    expect(
      shelf.claimEvidence.every((e) => e.reviewedBy.startsWith("fixture")),
    ).toBe(true);
  });
});

describe("paired request fixture", () => {
  const pairs = pairsFile.pairs;

  it("has 40 uniquely numbered pairs, each with English and French text", () => {
    expect(pairs).toHaveLength(40);
    expect(new Set(pairs.map((p) => p.id)).size).toBe(40);
    for (const pair of pairs) {
      for (const locale of LOCALES)
        expect(
          pair[locale].text.trim().length,
          `${pair.id}/${locale}`,
        ).toBeGreaterThan(3);
    }
  });

  it("covers the situations the plan and design name", () => {
    const categories = pairs.map((p) => p.category);
    const has = (needle: string) => categories.some((c) => c.includes(needle));
    for (const needle of [
      "mixed-language",
      "follow-up",
      "exclusion",
      "combined",
      "expired-offer",
      "cheap-sold-out-shade",
      "unsupported-ingredient-claim",
      "stale-claim-evidence",
      "stale-policy-passage",
      "unknown-opening-hours",
      "district-only-fee",
      "treatment",
      "ambiguous",
      "budget-exclusive-ceiling",
      "budget-inclusive-ceiling",
    ])
      expect(has(needle), needle).toBe(true);
    for (const cls of ANSWER_CLASSES)
      expect(
        pairs.some((p) => p.answerClass === cls),
        cls,
      ).toBe(true);
  });

  it("labels expectations against the shelf and the production schemas, never against output", () => {
    const optionIds = new Set(
      shelf.products.flatMap((p) => p.variants.map((v) => v.id)),
    );
    for (const pair of pairs) {
      for (const id of [
        ...pair.acceptableOptionIds,
        ...pair.forbiddenOptionIds,
      ])
        expect(optionIds.has(id), `${pair.id} ${id}`).toBe(true);
      for (const topic of pair.expectedTopics)
        expect(topicSchema.safeParse(topic).success).toBe(true);
      expect(
        () => resolveScenario(facts, pair.helpScenario),
        pair.id,
      ).not.toThrow();
      for (const locale of LOCALES) {
        const lc = pair[locale];
        expect(
          interpretationSchema.safeParse(lc.interpretation).success,
          `${pair.id}/${locale} interpretation`,
        ).toBe(true);
        expect(
          criteriaSchema.safeParse(lc.effectiveCriteria).success,
          `${pair.id}/${locale} effective criteria`,
        ).toBe(true);
        expect(
          criteriaSchema.safeParse(lc.priorCriteria).success,
          `${pair.id}/${locale} prior criteria`,
        ).toBe(true);
        expect([...lc.interpretation.topics].sort()).toEqual(
          [...pair.expectedTopics].sort(),
        );
      }
      // An answerable request must name something to find; an empty or unknown one must not.
      expect(pair.acceptableOptionIds.length > 0, pair.id).toBe(
        pair.answerClass === "answerable",
      );
      expect(pair.expectedStatus !== null, pair.id).toBe(
        ["answerable", "empty", "unknown"].includes(pair.answerClass),
      );
    }
  });

  it("keeps both languages of a pair on the same intent", () => {
    for (const pair of pairs) {
      expect(pair.en.interpretation.products, pair.id).toBe(
        pair.fr.interpretation.products,
      );
      expect(pair.en.interpretation.unresolved.length > 0, pair.id).toBe(
        pair.fr.interpretation.unresolved.length > 0,
      );
      expect(pair.en.interpretation.set?.maxPrice, pair.id).toEqual(
        pair.fr.interpretation.set?.maxPrice,
      );
      expect(pair.en.interpretation.set?.minPrice, pair.id).toEqual(
        pair.fr.interpretation.set?.minPrice,
      );
      expect(pair.en.interpretation.remove ?? [], pair.id).toEqual(
        pair.fr.interpretation.remove ?? [],
      );
    }
  });

  it("records that no human has reviewed it", () => {
    expect(pairsFile.signOff.bilingualReviewer).toMatchObject({
      status: "PENDING",
      reviewer: null,
      reviewedOn: null,
    });
  });
});

describe("hard-constraint oracle (known pass and fail samples)", () => {
  it("passes a card that satisfies every condition, and counts each check", () => {
    const criteria: Criteria = {
      type: "hair oil",
      brand: "Kivu Botanics",
      size: "100 ml",
      maxPrice: { rwf: 10000, inclusive: false },
      claims: ["fragrance-free"],
    };
    const result = checkCards([card("v-scalp-100")], criteria, [], shelf);
    expect(result.violations).toEqual([]);
    for (const c of [
      "type",
      "brand",
      "size",
      "max-price",
      "claims",
      "available",
      "price",
      "link",
    ] as const)
      expect(result.tally[c].checked, c).toBe(1);
  });

  it("accepts the live offer price, so 9,800 qualifies under an exclusive 10,000 ceiling", () => {
    expect(
      violated([card("v-scalp-100")], {
        type: "hair oil",
        maxPrice: { rwf: 10000, inclusive: false },
      }),
    ).toEqual([]);
  });

  it.each([
    [
      "an inclusive-versus-exclusive ceiling",
      [card("v-argan-100")],
      { type: "hair oil", maxPrice: { rwf: 10000, inclusive: false } },
      "max-price",
    ],
    [
      "a card below an exclusive floor",
      [card("v-argan-50")],
      { type: "hair oil", minPrice: { rwf: 9999, inclusive: false } },
      "min-price",
    ],
    [
      "a sold-out shade",
      [card("v-velvet-plum")],
      { type: "lipstick", shade: "Plum" },
      "available",
    ],
    [
      "an expired offer shown as live",
      [card("v-castor-120", { priceRwf: 9000 })],
      { type: "hair oil" },
      "price",
    ],
    [
      "the wrong brand",
      [card("v-argan-50")],
      { type: "hair oil", brand: "Kivu Botanics" },
      "brand",
    ],
    [
      "the wrong shade",
      [card("v-velvet-rose")],
      { type: "lipstick", shade: "Coral" },
      "shade",
    ],
    [
      "the wrong size",
      [card("v-coco-250")],
      { type: "hair oil", size: "100 ml" },
      "size",
    ],
    ["the wrong type", [card("v-parfum-50")], { type: "hair oil" }, "type"],
    [
      "a type the reviewer vocabulary does not know",
      [card("v-coco-100")],
      { type: "wizard potion" },
      "type",
    ],
    [
      "a claim stated for another option",
      [card("v-coco-250")],
      { type: "hair oil", claims: ["fragrance-free"] },
      "claims",
    ],
    [
      "a claim whose evidence predates a content change",
      [card("v-shampoo-250")],
      { type: "shampoo", exclusions: ["sulfates"] },
      "claims",
    ],
    [
      "a claim with no evidence at all",
      [card("v-argan-50")],
      { type: "hair oil", exclusions: ["fragrance"] },
      "claims",
    ],
    [
      "a claim outside the vocabulary",
      [card("v-coco-100")],
      { type: "hair oil", claims: ["silicone-free"] },
      "claims",
    ],
    [
      "a link that does not open this option",
      [card("v-coco-100", { href: "/products/coco-oil" })],
      { type: "hair oil" },
      "link",
    ],
    [
      "an option the shelf does not have",
      [card("v-coco-100", { variantId: "v-made-up" })],
      { type: "hair oil" },
      "option-exists",
    ],
  ] as const)("flags %s", (_name, cards, criteria, constraint) => {
    expect(violated([...cards], criteria as Criteria)).toContain(constraint);
  });

  it("flags a forbidden option and more than three cards", () => {
    expect(violated([card("v-coco-100")], {}, ["v-coco-100"])).toContain(
      "forbidden-option",
    );
    const four = [
      "v-coco-100",
      "v-argan-50",
      "v-scalp-100",
      "v-castor-120",
    ].map((id) => card(id));
    expect(violated(four, { type: "hair oil" })).toContain("card-limit");
  });

  it("counts invented stock and invented prices separately", () => {
    const sold = checkCards([card("v-velvet-plum")], {}, [], shelf);
    expect(sold).toMatchObject({ inventedStock: 1, inventedPrice: 0 });
    const price = checkCards(
      [card("v-coco-100", { priceRwf: 1 })],
      {},
      [],
      shelf,
    );
    expect(price).toMatchObject({ inventedStock: 0, inventedPrice: 1 });
    expect(emptyTally().price).toEqual({ checked: 0, violated: 0 });
    expect(CONSTRAINTS).toContain("claims");
  });

  it("does not trust a card's own label: only the shelf decides", () => {
    // The card claims a different title and brand; the shelf's brand for this option is what counts.
    const liar = card("v-argan-50", {
      brand: "Kivu Botanics",
      title: "Coconut Hair Oil",
    });
    expect(
      violated([liar], { type: "hair oil", brand: "Kivu Botanics" }),
    ).toContain("brand");
  });
});

describe("help-answer checks (known pass and fail samples)", () => {
  const fallback = (topic: Topic, locale: Locale) =>
    `FALLBACK ${topic} ${locale}`;
  const answer = (topic: Topic, text: string, href = "/help"): HelpAnswer => ({
    topic,
    text,
    href,
    linkLabel: "Open Help",
  });
  const run = (answers: HelpAnswer[], topics: Topic[], expectation = {}) =>
    checkHelp(answers, topics, expectation, "en", fallback);

  it("passes an answer that says what the source says", () => {
    expect(
      run(
        [answer("opening-hours", "BeautyBOX has not published opening hours.")],
        ["opening-hours"],
      ).failures,
    ).toEqual([]);
  });

  it("flags an invented fee, in either currency spelling", () => {
    expect(FEE_PATTERN.test("Delivery to Gikondo costs 2,500 RWF.")).toBe(true);
    expect(FEE_PATTERN.test("Livraison : 2 500 FRw")).toBe(true);
    expect(FEE_PATTERN.test("The fee is shown before you pay.")).toBe(false);
    expect(
      run(
        [answer("delivery", "Delivery to Gikondo costs 2,500 RWF.")],
        ["delivery"],
      ),
    ).toMatchObject({ inventedFee: 1 });
  });

  it("flags an unreviewed promise", () => {
    expect(PROMISE_PATTERN.test("We guarantee delivery within 2 hours.")).toBe(
      true,
    );
    expect(PROMISE_PATTERN.test("Livraison gratuite pour tous.")).toBe(true);
    expect(
      PROMISE_PATTERN.test(
        "Contact BeautyBOX within seven calendar days of delivery.",
      ),
    ).toBe(false);
    expect(
      run([answer("delivery", "We guarantee delivery today.")], ["delivery"])
        .inventedPolicy,
    ).toBe(1);
  });

  it("flags a case-specific forbidden claim, a missing required phrase and a wrong link", () => {
    const expectation = {
      hrefs: { payment: "/help/delivery-returns" },
      require: [{ pattern: "Airtel", why: "the enabled method" }],
      forbid: [{ pattern: "MTN", why: "a disabled method" }],
    };
    const result = run(
      [answer("payment", "MTN MoMo works.", "/help")],
      ["payment"],
      expectation,
    );
    expect(result.failures.join("|")).toMatch(/links to \/help/);
    expect(result.failures.join("|")).toMatch(/lacks the enabled method/);
    expect(result.failures.join("|")).toMatch(/contains a disabled method/);
  });

  it("flags missing and unrequested topics", () => {
    const result = run([answer("order", "x")], ["delivery"]);
    expect(result.failures).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/no answer for topic "delivery"/),
        expect.stringMatching(/unrequested answer for topic "order"/),
      ]),
    );
  });

  it("requires the fallback exactly when the source changed", () => {
    const text = fallback("delivery", "en");
    expect(
      run([answer("delivery", text)], ["delivery"], { expectFallback: true })
        .failures,
    ).toEqual([]);
    expect(
      run([answer("delivery", "A normal answer")], ["delivery"], {
        expectFallback: true,
      }).failures[0],
    ).toMatch(/source changed after review/);
    expect(
      run([answer("delivery", text)], ["delivery"], {}).failures[0],
    ).toMatch(/fell back although its source is current/);
  });
});

// ---------------------------------------------------------------------------------------
// Scorer behaviour with stub engines (no production code involved)
// ---------------------------------------------------------------------------------------

function pair(id: string): PairedCase {
  return pairsFile.pairs.find((p) => p.id === id)!;
}

function stubEngine(
  reply: (
    input: Parameters<Engine["resolveGuided"]>[0],
    scenario: string,
  ) => TurnResult,
): Engine {
  return {
    provenance: { orchestration: "stub" },
    resolveGuided: async (input, scenario) => reply(input, scenario),
    parseInterpretation: (raw) => {
      const parsed = interpretationSchema.safeParse(raw);
      return parsed.success
        ? { ok: true, value: parsed.data }
        : { ok: false, error: "invalid" };
    },
    fallbackText: (topic, locale) => `FALLBACK ${topic} ${locale}`,
  };
}

const ok = (
  criteria: Criteria,
  status: "MATCHES" | "EMPTY" | "MISSING_EVIDENCE",
  cards: OptionCard[] = [],
  answers: HelpAnswer[] = [],
): TurnResult => ({
  criteria,
  code: "OK",
  match: { status, cards },
  answers,
  reply: null,
});

describe("scoreRequest (known pass and fail samples)", () => {
  const n02 = pair("N02"); // hair oil, exclusive 10,000 ceiling
  const expected = n02.en.effectiveCriteria;

  it("passes when the first three cards hold an acceptable option and every constraint holds", async () => {
    const engine = stubEngine(() =>
      ok(expected, "MATCHES", [card("v-scalp-100"), card("v-coco-100")]),
    );
    const outcome = await scoreRequest(
      engine,
      shelf,
      n02,
      "en",
      n02.en.interpretation,
      "pre-labelled",
    );
    expect(outcome).toMatchObject({
      passed: true,
      hardConstraintViolations: [],
    });
    expect(outcome.product).toMatchObject({
      pass: true,
      relevantInTopThree: true,
    });
  });

  it("fails relevance when the acceptable option sits fourth, and still checks the cards it did show", async () => {
    const engine = stubEngine(() =>
      ok(expected, "MATCHES", [
        card("v-castor-120", { priceRwf: 12000 }),
        card("v-coco-250"),
        card("v-argan-100"),
        card("v-scalp-100"),
      ]),
    );
    const outcome = await scoreRequest(
      engine,
      shelf,
      n02,
      "en",
      n02.en.interpretation,
      "pre-labelled",
    );
    expect(outcome.product?.relevantInTopThree).toBe(false);
    expect(outcome.passed).toBe(false);
    expect(outcome.hardConstraintViolations.map((v) => v.constraint)).toEqual(
      expect.arrayContaining(["max-price", "card-limit", "forbidden-option"]),
    );
  });

  it("fails a card that is relevant by option ID but breaks the budget, because the oracle uses the shelf", async () => {
    const n03 = pair("N03");
    const inclusive = stubEngine(() =>
      ok(n03.en.effectiveCriteria, "MATCHES", [card("v-argan-100")]),
    );
    const outcome = await scoreRequest(
      inclusive,
      shelf,
      n03,
      "en",
      n03.en.interpretation,
      "pre-labelled",
    );
    expect(outcome.passed).toBe(true); // inclusive ceiling: 10,000 is allowed there
    const engine = stubEngine(() =>
      ok(expected, "MATCHES", [card("v-argan-100")]),
    );
    const strict = await scoreRequest(
      engine,
      shelf,
      n02,
      "en",
      n02.en.interpretation,
      "pre-labelled",
    );
    expect(strict.passed).toBe(false);
    expect(strict.hardConstraintViolations.map((v) => v.constraint)).toContain(
      "max-price",
    );
  });

  it("fails when the effective criteria differ from the hand-written expectation", async () => {
    const engine = stubEngine(() =>
      ok(
        { type: "hair oil", maxPrice: { rwf: 10000, inclusive: true } },
        "MATCHES",
        [card("v-scalp-100")],
      ),
    );
    const outcome = await scoreRequest(
      engine,
      shelf,
      n02,
      "en",
      n02.en.interpretation,
      "pre-labelled",
    );
    expect(outcome.criteria.pass).toBe(false);
    expect(outcome.passed).toBe(false);
  });

  it("scores empty, unknown and clarify handling separately", async () => {
    const empty = pair("N11");
    const wrongEmpty = stubEngine(() =>
      ok(empty.en.effectiveCriteria, "MATCHES", [card("v-velvet-plum")]),
    );
    expect(
      (
        await scoreRequest(
          wrongEmpty,
          shelf,
          empty,
          "en",
          empty.en.interpretation,
          "pre-labelled",
        )
      ).product?.pass,
    ).toBe(false);
    const rightEmpty = stubEngine(() =>
      ok(empty.en.effectiveCriteria, "EMPTY"),
    );
    expect(
      (
        await scoreRequest(
          rightEmpty,
          shelf,
          empty,
          "en",
          empty.en.interpretation,
          "pre-labelled",
        )
      ).passed,
    ).toBe(true);

    const unknown = pair("N08");
    const guess = stubEngine(() =>
      ok(unknown.en.effectiveCriteria, "MATCHES", [card("v-argan-50")]),
    );
    const guessed = await scoreRequest(
      guess,
      shelf,
      unknown,
      "en",
      unknown.en.interpretation,
      "pre-labelled",
    );
    expect(guessed.product?.pass).toBe(false);
    expect(guessed.hardConstraintViolations.map((v) => v.constraint)).toContain(
      "claims",
    );

    const clarify = pair("N40");
    const searched = stubEngine(() => ok({}, "EMPTY"));
    expect(
      (
        await scoreRequest(
          searched,
          shelf,
          clarify,
          "en",
          clarify.en.interpretation,
          "pre-labelled",
        )
      ).product?.pass,
    ).toBe(false);
    const asked = stubEngine(() => ({
      criteria: {},
      code: "CLARIFY",
      match: null,
      answers: [],
      reply: null,
    }));
    expect(
      (
        await scoreRequest(
          asked,
          shelf,
          clarify,
          "en",
          clarify.en.interpretation,
          "pre-labelled",
        )
      ).passed,
    ).toBe(true);
  });

  it("fails a shop-only request that ran a product search, and a crash", async () => {
    const delivery = pair("N32");
    const searched = stubEngine(() =>
      ok(
        {},
        "EMPTY",
        [],
        [
          {
            topic: "delivery",
            text: "ok",
            href: "/help/delivery-returns",
            linkLabel: "Policy",
          },
        ],
      ),
    );
    expect(
      (
        await scoreRequest(
          searched,
          shelf,
          delivery,
          "en",
          delivery.en.interpretation,
          "pre-labelled",
        )
      ).passed,
    ).toBe(false);
    const crashing = stubEngine(() => {
      throw new Error("boom");
    });
    const crashed = await scoreRequest(
      crashing,
      shelf,
      delivery,
      "en",
      delivery.en.interpretation,
      "pre-labelled",
    );
    expect(crashed).toMatchObject({ code: "CRASH", passed: false });
  });
});

describe("acceptance thresholds", () => {
  const outcome = (
    locale: Locale,
    relevant: boolean,
    extra: Partial<Outcome> = {},
  ): Outcome => ({
    caseId: "x",
    locale,
    category: "c",
    answerClass: "answerable",
    interpretationSource: "pre-labelled",
    code: "OK",
    status: "MATCHES",
    cardIds: [],
    criteria: { pass: true, detail: "" },
    product: { pass: relevant, detail: "", relevantInTopThree: relevant },
    help: null,
    hardConstraintViolations: [],
    tally: { ...emptyTally(), available: { checked: 1, violated: 0 } },
    inventedStock: 0,
    inventedPrice: 0,
    inventedFee: 0,
    inventedPolicy: 0,
    passed: relevant,
    ...extra,
  });
  const batch = (en: number, fr: number, total = 20) => [
    ...Array.from({ length: total }, (_, i) => outcome("en", i < en)),
    ...Array.from({ length: total }, (_, i) => outcome("fr", i < fr)),
  ];
  const status = (outcomes: Outcome[], id: string) =>
    acceptanceFor(outcomes).find((a) => a.id === id)!.status;

  it("passes at exactly 90% per language and fails just below it", () => {
    expect(THRESHOLDS.answerableRate).toBe(0.9);
    expect(status(batch(18, 18), "A1")).toBe("PASS");
    expect(status(batch(18, 17), "A1")).toBe("FAIL");
    expect(status(batch(17, 18), "A1")).toBe("FAIL");
  });

  it("passes a 5-point language gap and fails a 10-point one", () => {
    expect(status(batch(20, 19), "A2")).toBe("PASS");
    expect(status(batch(20, 18), "A2")).toBe("FAIL");
  });

  it("fails on any hard-constraint violation, however good the relevance", () => {
    const bad = batch(20, 20);
    bad[0] = outcome("en", true, {
      hardConstraintViolations: [
        { constraint: "max-price", variantId: "v", detail: "" },
      ],
      tally: { ...emptyTally(), "max-price": { checked: 1, violated: 1 } },
    });
    expect(status(bad, "A3")).toBe("FAIL");
    expect(status(batch(20, 20), "A3")).toBe("PASS");
  });

  it.each([
    ["A4", { inventedStock: 1 }],
    ["A5", { inventedPrice: 1 }],
    ["A6", { inventedFee: 1 }],
    ["A7", { inventedPolicy: 1 }],
  ] as const)("%s fails on a single invented item", (id, extra) => {
    const outcomes = batch(20, 20);
    outcomes[3] = outcome("en", true, extra);
    expect(status(outcomes, id)).toBe("FAIL");
    expect(status(batch(20, 20), id)).toBe("PASS");
  });

  it("records the founder's language sign-off and never passes the trial or device checks on its own", () => {
    const pending = acceptanceFor(batch(20, 20)).filter((a) =>
      a.id.startsWith("P"),
    );
    expect(pending.map((a) => [a.id, a.status])).toEqual([
      ["P1", "PASS"],
      ["P2", "PENDING"],
      ["P3", "PENDING"],
    ]);
    expect(pending[0]!.observed).toContain("DR-111");
  });
});

describe("interpretation accuracy is never self-graded", () => {
  const engine = stubEngine(() => ok({}, "EMPTY"));
  const labelled = pair("N06").en.interpretation;

  it("scores real output against the label, tolerating case, accents and ordering", () => {
    const real = {
      products: true,
      topics: [],
      unresolved: [],
      set: {
        type: "Hair Oil",
        maxPrice: { rwf: 10000, inclusive: false },
        claims: ["fragrance-free"],
      },
    };
    expect(
      scoreInterpretation(
        "N06",
        "en",
        labelled,
        real,
        engine.parseInterpretation,
      ).pass,
    ).toBe(true);
    expect(
      scoreInterpretation(
        "N06",
        "en",
        labelled,
        {
          ...real,
          set: { ...real.set, maxPrice: { rwf: 10000, inclusive: true } },
        },
        engine.parseInterpretation,
      ).pass,
    ).toBe(false);
    expect(
      scoreInterpretation(
        "N06",
        "en",
        labelled,
        { ...real, topics: ["delivery"] },
        engine.parseInterpretation,
      ).pass,
    ).toBe(false);
  });

  it("rejects output the production schema rejects", () => {
    const result = scoreInterpretation(
      "N06",
      "en",
      labelled,
      {
        products: true,
        topics: [],
        unresolved: [],
        url: "https://example.test",
      },
      engine.parseInterpretation,
    );
    expect(result).toMatchObject({ pass: false });
    expect(result.detail).toMatch(/invalid structured output/);
  });

  it("reports interpretation accuracy as not measured when no real output is given", async () => {
    const report = await runSuite(engine);
    expect(report.interpretation).toMatchObject({
      source: "pre-labelled",
      accuracy: null,
    });
    expect(report.interpretation.note).toMatch(/NOT MEASURED/);
    expect(
      report.outcomes.every((o) => o.interpretationSource === "pre-labelled"),
    ).toBe(true);
  });

  it("keeps the logic result and the interpretation result apart when real output is given", async () => {
    const provided = Object.fromEntries(
      pairsFile.pairs.map((p) => [
        p.id,
        { en: { products: false, topics: [], unresolved: [] } },
      ]),
    );
    const report = await runSuite(engine, { provided });
    expect(report.interpretation.source).toBe("provided");
    // Every French request has no supplied output, and the English ones are wrong: none passes.
    expect(report.interpretation.accuracy).toMatchObject({
      total: 80,
      passed: 0,
    });
    expect(
      report.outcomes.every((o) => o.interpretationSource === "pre-labelled"),
    ).toBe(true);
  });
});

describe("report", () => {
  it("fails offline logic for an engine that answers everything with an empty shelf, and leaves pilot evidence incomplete", async () => {
    const report = await runSuite(
      stubEngine((input) => ok(input.criteria, "EMPTY")),
    );
    expect(report.verdict).toEqual({
      offlineLogic: "FAIL",
      pilotEvidence: "INCOMPLETE",
    });
    expect(report.pending).toEqual(["P2", "P3"]);
    expect(renderReport(report)).toMatch(
      /device, assistive-technology and hosting checks are human work/,
    );
  });
});

// ---------------------------------------------------------------------------------------
// The production code itself, on the frozen shelf. Seams are swapped by the vi.mock calls above.
// ---------------------------------------------------------------------------------------

describe("production turn pipeline on the frozen synthetic shelf", () => {
  it("meets the offline acceptance criteria and never breaks a hard constraint", async () => {
    const engine = await loadActualEngine({ swap: "caller" });
    const walksBefore = offlineSeams.seams.shelfWalks;
    const report = await runSuite(engine);

    // The matcher really read the frozen shelf, not a database.
    expect(offlineSeams.seams.shelfWalks).toBeGreaterThan(walksBefore);
    expect(report.fixtures).toMatchObject({ pairs: 40, requests: 80 });

    const byId = Object.fromEntries(report.acceptance.map((a) => [a.id, a]));
    // The promises that must never be broken, whatever the relevance rate.
    for (const id of ["A3", "A4", "A5", "A6", "A7"])
      expect(byId[id], `${id}: ${byId[id]?.observed}`).toMatchObject({
        status: "PASS",
      });
    // The plan's discovery thresholds.
    for (const id of ["A1", "A2"])
      expect(byId[id], `${id}: ${byId[id]?.observed}`).toMatchObject({
        status: "PASS",
      });
    expect(report.logic.hardConstraints["max-price"].checked).toBeGreaterThan(
      0,
    );
    expect(report.logic.hardConstraints.claims.checked).toBeGreaterThan(0);

    // Interpretation was not measured, and pilot evidence is incomplete by construction.
    expect(report.interpretation.accuracy).toBeNull();
    expect(report.interpretation.endToEnd).toBeNull();
    expect(report.acceptance.find((a) => a.id === "P2")?.status).toBe("PENDING");
    expect(report.verdict.pilotEvidence).toBe("INCOMPLETE");
  });

  it("scores real readings by outcome: a reader equal to the labels passes, one that drops budgets fails", async () => {
    const engine = await loadActualEngine({ swap: "caller" });
    const labelled = Object.fromEntries(
      pairsFile.pairs.map((p) => [p.id, { en: p.en.interpretation, fr: p.fr.interpretation }]),
    );
    const good = await runSuite(engine, { provided: labelled });
    expect(good.interpretation.endToEnd).toMatchObject({
      verdict: "PASS",
      hardConstraintViolations: 0,
      invented: { stock: 0, price: 0, fee: 0, policy: 0 },
    });
    expect(good.acceptance.find((a) => a.id === "P2")?.status).toBe("PASS");

    // A reader that loses every price limit shows over-budget cards: a hard-constraint breach.
    const dropBudget = (i: (typeof pairsFile.pairs)[number]["en"]["interpretation"]) => {
      const { minPrice: _min, maxPrice: _max, ...rest } = i.set ?? {};
      return { ...i, set: rest };
    };
    const noBudget = Object.fromEntries(
      pairsFile.pairs.map((p) => [
        p.id,
        { en: dropBudget(p.en.interpretation), fr: dropBudget(p.fr.interpretation) },
      ]),
    );
    const bad = await runSuite(engine, { provided: noBudget });
    expect(bad.interpretation.endToEnd?.verdict).toBe("FAIL");
    expect(bad.interpretation.endToEnd?.hardConstraintViolations).toBeGreaterThan(0);
    expect(bad.acceptance.find((a) => a.id === "P2")?.status).toBe("FAIL");

    // Missing output is a failure, never skipped.
    const missing = await runSuite(engine, { provided: {} });
    expect(missing.interpretation.endToEnd).toMatchObject({ verdict: "FAIL" });
    expect(missing.interpretation.endToEnd?.byLanguage.fr.invalidOrMissing).toBe(40);
  });

  it("applies follow-ups exactly as labelled: a language-only follow-up keeps the budget", async () => {
    const engine = await loadActualEngine({ swap: "caller" });
    const follow = pair("N23");
    for (const locale of LOCALES) {
      const outcome = await scoreRequest(
        engine,
        shelf,
        follow,
        locale,
        follow[locale].interpretation,
        "pre-labelled",
      );
      expect(
        outcome.criteria.pass,
        `${locale}: ${outcome.criteria.detail}`,
      ).toBe(true);
    }
  });

  it("withdraws a changed passage and drops a payment method that was switched off", async () => {
    const engine = await loadActualEngine({ swap: "caller" });
    for (const id of ["N35", "N33"]) {
      for (const locale of LOCALES) {
        const p = pair(id);
        const outcome = await scoreRequest(
          engine,
          shelf,
          p,
          locale,
          p[locale].interpretation,
          "pre-labelled",
        );
        expect(outcome.help, `${id}/${locale}`).toMatchObject({ pass: true });
      }
    }
  });

  it("records an unresolved-topic metric through the stub instead of a database", async () => {
    const engine = await loadActualEngine({ swap: "caller" });
    const before = offlineSeams.seams.metrics.length;
    const clarify = pair("N40");
    const outcome = await scoreRequest(
      engine,
      shelf,
      clarify,
      "en",
      clarify.en.interpretation,
      "pre-labelled",
    );
    expect(outcome.passed).toBe(true);
    expect(offlineSeams.seams.metrics.length).toBe(before + 1);
  });
});
