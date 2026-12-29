import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ARRIVAL_BUMP_MS,
  ARRIVAL_STILL_MS,
  arrivalCue,
  deliveryHint,
  cartChipLabel,
} from "@/components/cart/cart-surface";
import type { SavedDeliveryLocation } from "@/lib/delivery-location";
import { messages } from "@/messages";

// Signature bag surfaces: where the bag lives outside its two seconds (DR-209 follow-up).

describe("cart chip name", () => {
  it("says what the chip does and how many items are in the cart", () => {
    expect(cartChipLabel(1)).toBe("View cart, 1 item");
    expect(cartChipLabel(3)).toBe("View cart, 3 items");
    expect(cartChipLabel(12)).toBe("View cart, 12 items");
  });

  it("starts with the count the shopper sees inside it, and never counts a fraction", () => {
    expect(cartChipLabel(2.9)).toBe("View cart, 2 items");
    expect(cartChipLabel(0)).toBe("View cart, 0 items");
  });

  it("calls the thing a cart, never a bag", () => {
    for (const text of Object.values(messages.cartSurface)) {
      expect(text.toLowerCase()).not.toContain("bag");
      expect(text).not.toContain("!");
    }
  });
});

describe("cart delivery estimate", () => {
  const saved: SavedDeliveryLocation = {
    source: "area", label: "Kimihurura", status: "DELIVERABLE",
    feeRwf: 1500, bandLabel: null, point: { lat: -1.95, lng: 30.08 },
  };
  it("uses a saved fee only for standard delivery and keeps zero fees", () => {
    expect(deliveryHint(saved, false, "en")).toBe("Estimate for Kimihurura · RWF 1,500");
    expect(deliveryHint({ ...saved, feeRwf: 0 }, false, "fr")).toBe("Estimation pour Kimihurura · RWF 0");
    expect(deliveryHint(saved, true, "en")).toBe("Shown before you pay at checkout");
    expect(deliveryHint({ ...saved, status: "UNCHECKED" }, false, "en")).not.toContain("RWF");
    expect(deliveryHint({ ...saved, status: "STAFF_REVIEW" }, false, "en")).toContain("team");
    expect(deliveryHint(null, false, "fr")).toContain("paiement");
  });
  it("uses Neza's own language for the cart chip", () => {
    expect(cartChipLabel(1, "fr")).toBe("Voir le panier, 1 article");
    expect(cartChipLabel(2, "fr")).toBe("Voir le panier, 2 articles");
  });
});

describe("arrival cue", () => {
  it("bumps with a ring when motion is allowed", () => {
    expect(arrivalCue(false)).toEqual({ kind: "bump", durationMs: ARRIVAL_BUMP_MS });
    expect(ARRIVAL_BUMP_MS).toBeGreaterThanOrEqual(400);
    expect(ARRIVAL_BUMP_MS).toBeLessThanOrEqual(900);
  });

  it("shows a still ring for about 1.5 s under reduced motion instead of nothing", () => {
    expect(arrivalCue(true)).toEqual({ kind: "still", durationMs: ARRIVAL_STILL_MS });
    expect(ARRIVAL_STILL_MS).toBe(1500);
  });
});

describe("messages", () => {
  it("keeps the stream's strings in their own top-level block between cart and checkout", async () => {
    const source = await fs.readFile(
      path.resolve(process.cwd(), "src/messages/en.ts"),
      "utf8",
    );
    const topLevel = [...source.matchAll(/^ {2}(\w+): \{$/gm)].map((m) => m[1]);
    const cart = topLevel.indexOf("cart");
    const own = topLevel.indexOf("cartSurface");
    expect(cart).toBeGreaterThanOrEqual(0);
    expect(own).toBeGreaterThan(cart);
    expect(own).toBeLessThan(topLevel.indexOf("checkout"));
  });
});
