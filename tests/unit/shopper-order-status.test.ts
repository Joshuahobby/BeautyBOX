import { describe, expect, it } from "vitest";
import { orderStatusPill } from "@/components/shop/marketplace";

// The list on /orders and the order's own page use one set of words.

describe("the status of an order", () => {
  it("has one set of words", () => {
    const label = (state: Parameters<typeof orderStatusPill>[0]) => orderStatusPill(state).label;
    expect(label("AWAITING_PAYMENT")).toBe("Waiting for payment");
    expect(label("PAID")).toBe("Order confirmed");
    expect(label("PREPARING")).toBe("Packed");
    expect(label("ON_HOLD")).toBe("On hold");
    expect(label("DISPATCHED")).toBe("On the way");
    expect(label("DELIVERED")).toBe("Delivered");
    expect(label("CANCELLED")).toBe("Cancelled");
  });
});
