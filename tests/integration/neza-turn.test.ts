import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { format } from "node:util";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { answerSynthetic, interpretSynthetic } from "@/adapters/neza/interpreter";
import { POST as turn } from "@/app/api/v1/neza/turn/route";
import { POST as events } from "@/app/api/v1/neza/events/route";
import { createCategory, createProduct, seedBaseConfiguration } from "@/modules/dev/fixtures";
import { turnResultSchema, type TurnInput } from "@/modules/neza/turn";
import { GUEST_COOKIE } from "@/modules/session/guest-session";
import { db } from "@/server/db";
import { newCustomer, resetDatabase, startFreshRateLimitWindow } from "./harness";

vi.mock("@/adapters/neza/interpreter", { spy: true });

const profile = "synthetic-v1";
const guided = {
  kind: "guided", locale: "en", criteria: {},
  interpretation: { products: false, topics: ["delivery"], unresolved: [] },
} satisfies TurnInput;
const openEvent = { event: "PRODUCT_OPEN", locale: "fr" };

function typed(question = "delivery") {
  return { kind: "typed", locale: "en", criteria: {}, question, turnId: randomUUID(), disclosureVersion: profile } satisfies TurnInput;
}

let base: Awaited<ReturnType<typeof seedBaseConfiguration>>;
let token: string;

async function enable(allowance = 100_000n) {
  await db().settingsVersion.create({
    data: {
      ...base.settings, id: undefined, createdAt: undefined, supportContact: undefined,
      version: 2, nezaEnabled: true, nezaProfile: profile, nezaCurrency: "USD",
      nezaAllowanceMicros: allowance, reason: "Synthetic route test",
    },
  });
}

async function post(path: "turn" | "events", body: unknown, guest: string | null = token, origin = process.env.APP_ORIGIN!) {
  const url = new URL("/api/v1/neza/" + path, process.env.APP_ORIGIN);
  const request = new NextRequest(url, {
    method: "POST",
    headers: {
      origin, "content-type": "application/json",
      ...(guest ? { cookie: GUEST_COOKIE + "=" + guest } : {}),
    },
    body: JSON.stringify(body),
  });
  const response = await (path === "turn" ? turn : events)(request, { params: Promise.resolve({}) });
  expect(response.headers.get("Cache-Control")).toContain("no-store");
  return response;
}

async function resolveTurn(body: unknown, guest = token) {
  const response = await post("turn", body, guest);
  expect(response.status).toBe(200);
  return turnResultSchema.parse(await response.json());
}

beforeEach(async () => {
  vi.mocked(interpretSynthetic).mockClear();
  vi.mocked(answerSynthetic).mockClear();
  await resetDatabase();
  base = await seedBaseConfiguration();
  token = (await newCustomer()).token;
});

describe("Neza public routes", () => {
  it("refuses both endpoints before reading shopper input when disabled", async () => {
    expect((await post("turn", typed())).status).toBe(503);
    expect((await post("events", {})).status).toBe(503);
    expect(interpretSynthetic).not.toHaveBeenCalled();
    expect(await db().nezaReservation.count()).toBe(0);
    expect(await db().nezaDailyCounter.count()).toBe(0);
  });

  it("requires same-origin requests and a guest cookie for both endpoints", async () => {
    await enable();
    for (const [path, body] of [["turn", typed()], ["events", openEvent]] as const) {
      expect((await post(path, body, null)).status).toBe(401);
      expect((await post(path, body, token, "https://other.example")).status).toBe(403);
    }
    expect(await db().nezaReservation.count()).toBe(0);
    expect(await db().nezaDailyCounter.count()).toBe(0);
  });

  it("returns the matching option and a French help fallback in one free guided turn", async () => {
    await enable();
    await createCategory({ slug: "hair", title: "Hair care" });
    const oil = await createProduct({
      sellerId: base.seller.id, locationId: base.location.id, dataOrigin: "SYNTHETIC_DEMO",
      categorySlug: "hair", slug: "synthetic-hair-oil", title: "Synthetic Hair Oil",
      brand: "Test brand", description: "Synthetic product.",
      variants: [{ sku: "NZ-ROUTE-OIL", priceRwf: 4000, lots: [{ quantity: 1 }] }],
    });
    const result = await resolveTurn({
      ...guided, locale: "fr", criteria: { maxPrice: { rwf: 5000, inclusive: false } },
      interpretation: { ...guided.interpretation, products: true, set: { type: "hair oil" }, topics: ["returns"] },
    });
    expect(result).toMatchObject({
      code: "OK", criteria: { type: "hair oil", maxPrice: { rwf: 5000, inclusive: false } },
      match: { status: "MATCHES", cards: [{
        productId: oil.product.id, variantId: oil.variants[0]!.id, priceRwf: 4000,
        href: "/products/synthetic-hair-oil?option=" + oil.variants[0]!.id,
      }] },
      answers: [{ topic: "returns", sourceLocale: "en" }],
    });
    expect(await db().nezaReservation.count()).toBe(0);
  });

  it("requests a new disclosure for a stale or omitted revision before reserving", async () => {
    await enable();
    for (const disclosureVersion of ["obsolete-revision", undefined]) {
      expect((await resolveTurn({ ...typed(), disclosureVersion })).code).toBe("NOTICE_CHANGED");
    }
    expect(interpretSynthetic).not.toHaveBeenCalled();
    expect(await db().nezaReservation.count()).toBe(0);
  });

  it("screens sensitive text in both the question and carried criteria before reserving", async () => {
    await enable();
    const marker = "neza-fixture@example.invalid";
    for (const body of [typed("My email is " + marker), { ...typed(), criteria: { brand: marker } }]) {
      const result = await resolveTurn(body);
      expect(result.code).toBe("SENSITIVE");
      expect(JSON.stringify(result)).not.toContain(marker);
    }
    expect(interpretSynthetic).not.toHaveBeenCalled();
    expect(await db().nezaReservation.count()).toBe(0);
  });

  it("reserves a turn once per guest even when two submissions race", async () => {
    await enable();
    const body = typed("hair oil");
    const replies = await Promise.all([resolveTurn(body), resolveTurn(body)]);
    expect(replies.map(reply => reply.code).sort()).toEqual(["DUPLICATE_TURN", "OK"]);
    expect(replies.find(reply => reply.code === "OK")?.criteria).toMatchObject({ type: "hair oil" });
    expect(await db().nezaReservation.count()).toBe(1);
    const other = await newCustomer();
    expect((await resolveTurn(body, other.token)).code).toBe("OK");
    expect(await db().nezaReservation.count()).toBe(2);
    expect(interpretSynthetic).toHaveBeenCalledTimes(2);
    expect(await db().idempotencyRecord.count()).toBe(0);
  });

  it("contains an interpreter exception and never retries or logs shopper text", async () => {
    await enable();
    const marker = "synthetic exception fixture";
    vi.mocked(interpretSynthetic).mockRejectedValueOnce(new Error(marker));
    const lines: string[] = [];
    const spies = (["log", "warn", "error", "info", "debug"] as const).map(method =>
      vi.spyOn(console, method).mockImplementation((...args) => { lines.push(format(...args)); }),
    );
    try {
      const body = typed(marker);
      const failed = await resolveTurn(body);
      expect(failed.code).toBe("GUIDED_FALLBACK");
      expect(JSON.stringify(failed)).not.toContain(marker);
      expect((await resolveTurn(body)).code).toBe("DUPLICATE_TURN");
      expect(interpretSynthetic).toHaveBeenCalledTimes(1);
      expect(lines.join("\n")).not.toContain(marker);
      expect(await db().nezaReservation.count()).toBe(1);
    } finally {
      spies.forEach(spy => spy.mockRestore());
    }
  });

  it("writes a shop answer from the published pages and settles both calls on one reservation (DR-113)", async () => {
    await enable();
    const result = await resolveTurn(typed("Do you deliver outside Kigali?"));
    expect(result).toMatchObject({
      code: "OK",
      match: null,
      reply: { kind: "written", text: "Not yet. Delivery covers the City of Kigali only.", sources: [{ href: "/help" }] },
    });
    expect(answerSynthetic).toHaveBeenCalledTimes(1);
    const [sent] = vi.mocked(answerSynthetic).mock.calls[0]!;
    expect(sent.question).toBe("Do you deliver outside Kigali?");
    expect(sent.shop).toContain("[faq:outside-kigali]");
    const [held] = await db().nezaReservation.findMany();
    expect(held).toMatchObject({ state: "SETTLED" });
    // Both calls are charged: more than the request reading alone would cost.
    expect(Number(held!.chargedMicros)).toBeGreaterThan(20);
  });

  it("answers health and order questions with fixed wording and never writes one", async () => {
    await enable();
    expect(await resolveTurn(typed("Is this cream safe for my eczema?"))).toMatchObject({
      code: "OK", answers: [], reply: { kind: "refused", reason: "health" },
    });
    expect(await resolveTurn(typed("Where is my order?"))).toMatchObject({
      code: "OK", answers: [], reply: { kind: "refused", reason: "order" },
    });
    expect(answerSynthetic).not.toHaveBeenCalled();
  });

  it("declines off-topic questions and never shows a figure the pages do not contain", async () => {
    await enable();
    expect((await resolveTurn(typed("What is the capital of France?"))).reply).toEqual({ kind: "refused", reason: "off-topic" });
    vi.mocked(answerSynthetic).mockResolvedValueOnce({
      reply: { answer: "Delivery costs RWF 1,800 anywhere in Kigali.", sources: ["faq:delivery-fees"], refusal: null },
      usage: { inputUnits: 100, outputUnits: 10 },
    });
    const invented = await resolveTurn(typed("delivery"));
    expect(invented.reply).toEqual({ kind: "refused", reason: "not-found" });
    expect(JSON.stringify(invented)).not.toContain("1,800");
  });

  it("keeps the full reservation when the answer call fails, and shows no provider text", async () => {
    await enable();
    const marker = "synthetic answer failure";
    vi.mocked(answerSynthetic).mockRejectedValueOnce(new Error(marker));
    const result = await resolveTurn(typed("delivery"));
    expect(result.reply).toEqual({ kind: "refused", reason: "not-found" });
    expect(JSON.stringify(result)).not.toContain(marker);
    expect(await db().nezaReservation.findMany()).toMatchObject([{ state: "UNKNOWN", chargedMicros: null }]);
  });

  it("keeps guided actions available after the tenth typed turn", async () => {
    await enable();
    startFreshRateLimitWindow();
    for (let i = 0; i < 10; i++) {
      // A typed shop question gets Neza's written answer from the shop's pages (DR-113).
      expect(await resolveTurn(typed())).toMatchObject({ code: "OK", reply: { kind: "written", sources: [{ href: "/help/delivery-returns" }, { href: "/help#delivery-help" }] } });
    }
    expect((await resolveTurn(typed())).code).toBe("TYPED_LIMIT");
    expect(await resolveTurn(guided)).toMatchObject({ code: "OK", answers: [{ topic: "delivery" }] });
    expect(await db().nezaReservation.count()).toBe(10);
  });

  it("offers guided help when the allowance is zero", async () => {
    await enable(0n);
    expect((await resolveTurn(typed())).code).toBe("GUIDED_FALLBACK");
    expect((await resolveTurn(guided)).code).toBe("OK");
    expect(await db().nezaReservation.count()).toBe(0);
  });

  it("rejects extra event keys and unknown event names, and counts only accepted events", async () => {
    await enable();
    for (const body of [{ ...openEvent, productId: "synthetic-id" }, { ...openEvent, event: "UNLISTED" }]) {
      expect((await post("events", body)).status).toBe(422);
    }
    expect(await db().nezaDailyCounter.count()).toBe(0);
    for (const event of ["PRODUCT_OPEN", "PRODUCT_OPEN", "CRITERION_EDIT"]) {
      const response = await post("events", { event, locale: "fr" });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ accepted: true });
    }
    expect(await db().nezaDailyCounter.findMany({
      orderBy: { event: "asc" }, select: { event: true, locale: true, count: true },
    })).toEqual([
      { event: "CRITERION_EDIT", locale: "fr", count: 1n },
      { event: "PRODUCT_OPEN", locale: "fr", count: 2n },
    ]);
  });
});
