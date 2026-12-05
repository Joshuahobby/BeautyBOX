import { describe, expect, it } from "vitest";
import { promiseSentence } from "@/lib/delivery-promise";

describe("promiseSentence", () => {
  it("shows the saved promise as one sentence", () => {
    expect(promiseSentence("Delivered within 3 hours in Kigali")).toBe(
      "Delivered within 3 hours in Kigali.",
    );
    expect(promiseSentence("  Same day before 14:00!  ")).toBe(
      "Same day before 14:00!",
    );
  });

  it("makes no promise when none is saved", () => {
    expect(promiseSentence(null)).toBeNull();
    expect(promiseSentence(undefined)).toBeNull();
    expect(promiseSentence("   ")).toBeNull();
  });
});
