import { randomUUID } from "node:crypto";
import { format } from "node:util";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { syntheticChatModel } from "@/adapters/neza/agent";
import { POST as chat } from "@/app/api/v1/neza/chat/route";
import { POST as events } from "@/app/api/v1/neza/events/route";
import { createCategory, createProduct, seedBaseConfiguration } from "@/modules/dev/fixtures";
import { chatResultSchema, type ChatInput } from "@/modules/neza/chat";
import { GUEST_COOKIE } from "@/modules/session/guest-session";
import { db } from "@/server/db";
import { newCustomer, resetDatabase, startFreshRateLimitWindow } from "./harness";

// DR-114: Neza's support chat route against the real test database, with the local
// simulated model (free, deterministic, never contacts a provider).

vi.mock("@/adapters/neza/agent", { spy: true });

const profile = "synthetic-v1";

function message(text: string, history: ChatInput["messages"] = [], locale: "en" | "fr" = "en"): ChatInput {
  return { locale, turnId: randomUUID(), disclosureVersion: profile, messages: [...history, { role: "user", text }] };
}

let base: Awaited<ReturnType<typeof seedBaseConfiguration>>;
let token: string;

async function enable(allowance = 100_000n) {
  await db().settingsVersion.create({
    data: {
      ...base.settings, id: undefined, createdAt: undefined, supportContact: undefined,
      version: 2, nezaEnabled: true, nezaProfile: profile, nezaCurrency: "USD",
      nezaAllowanceMicros: allowance, reason: "Synthetic chat route test",
    },
  });
}

async function post(path: "chat" | "events", body: unknown, guest: string | null = token, origin = process.env.APP_ORIGIN!) {
  const url = new URL("/api/v1/neza/" + path, process.env.APP_ORIGIN);
  const request = new NextRequest(url, {
    method: "POST",
    headers: { origin, "content-type": "application/json", ...(guest ? { cookie: GUEST_COOKIE + "=" + guest } : {}) },
    body: JSON.stringify(body),
  });
  const response = await (path === "chat" ? chat : events)(request, { params: Promise.resolve({}) });
  expect(response.headers.get("Cache-Control")).toContain("no-store");
  return response;
}

async function send(body: unknown, guest = token) {
  const response = await post("chat", body, guest);
  expect(response.status).toBe(200);
  return chatResultSchema.parse(await response.json());
}

function captureConsole() {
  const lines: string[] = [];
  const spies = (["log", "warn", "error", "info", "debug"] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation((...args) => { lines.push(format(...args)); }),
  );
  return { lines, restore: () => spies.forEach((spy) => spy.mockRestore()) };
}

beforeEach(async () => {
  vi.mocked(syntheticChatModel).mockClear();
  await resetDatabase();
  base = await seedBaseConfiguration();
  token = (await newCustomer()).token;
});

describe("Neza chat route", () => {
  it("refuses both endpoints before reading shopper input when Neza is off", async () => {
    expect((await post("chat", message("Hello"))).status).toBe(503);
    expect((await post("events", {})).status).toBe(503);
    expect(syntheticChatModel).not.toHaveBeenCalled();
    expect(await db().nezaReservation.count()).toBe(0);
    expect(await db().nezaDailyCounter.count()).toBe(0);
  });

  it("requires a same-origin request and a guest session", async () => {
    await enable();
    for (const [path, body] of [["chat", message("Hello")], ["events", { event: "PERSON_OPEN", locale: "en" }]] as const) {
      expect((await post(path, body, null)).status).toBe(401);
      expect((await post(path, body, token, "https://other.example")).status).toBe(403);
    }
    expect((await post("chat", { ...message("Hello"), extra: true })).status).toBe(422);
    expect(await db().nezaReservation.count()).toBe(0);
  });

  it("knows what BeautyBOX is, settles the message and counts it", async () => {
    await enable();
    const result = await send(message("What is BeautyBOX?"));
    expect(result).toMatchObject({ code: "OK", reply: { source: "answer", text: expect.stringContaining("Kigali"), products: [], actions: [] } });
    // The model received the shop's published information and Neza's rules.
    const [request] = vi.mocked(syntheticChatModel).mock.calls[0]!;
    expect(request.system).toContain("BeautyBOX");
    expect(request.system).toMatch(/delivery/i);
    expect(await db().nezaReservation.findMany()).toMatchObject([{ state: "SETTLED" }]);
    expect(await db().nezaDailyCounter.findMany({ select: { event: true, locale: true, count: true } })).toEqual([
      { event: "MESSAGE_ANSWERED", locale: "en", count: 1n },
    ]);
  });

  it("finds real products on the shelf and shows them as cards with their live price", async () => {
    await enable();
    await createCategory({ slug: "hair", title: "Hair care" });
    const oil = await createProduct({
      sellerId: base.seller.id, locationId: base.location.id, dataOrigin: "SYNTHETIC_DEMO",
      categorySlug: "hair", slug: "synthetic-hair-oil", title: "Synthetic Hair Oil",
      brand: "Test brand", description: "Synthetic product.",
      variants: [{ sku: "NZ-CHAT-OIL", priceRwf: 4000, lots: [{ quantity: 2 }] }],
    });
    const result = await send(message("Do you have hair oil under 5000?"));
    expect(result.reply).toMatchObject({
      source: "answer",
      products: [{ productId: oil.product.id, variantId: oil.variants[0]!.id, priceRwf: 4000, href: "/products/synthetic-hair-oil", priceFrom: false }],
    });
    // Two model calls (search, then the reply) on one reservation.
    expect(syntheticChatModel).toHaveBeenCalledTimes(2);
    expect(await db().nezaReservation.count()).toBe(1);
  });

  it("shows the secure order form and support without sending personal details anywhere", async () => {
    await enable();
    expect((await send(message("Where is my order?"))).reply.actions).toEqual([{ kind: "order-check" }]);
    expect(syntheticChatModel).toHaveBeenCalledTimes(2);
    vi.mocked(syntheticChatModel).mockClear();

    const marker = "neza-fixture@example.invalid";
    const personal = await send(message("My email is " + marker));
    expect(personal.reply).toMatchObject({ source: "fixed", actions: [{ kind: "support" }] });
    expect(JSON.stringify(personal)).not.toContain(marker);
    const order = await send(message("Where is BB-7K2M-Q9XA?"));
    expect(order.reply.actions).toEqual([{ kind: "order-check" }]);
    expect(syntheticChatModel).not.toHaveBeenCalled();
    expect(await db().nezaReservation.count()).toBe(1);
  });

  it("removes earlier personal details from the conversation it sends to the model", async () => {
    await enable();
    await send(message("How do I pay?", [
      { role: "user", text: "Call me on 0788 123 456" },
      { role: "assistant", text: "Please don't share phone numbers here." },
    ]));
    const [request] = vi.mocked(syntheticChatModel).mock.calls[0]!;
    expect(JSON.stringify(request.messages)).not.toContain("0788");
    expect(request.messages[0]).toEqual({ role: "user", content: "[details removed for privacy]" });
  });

  it("declines a health question with BeautyBOX's own wording", async () => {
    await enable();
    const result = await send(message("Is this cream safe for my eczema?"));
    expect(result.reply).toMatchObject({ source: "fixed", actions: [{ kind: "support" }] });
    expect(result.reply.text).toMatch(/pharmacist/);
  });

  it("never shows a price the shop did not publish", async () => {
    await enable();
    const result = await send(message("price check"));
    expect(result.reply.source).toBe("fixed");
    expect(JSON.stringify(result)).not.toContain("1,800");
    expect(await db().nezaDailyCounter.findMany({ select: { event: true } })).toEqual([{ event: "MESSAGE_FIXED" }]);
  });

  it("asks for the new notice when it changed, before reserving", async () => {
    await enable();
    expect((await send({ ...message("Hello"), disclosureVersion: "openrouter-v1" })).code).toBe("NOTICE_CHANGED");
    expect(syntheticChatModel).not.toHaveBeenCalled();
    expect(await db().nezaReservation.count()).toBe(0);
  });

  it("answers a message once even when it is sent twice at the same time", async () => {
    await enable();
    const body = message("What is BeautyBOX?");
    const replies = await Promise.all([send(body), send(body)]);
    expect(replies.map((r) => r.code).sort()).toEqual(["DUPLICATE_TURN", "OK"]);
    expect(await db().nezaReservation.count()).toBe(1);
  });

  it("keeps the full reservation when the model fails, and never logs or shows its text", async () => {
    await enable();
    const marker = "synthetic provider failure text";
    vi.mocked(syntheticChatModel).mockRejectedValueOnce(new Error(marker));
    const output = captureConsole();
    try {
      const result = await send(message("What is BeautyBOX?"));
      expect(result.reply.source).toBe("fixed");
      expect(JSON.stringify(result)).not.toContain(marker);
      expect(output.lines.join("\n")).not.toContain(marker);
      expect(output.lines.join("\n")).toContain("neza.chat.provider_failed");
    } finally {
      output.restore();
    }
    expect(await db().nezaReservation.findMany()).toMatchObject([{ state: "UNKNOWN", chargedMicros: null }]);
  });

  it("points to the team when the month's allowance is not set", async () => {
    await enable(0n);
    const result = await send(message("What is BeautyBOX?"));
    expect(result).toMatchObject({ code: "LIMIT", reply: { source: "fixed", actions: [{ kind: "support" }, { kind: "link", href: "/help" }] } });
    expect(syntheticChatModel).not.toHaveBeenCalled();
  });

  it("limits each guest to 30 messages in ten minutes", async () => {
    await enable(10_000_000n);
    startFreshRateLimitWindow();
    for (let i = 0; i < 30; i++) expect((await send(message("How do I pay?"))).code).toBe("OK");
    expect((await post("chat", message("How do I pay?"))).status).toBe(429);
    const other = await newCustomer();
    expect((await send(message("How do I pay?"), other.token)).code).toBe("OK");
  });

  it("counts only the listed chat events, with no extra fields", async () => {
    await enable();
    for (const body of [{ event: "PRODUCT_OPEN", locale: "fr", productId: "x" }, { event: "CRITERION_EDIT", locale: "fr" }]) {
      expect((await post("events", body)).status).toBe(422);
    }
    for (const event of ["PRODUCT_OPEN", "PRODUCT_OPEN", "ORDER_CHECK", "PERSON_OPEN"]) {
      const response = await post("events", { event, locale: "fr" });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ accepted: true });
    }
    expect(await db().nezaDailyCounter.findMany({ orderBy: { event: "asc" }, select: { event: true, count: true } })).toEqual([
      { event: "ORDER_CHECK", count: 1n },
      { event: "PERSON_OPEN", count: 1n },
      { event: "PRODUCT_OPEN", count: 2n },
    ]);
  });
});
