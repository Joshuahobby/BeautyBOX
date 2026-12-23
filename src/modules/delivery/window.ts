import type { SettingsVersion } from "@/generated/prisma/client";
import { evaluateKigaliDeliveryWindow, type WeeklyHours } from "@/lib/kigali-cutoff";

/**
 * When a bag can be delivered (DR-175): the same day, or the next morning when the bag has a
 * marketplace shop's goods and it is past the Kigali cutoff, a shop is closed or closing soon,
 * or a shop's opening hours are missing. `label` is what the shopper may be told.
 *
 * DR-094: the same-day wording comes only from settings.deliveryPromise. When none is set the
 * label is null: no speed promise is made up.
 */
export function estimateDeliveryWindow(input: {
  settings: Pick<SettingsVersion, "deliveryPromise" | "sameDayCutoffKigali" | "shopClosingBufferMinutes">;
  hasThirdPartyShop: boolean;
  /** The marketplace shops' weekly hours only; null for a shop whose hours are missing or invalid. */
  shopHours: readonly (WeeklyHours | null)[];
  at: Date;
}): { window: "SAME_DAY" | "NEXT_MORNING"; label: string | null; reason: string } {
  const promise = input.settings.deliveryPromise?.trim() || null;
  const result = evaluateKigaliDeliveryWindow({
    now: input.at,
    hasThirdPartyShop: input.hasThirdPartyShop,
    cutoffKigali: input.settings.sameDayCutoffKigali,
    closingBufferMinutes: input.settings.shopClosingBufferMinutes,
    shopHours: input.shopHours,
    // Always passed, so the helper never falls back to its built-in default promise.
    sameDayLabel: promise ?? "",
  });
  return { window: result.window, label: result.window === "SAME_DAY" ? promise : result.label, reason: result.reason };
}
