import { describe, expect, it } from "vitest";
import { holderNamesDiffer } from "@/lib/holder-name";

describe("the name on the ID or certificate against the name on the payout account", () => {
  it("ignores order, case, accents and punctuation", () => {
    expect(holderNamesDiffer("Amina Uwase", "UWASE  Amina")).toBe(false);
    expect(holderNamesDiffer("Élise N'Dayambaje", "elise n dayambaje")).toBe(false);
  });

  it("flags a different person or a missing part of the name", () => {
    expect(holderNamesDiffer("Amina Uwase", "Grace Mukamana")).toBe(true);
    expect(holderNamesDiffer("Amina Uwase", "Amina")).toBe(true);
    expect(holderNamesDiffer("Glow by Amina Ltd", "Amina Uwase")).toBe(true);
  });

  it("does not warn while either name is still missing", () => {
    expect(holderNamesDiffer(null, "Amina Uwase")).toBe(false);
    expect(holderNamesDiffer("Amina Uwase", null)).toBe(false);
  });
});
