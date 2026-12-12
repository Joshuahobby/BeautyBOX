import { describe, expect, it } from "vitest";
import { buildKnowledge, knowledgeText, type KnowledgeFacts } from "@/modules/neza/knowledge";
import { checkWritten } from "@/modules/neza/written";

// DR-113: Neza writes answers to shop questions from the shop's published pages, and the
// server checks every answer before it is shown.

const FACTS: KnowledgeFacts = {
  deliveryPromise: "Same-day delivery for orders paid before 3 pm.",
  support: { phone: "+250 788 641 811", email: "care@beautyboxmarket.com", hours: "24 hours a day, 7 days a week" },
  paymentMethods: ["MTN MoMo", "Airtel Money"],
  dispatchHours: "Monday to Saturday, 8:00 to 20:00",
  policiesPublished: true,
};
const items = buildKnowledge(FACTS);

describe("Neza's shop knowledge", () => {
  it("is what the storefront publishes, each item with a unique id and a storefront page", () => {
    const ids = items.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const item of items) expect(item.href).toMatch(/^\/(?!\/)/);
    expect(ids).toEqual(expect.arrayContaining([
      "about", "contact", "faq:delivery-fees", "faq:outside-kigali", "help:returns-help",
      "live:payment-methods", "live:delivery-promise", "live:dispatch-hours",
      "policy:delivery-returns:change-of-mind-returns", "policy:privacy:your-rights",
    ]));
    expect(items.find((i) => i.id === "faq:delivery-time")?.text).toContain("Same-day delivery");
  });

  it("leaves out unpublished policies and facts that are not set", () => {
    const bare = buildKnowledge({ deliveryPromise: null, support: null, paymentMethods: null, dispatchHours: null, policiesPublished: false });
    const ids = bare.map((i) => i.id);
    expect(ids.some((id) => id.startsWith("policy:"))).toBe(false);
    for (const id of ["contact", "live:payment-methods", "live:delivery-promise", "live:dispatch-hours"]) {
      expect(ids).not.toContain(id);
    }
    // Help still has its FAQs and topics.
    expect(ids).toContain("faq:place-order");
  });

  it("fits the answer call's envelope", () => {
    // About four characters per token; the reservation allows about 14,000 input tokens.
    expect(knowledgeText(items).length).toBeLessThan(40_000);
  });
});

describe("checking a written answer", () => {
  const answer = (text: string | null, sources: string[] = ["faq:delivery-fees"], refusal: string | null = null) =>
    checkWritten({ answer: text, sources, refusal }, items);

  it("shows an answer that cites the shop's pages, with each page linked once", () => {
    expect(answer("Delivery starts at RWF 1,500 within 2 km of Silverback Mall.", ["faq:delivery-fees", "policy:delivery-returns:delivery-in-kigali"])).toEqual({
      kind: "written",
      text: "Delivery starts at RWF 1,500 within 2 km of Silverback Mall.",
      sources: [
        { href: "/help/delivery-returns", label: "Delivery & returns policy" },
      ],
    });
    expect(answer("La livraison commence à 1 500 RWF jusqu’à 2 km.")).toMatchObject({ kind: "written" });
    expect(answer("Call +250 788 641 811 or write to care@beautyboxmarket.com.", ["contact"])).toMatchObject({ kind: "written" });
  });

  it("never shows a number, phone or e-mail the shop's pages do not contain", () => {
    expect(answer("Delivery costs RWF 1,800.")).toEqual({ kind: "refused", reason: "not-found" });
    expect(answer("Delivery takes 45 minutes.")).toEqual({ kind: "refused", reason: "not-found" });
    expect(answer("Call +250 700 000 000.", ["contact"])).toEqual({ kind: "refused", reason: "not-found" });
    expect(answer("Write to help@example.com.", ["contact"])).toEqual({ kind: "refused", reason: "not-found" });
  });

  it("refuses links, missing or unknown sources, empty, oversized or malformed replies", () => {
    for (const reply of [
      answer("See https://example.com for fees."),
      answer("See [fees](/help)."),
      answer("See <a href='/help'>Help</a>."),
      answer("Delivery covers Kigali.", []),
      answer("Delivery covers Kigali.", ["policy:made-up"]),
      answer(""),
      answer("Kigali. ".repeat(200)),
      checkWritten("Delivery covers Kigali.", items),
      checkWritten(null, items),
      checkWritten({ answer: 42, sources: "faq:delivery-fees" }, items),
    ]) {
      expect(reply).toEqual({ kind: "refused", reason: "not-found" });
    }
  });

  it("replaces a refusal with BeautyBOX's own wording and drops the model's text", () => {
    expect(answer("You should try a steroid cream.", [], "health")).toEqual({ kind: "refused", reason: "health" });
    for (const reason of ["order", "internal", "privacy-request", "off-topic", "not-found"]) {
      expect(answer(null, [], reason)).toEqual({ kind: "refused", reason });
    }
    expect(answer(null, [], "something-else")).toEqual({ kind: "refused", reason: "not-found" });
    // "none" is not a refusal.
    expect(answer("Delivery covers the City of Kigali only.", ["faq:outside-kigali"], "none")).toMatchObject({ kind: "written" });
  });

  it("strips emphasis markers and extra spacing", () => {
    expect(answer("**Not yet.**   Delivery covers the City of Kigali only.", ["faq:outside-kigali"])).toMatchObject({
      kind: "written",
      text: "Not yet. Delivery covers the City of Kigali only.",
    });
  });
});
