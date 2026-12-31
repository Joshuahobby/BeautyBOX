import { describe, expect, it } from "vitest";
import { NEW_SHOP_COPY } from "@/components/vendor/labels";

// What a seller reads when applying again after closing a shop (DR-223). The promises in it are the ones the code
// keeps: the closed shop stays closed and readable, and the new shop is a new application.
describe("the wording for a new shop after closing one", () => {
  it("says the closed shop stays closed, stays readable and can no longer be changed", () => {
    expect(NEW_SHOP_COPY.lead).toContain("This shop stays closed.");
    expect(NEW_SHOP_COPY.lead).toContain("accept the Seller Agreement");
    expect(NEW_SHOP_COPY.keeps).toContain("You keep reading this shop's money and statements.");
    expect(NEW_SHOP_COPY.keeps).toContain("nothing of this shop can be changed, its payout account included");
    expect(NEW_SHOP_COPY.confirmBody).toContain("nothing of this shop can be changed");
    expect(NEW_SHOP_COPY.confirmBody).toContain("This cannot be undone.");
  });

  it("uses one word for the action: apply", () => {
    for (const text of [NEW_SHOP_COPY.apply, NEW_SHOP_COPY.confirmTitle, NEW_SHOP_COPY.confirm, NEW_SHOP_COPY.blockedTitle]) expect(text).toMatch(/apply for a new shop/i);
  });

  it("never promises that the shop reopens or that the application is approved", () => {
    const all = Object.entries(NEW_SHOP_COPY)
      .map(([name, value]) => (typeof value === "function" ? value(name === "earlierUntil" ? "2026-12-31T08:00:00.000Z" : "Shop") : value))
      .join(" ");
    expect(all).not.toMatch(/reopen|open (it|your shop) again|will be approved|approved automatically/i);
    expect(all).not.toMatch(/—/);
  });

  it("names an earlier shop in its links and titles", () => {
    expect(NEW_SHOP_COPY.earlierLink("Glow Corner")).toBe("Money and statements of Glow Corner");
    expect(NEW_SHOP_COPY.earlierTitle("Glow Corner")).toBe("Glow Corner (closed)");
    // The day is Kigali's: 22:30 UTC on the 30th is already the 31st there.
    expect(NEW_SHOP_COPY.earlierUntil("2026-12-30T22:30:00.000Z")).toBe("You applied again on 31 December 2026.");
  });
});
