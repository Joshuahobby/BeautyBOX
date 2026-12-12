import { describe, expect, it } from "vitest";
import { applyInterpretation, criteriaSchema, interpretationSchema, turnInputSchema } from "@/modules/neza/turn";

const edit = (fields: Record<string, unknown>) =>
  interpretationSchema.parse({ products: true, topics: [], unresolved: [], ...fields });

describe("Neza turn contract", () => {
  it("retains a strict ceiling through a follow-up and removes only named criteria", () => {
    const current = { type: "hair oil", maxPrice: { rwf: 10000, inclusive: false }, shade: "copper" };
    const next = applyInterpretation(current, edit({ set: { brand: "Demo" }, remove: ["shade"] }));
    expect(next).toEqual({ type: "hair oil", maxPrice: current.maxPrice, brand: "Demo" });
    expect(current.shade).toBe("copper");
    expect(applyInterpretation(next, edit({}))).toEqual(next);
  });

  it("accepts a combined request and preserves its unresolved requirement", () => {
    expect(edit({ topics: ["delivery"], unresolved: ["finish"] })).toMatchObject({
      products: true, topics: ["delivery"], unresolved: ["finish"],
    });
  });

  it("rejects unsupported fields, conflicting edits and impossible price ranges", () => {
    expect(() => edit({ url: "https://example.test" })).toThrow();
    expect(() => edit({ set: { shade: "red" }, remove: ["shade"] })).toThrow();
    expect(criteriaSchema.safeParse({ minPrice: { rwf: 100, inclusive: true }, maxPrice: { rwf: 100, inclusive: false } }).success).toBe(false);
    expect(() => applyInterpretation({ minPrice: { rwf: 100, inclusive: true } }, edit({ set: { maxPrice: { rwf: 80, inclusive: true } } }))).toThrow();
  });

  it("lets the resolver handle an absent disclosure revision for an older client", () => {
    const common = { locale: "fr", criteria: {} };
    expect(turnInputSchema.safeParse({ ...common, kind: "guided", interpretation: edit({}) }).success).toBe(true);
    expect(turnInputSchema.safeParse({ ...common, kind: "typed", question: "Livraison ?", turnId: crypto.randomUUID() }).success).toBe(true);
  });
});
