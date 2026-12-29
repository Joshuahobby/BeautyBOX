import type { SavedDeliveryLocation } from "@/lib/delivery-location";
import { amount, type Language } from "@/pwa/locale";
import { format, messages } from "@/messages";

/**
 * Where the bag lives outside its two seconds (DR-209): the header Cart button, the cart
 * chip in the Neza chat header and the empty cart. Pure helpers, shared by those surfaces.
 */

/** Spoken name of the small cart chip, for example "View cart, 3 items". */
export function cartChipLabel(count: number, lang: Language = "en"): string {
  const whole = Math.max(0, Math.floor(count));
  if (lang === "fr") return `Voir le panier, ${whole} article${whole > 1 ? "s" : ""}`;
  return whole === 1
    ? messages.cartSurface.viewCartOne
    : format(messages.cartSurface.viewCartMany, { count: whole });
}

/** The saved check estimates a standard delivery only. Checkout re-quotes the actual order. */
export function deliveryHint(
  location: SavedDeliveryLocation | null,
  nonStandard: boolean,
  lang: Language,
): string {
  if (location?.status === "STAFF_REVIEW") {
    return lang === "fr" ? "Frais à confirmer par notre équipe" : "Our team will confirm the fee";
  }
  if (nonStandard || location?.status !== "DELIVERABLE" || location.feeRwf === null) {
    return lang === "fr" ? "Frais indiqués avant le paiement" : "Shown before you pay at checkout";
  }
  const fee = amount(location.feeRwf, lang);
  return lang === "fr" ? `Estimation pour ${location.label} · ${fee}` : `Estimate for ${location.label} · ${fee}`;
}

/** How long the bump and its ring stay on the Cart button, a little past the animation. */
export const ARRIVAL_BUMP_MS = 700;
/** How long the still ring stays under reduced motion. */
export const ARRIVAL_STILL_MS = 1500;

export type ArrivalCue = {
  kind: "bump" | "still";
  durationMs: number;
};

/**
 * What the Cart button does when the bag arrives. With motion it bumps and rings; under
 * reduced motion it shows a ring that does not move, so the arrival is never silent.
 */
export function arrivalCue(reducedMotion: boolean): ArrivalCue {
  return reducedMotion
    ? { kind: "still", durationMs: ARRIVAL_STILL_MS }
    : { kind: "bump", durationMs: ARRIVAL_BUMP_MS };
}
