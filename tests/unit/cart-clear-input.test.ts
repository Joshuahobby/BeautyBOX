import { describe, expect, it } from "vitest";
import { clearCartInput } from "@/server/http/schemas";

describe("clear-cart request validation", () => {
  it("accepts an explicit positive cart version", () => {
    expect(clearCartInput.parse({ expectedVersion: 1 })).toEqual({
      expectedVersion: 1,
    });
  });
  it.each([
    {},
    { expectedVersion: 0 },
    { expectedVersion: -1 },
    { expectedVersion: 1.5 },
    { expectedVersion: "1" },
    { expectedVersion: 1, cartId: "another-cart" },
  ])("rejects unsafe input %j", (input) => {
    expect(clearCartInput.safeParse(input).success).toBe(false);
  });
});
