import { describe, expect, it } from "vitest";
import { PRODUCT_COPY, PROMOTION_COPY, STOCK_COPY } from "@/components/vendor/labels";
import { promotionProblem } from "@/lib/vendor-promotion-form";

// Phase 2 M2c final fix wave: the founder's promotion and stock wording (Task 5 and Task 6), and a
// specific message for each thing a seller can leave wrong on the offer form (D3).

const offer = { bundle: false, name: "", selected: 1, discount: "10", start: "2026-12-20T09:00", end: "2026-12-30T18:00" };
const bundle = { bundle: true, name: "Synthetic set", selected: 2, discount: "10", start: "2026-12-20T09:00", end: "" };

describe("what the promotion form says before it sends anything", () => {
  it("accepts a complete offer and a bundle without an end", () => {
    expect(promotionProblem(offer)).toBeNull();
    expect(promotionProblem(bundle)).toBeNull();
  });

  it("asks for the products first", () => {
    expect(promotionProblem({ ...offer, selected: 0 })).toBe(PROMOTION_COPY.chooseOne);
    expect(promotionProblem({ ...bundle, selected: 1 })).toBe(PROMOTION_COPY.chooseMany);
    expect(promotionProblem({ ...bundle, selected: 7 })).toBe(PROMOTION_COPY.chooseMany);
  });

  it("an invalid discount gets the founder's discount message, not the products message", () => {
    for (const discount of ["", "0", "91", "12.5", "abc"]) {
      expect(promotionProblem({ ...offer, discount }), discount).toBe("Enter a discount from 1% to 90%.");
      expect(promotionProblem({ ...bundle, discount }), discount).toBe("Enter a discount from 1% to 90%.");
    }
    expect(promotionProblem({ ...offer, discount: "1" })).toBeNull();
    expect(promotionProblem({ ...offer, discount: "90" })).toBeNull();
  });

  it("an offer without an end says so; a bundle may run without one", () => {
    expect(promotionProblem({ ...offer, end: "" })).toBe(PROMOTION_COPY.chooseEnd);
    expect(PROMOTION_COPY.chooseEnd).toBe("Choose when the offer ends.");
    expect(promotionProblem({ ...bundle, end: "" })).toBeNull();
  });

  // The form does not use the browser's own required-field bubbles (noValidate), so every field it would
  // have stopped on has a message here: the bundle name and the start too.
  it("a bundle without a name and a promotion without a start say so, in form order", () => {
    expect(promotionProblem({ ...bundle, name: "  " })).toBe("Enter a name for the bundle.");
    expect(promotionProblem({ ...bundle, name: "", selected: 0 })).toBe(PROMOTION_COPY.nameBundle);
    expect(promotionProblem({ ...offer, start: "" })).toBe("Choose when it starts.");
    expect(promotionProblem({ ...bundle, start: "" })).toBe(PROMOTION_COPY.chooseStart);
    expect(promotionProblem({ ...offer, start: "", end: "" })).toBe(PROMOTION_COPY.chooseStart);
    // An offer has no name field, so its empty name is never a problem.
    expect(promotionProblem({ ...offer, name: "" })).toBeNull();
  });
});

describe("the founder's seller wording", () => {
  it("an unapproved shop on promotions is told it needs approval to run offers", () => {
    expect(PROMOTION_COPY.needsApproval).toBe("Your shop needs approval to run offers.");
    // The products pages keep their own message.
    expect(PRODUCT_COPY.needsApproval).toBe("Your shop needs approval before you can add products.");
  });

  it("the promotion type is a named group", () => {
    expect(PROMOTION_COPY.kind).toBe("Type of promotion");
  });

  it("the stock buttons name the option they change", () => {
    expect(STOCK_COPY.increase(null)).toBe("Increase stock");
    expect(STOCK_COPY.decrease(null)).toBe("Decrease stock");
    expect(STOCK_COPY.increase("Rose")).toBe("Increase stock for Rose");
    expect(STOCK_COPY.decrease("Rose")).toBe("Decrease stock for Rose");
  });
});
