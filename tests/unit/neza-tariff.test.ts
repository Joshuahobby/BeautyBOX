import { describe, expect, it } from "vitest";
import { SYNTHETIC_PROFILE, usageMicros } from "@/modules/neza/budget";

describe("the synthetic interpreter tariff", () => {
  it("includes the fixed charge and rounds each metered component up to whole micros", () => {
    expect(usageMicros({ inputUnits: 0, outputUnits: 0 })).toBe(10);
    expect(usageMicros({ inputUnits: 1, outputUnits: 1 })).toBe(12);
    expect(usageMicros({ inputUnits: 8192, outputUnits: 1024 })).toBe(60);
  });

  it("refuses partial, negative or out-of-envelope usage", () => {
    for (const inputUnits of [NaN, -1, 0.1, SYNTHETIC_PROFILE.maxInputUnits + 1]) {
      expect(usageMicros({ inputUnits, outputUnits: 0 })).toBeNull();
    }
    expect(usageMicros({ inputUnits: 0, outputUnits: SYNTHETIC_PROFILE.maxOutputUnits + 1 })).toBeNull();
  });
});

describe("the ledger keys and profile registry", () => {
  it("bounds a call by its full envelope and knows only approved profiles", async () => {
    const { maximumMicros, nezaProfile, selectableProfiles } = await import("@/modules/neza/budget");
    // 65,536 bytes in and 4,096 out: room for a written answer with the shop's pages (DR-113).
    expect(maximumMicros(SYNTHETIC_PROFILE)).toBe(10 + 263 + 66);
    expect(nezaProfile("synthetic-v1")).toBe(SYNTHETIC_PROFILE);
    for (const id of ["", null, undefined, "toString", "__proto__", "gpt-x"]) expect(nezaProfile(id)).toBeNull();
    expect(selectableProfiles("test")).toEqual(["synthetic-v1", "openrouter-v1"]);
    expect(selectableProfiles("local")).toEqual(["synthetic-v1", "openrouter-v1"]);
    // The simulated assistant never runs in hosted environments; the hosted one may (DR-111).
    expect(selectableProfiles("production")).toEqual(["openrouter-v1"]);
    expect(selectableProfiles("staging")).toEqual(["openrouter-v1"]);
  });

  it("reserves enough for the dearer model in the hosted chain (DR-111, DR-114)", async () => {
    const { OPENROUTER_PROFILE, maximumMicros, nezaProfile } = await import("@/modules/neza/budget");
    expect(nezaProfile("openrouter-v1")).toBe(OPENROUTER_PROFILE);
    // One reservation covers every call of one chat message (DR-114, up to three): 40,960
    // input tokens at USD 0.25 per million plus 1,536 output tokens at USD 1.50 per million.
    expect(maximumMicros(OPENROUTER_PROFILE)).toBe(10_240 + 2_304);
    // A typical Haiku reply (about 1,140 in, 40 out) settles at the backup's price: an upper bound.
    expect(usageMicros({ inputUnits: 1_137, outputUnits: 37 }, OPENROUTER_PROFILE)).toBe(285 + 56);
    expect(usageMicros({ inputUnits: 0, outputUnits: 1_537 }, OPENROUTER_PROFILE)).toBeNull();
  });

  it("uses the UTC month and namespaces turn UUIDs by session", async () => {
    const { turnKeyHash, utcMonth } = await import("@/modules/neza/budget");
    expect(utcMonth(new Date("2026-12-31T23:59:59.999Z")).toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(utcMonth(new Date("2027-01-01T00:00:00.000Z")).toISOString()).toBe("2027-01-01T00:00:00.000Z");
    const id = "6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f";
    expect(turnKeyHash("a".repeat(64), id)).toMatch(/^[0-9a-f]{64}$/);
    expect(turnKeyHash("a".repeat(64), id)).toBe(turnKeyHash("a".repeat(64), id.toUpperCase()));
    expect(turnKeyHash("a".repeat(64), id)).not.toBe(turnKeyHash("b".repeat(64), id));
  });
});

describe("the aggregate counter keys", () => {
  it("accepts only allowlisted codes and coarse latency buckets", async () => {
    const { latencyBucket, metricKey } = await import("@/modules/neza/metrics");
    expect([undefined, -1, NaN, 0, 999, 1_000, 2_999, 3_000, 9_999, 10_000].map(latencyBucket)).toEqual(
      ["", "", "", "LT_1S", "LT_1S", "LT_3S", "LT_3S", "LT_10S", "LT_10S", "GE_10S"],
    );
    const at = new Date("2026-12-11T23:30:00Z");
    expect(metricKey({ locale: "fr", event: "UNRESOLVED_TOPIC", topic: "delivery", durationMs: 50 }, at)).toEqual({
      day: "2026-12-11", locale: "fr", event: "UNRESOLVED_TOPIC", topic: "delivery", latencyBucket: "LT_1S",
    });
    expect(metricKey({ locale: "de" as "en", event: "PRODUCT_OPEN" }, at)).toBeNull();
    expect(metricKey({ locale: "en", event: "QUESTION_TEXT" as "PRODUCT_OPEN" }, at)).toBeNull();
    expect(metricKey({ locale: "en", event: "UNRESOLVED_TOPIC", topic: "sans parfum" as "delivery" }, at)).toBeNull();
    expect(metricKey({ locale: "en", event: "PRODUCT_OPEN", productId: "x" } as never, at)).not.toHaveProperty("productId");
  });
});
