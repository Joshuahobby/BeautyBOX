import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  chatInputSchema,
  chatResultSchema,
  deliveryEstimateCardSchema,
  MAX_STEPS,
  runChat,
  screen,
  type ChatDeps,
  type ChatInput,
  type ChatModel,
  type ProductCard,
  type ToolCall,
} from "@/modules/neza/chat";
import { syntheticChatModel } from "@/adapters/neza/agent";
import { systemPrompt } from "@/modules/neza/prompt";

// DR-114: Neza's chat engine with fake ports. No database, no network.

const CORPUS = "Delivery in Kigali\nThe delivery fee starts at RWF 1,500 and is shown at checkout.\nSupport: hello@beautybox.rw";

const fixed = {
  unavailable: "UNAVAILABLE",
  limit: "LIMIT",
  duplicate: "DUPLICATE",
  noticeChanged: "NOTICE",
  sensitiveOrder: "SENSITIVE_ORDER",
  sensitivePersonal: "SENSITIVE_PERSONAL",
  notSure: "NOT_SURE",
  declined: { health: "D_HEALTH", internal: "D_INTERNAL", legal: "D_LEGAL", "personal-data": "D_DATA", "off-topic": "D_OFF" },
  orderCheck: "ORDER_CHECK",
  support: "SUPPORT",
  helpLabel: "Help",
  privacyLabel: "Privacy",
};

const card = (id: string, priceRwf: number): ProductCard => ({
  productId: id,
  variantId: `${id}-v`,
  title: `Product ${id}`,
  brand: "Brand",
  href: `/products/${id}`,
  imageUrl: null,
  priceRwf,
  regularPriceRwf: null,
  priceFrom: false,
});

function deps(model: ChatModel | null, over: Partial<ChatDeps> = {}) {
  const settle = vi.fn(async () => undefined);
  const report = vi.fn();
  const search = vi.fn(async () => [card("a", 12_000), card("b", 18_500)]);
  const d: ChatDeps = {
    model,
    disclosureVersion: "synthetic-v1",
    knowledge: async () => ({ text: CORPUS, corpus: CORPUS }),
    search,
    reserve: async () => ({ ok: true, id: "hold-1" }),
    settle,
    system: systemPrompt,
    fixed,
    report,
    ...over,
  };
  return { d, settle, report, search };
}

const input = (text: string, history: ChatInput["messages"] = [], locale: "en" | "fr" = "en"): ChatInput => ({
  locale,
  turnId: randomUUID(),
  disclosureVersion: "synthetic-v1",
  messages: [...history, { role: "user", text }],
});

const text = (t: string): ChatModel => async () => ({ text: t, toolCalls: [], usage: { inputUnits: 10, outputUnits: 5 } });
const usage = { inputUnits: 10, outputUnits: 5 };
const tool = (name: string, args: object = {}): ToolCall => ({ id: `c_${name}`, name, arguments: JSON.stringify(args) });

describe("screen", () => {
  it("keeps order references, phone numbers and personal details away from the model", () => {
    expect(screen("Where is BB-7K2M-Q9XA?")).toBe("order");
    expect(screen("my order bb7k2mq9xa please")).toBe("order");
    expect(screen("call me on 078 812 3456")).toBe("order");
    expect(screen("+250788123456")).toBe("order");
    expect(screen("write to me at jane@example.com")).toBe("personal");
    expect(screen("see https://example.com/x")).toBe("personal");
    expect(screen("my PIN is 4321")).toBe("personal");
    expect(screen("mot de passe: secret")).toBe("personal");
  });

  it("lets ordinary shop questions through, prices included", () => {
    for (const q of ["What is BeautyBOX?", "Gift ideas under RWF 20,000", "Do you sell 2 in 1 shampoo?", "Is delivery 24 hours?", "Where is my order?"]) {
      expect(screen(q)).toBeNull();
    }
  });
});

describe("the chat input", () => {
  it("accepts a conversation ending with the shopper's message and refuses anything else", () => {
    expect(chatInputSchema.safeParse(input("Hello")).success).toBe(true);
    expect(chatInputSchema.safeParse({ ...input("Hello"), extra: 1 }).success).toBe(false);
    expect(chatInputSchema.safeParse({ ...input("Hi"), messages: [{ role: "assistant", text: "Hi" }] }).success).toBe(false);
    expect(chatInputSchema.safeParse(input("x".repeat(501))).success).toBe(false);
    const long = Array.from({ length: 17 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: "hi" }) as const);
    expect(chatInputSchema.safeParse({ ...input("Hello"), messages: long }).success).toBe(false);
  });
});

describe("the delivery estimate card", () => {
  it("carries a delivery promise as long as Staff -> Settings allows (300 characters)", () => {
    const card = { window: "SAME_DAY", cutoffKigali: "16:30", label: "x".repeat(300), bandLabel: null, feeRwf: null, extraStopFeeRwf: null, shopCount: 1, href: "/delivery" };
    expect(deliveryEstimateCardSchema.safeParse(card).success).toBe(true);
    expect(deliveryEstimateCardSchema.safeParse({ ...card, label: "x".repeat(301) }).success).toBe(false);
    expect(deliveryEstimateCardSchema.safeParse({ ...card, label: "" }).success).toBe(false);
    expect(deliveryEstimateCardSchema.safeParse({ ...card, label: null }).success).toBe(true);
  });
});

describe("runChat", () => {
  it("answers a screened message with fixed wording and never calls the model or the ledger", async () => {
    const model = vi.fn(text("never"));
    const reserve = vi.fn(async () => ({ ok: true as const, id: "x" }));
    const { d } = deps(model, { reserve });
    const order = await runChat(input("Where is BB-7K2M-Q9XA?"), d);
    expect(order.reply).toMatchObject({ source: "fixed", text: "SENSITIVE_ORDER", actions: [{ kind: "order-check" }] });
    const personal = await runChat(input("email me at a@b.co"), d);
    expect(personal.reply).toMatchObject({ text: "SENSITIVE_PERSONAL", actions: [{ kind: "support" }] });
    expect(model).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
  });

  it("says it is unavailable when no model is configured, and asks for the new notice when it changed", async () => {
    const off = await runChat(input("Hello"), deps(null).d);
    expect(off.code).toBe("UNAVAILABLE");
    expect(off.reply.actions).toContainEqual({ kind: "support" });
    const changed = await runChat({ ...input("Hello"), disclosureVersion: "old" }, deps(text("x")).d);
    expect(changed.code).toBe("NOTICE_CHANGED");
  });

  it("refuses a repeated turn and a spent allowance without calling the model", async () => {
    const model = vi.fn(text("x"));
    const dup = await runChat(input("Hello"), deps(model, { reserve: async () => ({ ok: false, code: "DUPLICATE_TURN" }) }).d);
    expect(dup.code).toBe("DUPLICATE_TURN");
    const spent = await runChat(input("Hello"), deps(model, { reserve: async () => ({ ok: false, code: "BUDGET_UNAVAILABLE" }) }).d);
    expect(spent.code).toBe("LIMIT");
    const broken = await runChat(input("Hello"), deps(model, { reserve: async () => { throw new Error("db"); } }).d);
    expect(broken.code).toBe("LIMIT");
    expect(model).not.toHaveBeenCalled();
  });

  it("shows a checked answer and settles the real usage", async () => {
    const { d, settle } = deps(text("Delivery in Kigali starts at **RWF 1,500**, shown at checkout."));
    const result = await runChat(input("How much is delivery?"), d);
    expect(chatResultSchema.parse(result)).toEqual({
      code: "OK",
      reply: { source: "answer", text: "Delivery in Kigali starts at RWF 1,500, shown at checkout.", products: [], actions: [] },
    });
    expect(settle).toHaveBeenCalledWith("hold-1", usage);
  });

  it("replaces an answer with an invented number, link or e-mail by fixed wording", async () => {
    for (const bad of ["Delivery costs RWF 900.", "See https://beautybox.rw/help", "Write to boss@beautybox.rw"]) {
      const { d, report } = deps(text(bad));
      const result = await runChat(input("How much is delivery?"), d);
      expect(result.reply).toMatchObject({ source: "fixed", text: "NOT_SURE", actions: [{ kind: "support" }] });
      expect(report).toHaveBeenCalledWith("neza.chat.reply_rejected", { reason: "CHECK_FAILED" });
    }
  });

  it("searches the shelf, shows the cards and allows only their prices", async () => {
    const calls: boolean[] = [];
    const model: ChatModel = async (req) => {
      calls.push(req.allowTools);
      if (req.messages.at(-1)!.role === "user") return { text: null, toolCalls: [tool("search_products", { query: "lipstick", max_price_rwf: 20000 })], usage };
      return { text: "Under RWF 20,000: Product a is RWF 12,000 and Product b is RWF 18,500.", toolCalls: [], usage };
    };
    const { d, search, settle } = deps(model);
    const result = await runChat(input("A lipstick under 20,000?"), d);
    expect(search).toHaveBeenCalledWith({ query: "lipstick", category: undefined, minPriceRwf: undefined, maxPriceRwf: 20000 });
    expect(result.reply.source).toBe("answer");
    expect(result.reply.products.map((p) => p.productId)).toEqual(["a", "b"]);
    expect(calls).toEqual([true, true]);
    expect(settle).toHaveBeenCalledWith("hold-1", { inputUnits: 20, outputUnits: 10 });
  });

  it("stops offering tools on the last step and never makes more than MAX_STEPS calls", async () => {
    const seen: boolean[] = [];
    const model: ChatModel = async (req) => {
      seen.push(req.allowTools);
      return req.allowTools
        ? { text: null, toolCalls: [tool("search_products", { query: "oil" })], usage }
        : { text: "Here is what we have.", toolCalls: [], usage };
    };
    const result = await runChat(input("hair oil"), deps(model).d);
    expect(seen).toHaveLength(MAX_STEPS);
    expect(seen.at(-1)).toBe(false);
    expect(result.reply.text).toBe("Here is what we have.");
  });

  it("answers a decline with BeautyBOX's own wording and the right next step", async () => {
    const declineWith = (reason: string): ChatModel => async () => ({ text: null, toolCalls: [tool("decline", { reason })], usage });
    const health = await runChat(input("Is this safe in pregnancy?"), deps(declineWith("health")).d);
    expect(health.reply).toMatchObject({ source: "fixed", text: "D_HEALTH", actions: [{ kind: "support" }] });
    const data = await runChat(input("Delete my data"), deps(declineWith("personal-data")).d);
    expect(data.reply.actions).toEqual([{ kind: "link", href: "/help/privacy", label: "Privacy" }, { kind: "support" }]);
    const unknown = await runChat(input("Hmm"), deps(declineWith("weather")).d);
    expect(unknown.reply.text).toBe("D_OFF");
  });

  it("shows the order form and support actions the model asked for", async () => {
    const model: ChatModel = async (req) =>
      req.messages.at(-1)!.role === "user"
        ? { text: null, toolCalls: [tool("show_order_check"), tool("contact_support")], usage }
        : { text: "Use the form below, or talk to our team.", toolCalls: [], usage };
    const result = await runChat(input("Where is my order?"), deps(model).d);
    expect(result.reply.actions).toEqual([{ kind: "order-check" }, { kind: "support" }]);
  });

  it("keeps the full reservation and reports only a code when the model fails", async () => {
    const failing: ChatModel = async () => { throw new Error("CHAT_HTTP_502"); };
    const { d, settle, report } = deps(failing);
    const result = await runChat(input("Hello"), d);
    expect(result.reply).toMatchObject({ source: "fixed", text: "NOT_SURE" });
    expect(settle).toHaveBeenCalledWith("hold-1", null);
    expect(report).toHaveBeenCalledWith("neza.chat.provider_failed", { code: "CHAT_HTTP_502" });
    const leaky: ChatModel = async () => { throw new Error("upstream said: my phone is 0788"); };
    const second = deps(leaky);
    await runChat(input("Hello"), second.d);
    expect(second.report).toHaveBeenCalledWith("neza.chat.provider_failed", { code: "Error" });
  });

  it("settles with no usage when the provider does not report it", async () => {
    const { d, settle } = deps(async () => ({ text: "Hello!", toolCalls: [], usage: null }));
    await runChat(input("Hi"), d);
    expect(settle).toHaveBeenCalledWith("hold-1", null);
  });

  it("removes earlier personal details from the history it sends", async () => {
    let sent: unknown;
    const model: ChatModel = async (req) => {
      sent = req.messages;
      return { text: "Happy to help.", toolCalls: [], usage };
    };
    await runChat(
      input("Thanks", [
        { role: "user", text: "My number is 0788123456" },
        { role: "assistant", text: "Please don't share it." },
      ]),
      deps(model).d,
    );
    expect(sent).toEqual([
      { role: "user", content: "[details removed for privacy]" },
      { role: "assistant", content: "Please don't share it." },
      { role: "user", content: "Thanks" },
    ]);
  });

  it("writes the language rule last in the system prompt", () => {
    expect(systemPrompt("FACTS", "fr").trim().split("\n").at(-1)).toMatch(/French/);
    expect(systemPrompt("FACTS", "en")).toContain("FACTS");
  });
});

describe("the simulated model through the engine", () => {
  const run = (q: string, locale: "en" | "fr" = "en") => runChat(input(q, [], locale), deps(syntheticChatModel).d);

  it("knows what BeautyBOX is, in both languages", async () => {
    expect((await run("What is BeautyBOX?")).reply).toMatchObject({ source: "answer", text: expect.stringContaining("Kigali") });
    expect((await run("Qu'est-ce que BeautyBOX ?", "fr")).reply.text).toContain("boutique");
  });

  it("finds products, routes orders and complaints, and declines health questions", async () => {
    expect((await run("Show me a lipstick")).reply.products.length).toBeGreaterThan(0);
    expect((await run("Where is my order?")).reply.actions).toEqual([{ kind: "order-check" }]);
    expect((await run("I want to complain")).reply.actions).toEqual([{ kind: "support" }]);
    expect((await run("Is this cream ok for eczema?")).reply.text).toBe("D_HEALTH");
  });

  it("is caught by the checker when it invents a price", async () => {
    expect((await run("price check")).reply).toMatchObject({ source: "fixed", text: "NOT_SURE" });
  });
});
