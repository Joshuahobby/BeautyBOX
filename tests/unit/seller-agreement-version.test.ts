import { describe, expect, it } from "vitest";
import { AGREEMENT_SUMMARY, AGREEMENT_SUMMARY_VERSION } from "@/lib/seller-agreement";
import { AGREEMENT_VERSION } from "@/server/http/vendor-schemas";

describe("Seller Agreement summary", () => {
  it("was written for the agreement version that applications are accepted against", () => {
    // A new agreement version needs the summary re-approved with the full text before sellers see both.
    expect(AGREEMENT_SUMMARY_VERSION).toBe(AGREEMENT_VERSION);
  });

  it("keeps the four main points the application screen shows", () => {
    expect(AGREEMENT_SUMMARY).toHaveLength(4);
  });
});
