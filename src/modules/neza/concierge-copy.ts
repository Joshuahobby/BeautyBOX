import type { Locale } from "./chat";

// Neza 2.0 (Phase 2 M3c): BeautyBOX's own wording for the marketplace concierge, in English and
// French ("vous"). It is fixed text: the model never writes it and it carries no price, link or
// shop name. The French needs the bilingual reviewer's check before the concierge is switched on.

export type ConciergeCopy = {
  /** The whole answer to "how do I sell on BeautyBOX?". True whether applications are open or closed. */
  vendorOnboarding: string;
  /** The label of the button to /sell under that answer. */
  sellLabel: string;
  /** The delivery promise when a bag cannot go out the same day. */
  nextMorning: string;
  /** The distance band beyond the last priced one: staff set that fee by hand. */
  overMaxBand: string;
};

const COPY: Record<Locale, ConciergeCopy> = {
  en: {
    vendorOnboarding:
      "Beauty and personal-care shops in Kigali can apply to sell on BeautyBOX. The seller page below shows whether applications are open right now, how to apply, and where to sign in to follow an application.",
    sellLabel: "Sell on BeautyBOX",
    nextMorning: "Next morning in Kigali",
    overMaxBand: "over 20 km",
  },
  fr: {
    vendorOnboarding:
      "Les boutiques de beauté et de soins de Kigali peuvent demander à vendre sur BeautyBOX. La page vendeurs ci-dessous indique si les candidatures sont ouvertes en ce moment, comment postuler et où vous connecter pour suivre une candidature.",
    sellLabel: "Vendre sur BeautyBOX",
    nextMorning: "Le lendemain matin à Kigali",
    overMaxBand: "plus de 20 km",
  },
};

export function conciergeCopy(locale: Locale): ConciergeCopy {
  return COPY[locale] ?? COPY.en;
}
