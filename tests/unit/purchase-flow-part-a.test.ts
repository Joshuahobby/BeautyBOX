import { describe, expect, it } from "vitest";
import { KIGALI_COVERAGE } from "@/config/delivery/kigali";
import { isInsideCoverage } from "@/modules/delivery/coverage";
import { DEMO_COVERAGE } from "@/modules/dev/fixtures";
import { KIGALI_ZONES } from "@/lib/kigali-zones";
import { prefersReducedMotion, runViewTransition } from "@/lib/view-transition";
import {
  swatchToneFor,
  variantLabel,
} from "@/app/(shop)/products/[slug]/ProductPurchase";

describe("purchase-flow Part A helpers", () => {
  it("keeps every Kigali zone preset inside both City of Kigali and demo coverage with valid band fees", () => {
    expect(KIGALI_ZONES.length).toBe(6);
    for (const zone of KIGALI_ZONES) {
      expect(isInsideCoverage(zone.point, KIGALI_COVERAGE)).toBe(true);
      expect(isInsideCoverage(zone.point, DEMO_COVERAGE)).toBe(true);
      expect(zone.bandFeeRwf).toBeGreaterThanOrEqual(1500);
      expect(zone.bandFeeRwf).toBeLessThanOrEqual(4500);
      expect(zone.bandLabel).toMatch(/^\d+-\d+ km$/);
    }
  });

  it("maps shade labels to deterministic CSS swatch tones without inline styles", () => {
    expect(swatchToneFor("Rosy")).toBe("rose");
    expect(swatchToneFor("Royal")).toBe("berry");
    expect(swatchToneFor("Salmon")).toBe("coral");
    expect(swatchToneFor("Brownie")).toBe("mocha");
    expect(swatchToneFor("Honey Blonde")).toBe("honey");
    expect(swatchToneFor("Espresso")).toBe("espresso");
    expect(swatchToneFor(" Porcelain ")).toBe("nude");
    expect(variantLabel({ shade: "Rosy" })).toBe("Rosy");
    expect(variantLabel({})).toBe("Standard");
  });

  it("runs view transitions synchronously when window/document are unavailable", () => {
    expect(prefersReducedMotion()).toBe(false);
    let called = 0;
    runViewTransition(() => {
      called += 1;
    });
    expect(called).toBe(1);
  });

  it("defers afterCommit until an asynchronous startViewTransition callback commits", async () => {
    const order: string[] = [];
    const fakeDoc = {
      startViewTransition(cb: () => void) {
        order.push("scheduled");
        setTimeout(cb, 0);
        return {};
      },
    };
    const prevDoc = globalThis.document;
    try {
      Object.defineProperty(globalThis, "document", {
        value: fakeDoc,
        configurable: true,
      });
      runViewTransition(
        () => {
          order.push("updated");
        },
        () => {
          order.push("afterCommit");
        },
      );
      expect(order).toEqual(["scheduled"]);
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(order).toEqual(["scheduled", "updated", "afterCommit"]);
    } finally {
      if (prevDoc === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        Object.defineProperty(globalThis, "document", {
          value: prevDoc,
          configurable: true,
        });
      }
    }
  });
});
