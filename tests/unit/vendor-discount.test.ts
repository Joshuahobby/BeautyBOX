import { expect, it } from "vitest";
import { discountPreview } from "@/modules/vendors/promotions";

it.each([
  [9500n, 20, 7600n, "NORMAL"],
  [1000n, 21, 800n, "WARN"],
  [15000n, 25, 11300n, "WARN"],
  [1000n, 49, 500n, "WARN"],
  [15000n, 50, 7500n, "STEP_UP"],
  [100n, 90, 100n, "STEP_UP"],
  [500n, 5, 500n, "NORMAL"],
])("discountPreview matches shopper rounding for %s at %s%%", (beforeRwf, percent, afterRwf, band) => {
  expect(discountPreview(beforeRwf, percent)).toEqual({ beforeRwf, afterRwf, band });
});
