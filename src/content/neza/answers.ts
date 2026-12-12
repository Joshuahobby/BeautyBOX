import type { Locale, Topic } from "@/modules/neza/turn";

/**
 * Neza's topic answers, paired in English and French.
 *
 * REVIEW GATE. Every item below ships as `draft`. A draft is never shown to a shopper:
 * `answerTopics` shows a localized fallback instead. An item becomes publishable only
 * when a nominated bilingual human reviewer is named in `reviewer` and the review date
 * is set in `reviewedOn` (ISO date) AND `status` is changed to "reviewed" by that
 * review. No agent may set these fields. Draft text may be read only through the
 * synthetic-only evaluation entry point in `src/modules/neza/help.ts`.
 *
 * A pair is reviewed as a pair: both languages, every variant, its link labels and the
 * shared strings it uses (ORIGINAL_TEXT_LABEL, fallback wording below).
 *
 * SOURCE BINDING. A pair whose `source.kind` is "policy" carries a fingerprint of the
 * exact passage in `src/content/policies.ts` it was written against. When that passage
 * changes, the pair is stale and withdrawn until re-reviewed. After re-review, replace
 * the fingerprint using `passageFingerprint` (see tests/unit/neza-help.test.ts, which
 * fails with the new value when a passage moves).
 *
 * Live values (payment methods, support hours, dispatch hours, the delivery promise)
 * are inserted into `{token}` slots at answer time; nothing here states a fee, a
 * deadline of the shop's own or an hour. Link targets are storefront pages, which are
 * English only, so French link labels say so.
 */

export type ReviewStatus = "draft" | "reviewed";

export type Review = {
  status: ReviewStatus;
  /** Bilingual reviewer nominated by the founder. Required when status is "reviewed". */
  reviewer?: string;
  /** ISO date (YYYY-MM-DD) of the sign-off. Required when status is "reviewed". */
  reviewedOn?: string;
};

export type AnswerText = { text: string; linkLabel: string };

export type AnswerSource =
  | {
      kind: "policy";
      policy: "delivery-returns" | "terms" | "privacy";
      /** Section headings of the passage the answer relies on, in order. */
      headings: readonly string[];
      /** Fingerprint of that passage when the pair was written. */
      fingerprint: string;
    }
  /** Built only from live structured values and fixed wording. */
  | { kind: "live" }
  /** Fixed wording that states no shop policy. */
  | { kind: "fixed" };

export type AnswerPair = Review & {
  topic: Topic;
  source: AnswerSource;
  /** Storefront destination for the answer (English-only pages). */
  href: string;
  /** Variants chosen by live facts. Every variant carries both languages. */
  variants: Readonly<Record<string, { en: AnswerText; fr: AnswerText }>>;
};

/** Shown around an English free-text setting that has no current reviewed French. */
export const ORIGINAL_TEXT_LABEL: Record<Locale, string> = {
  en: "{value}",
  fr: "« {value} » (texte d’origine, en anglais)",
};

export type SettingField =
  | "deliveryPromise"
  | "supportContact.hours"
  | "dispatchLocation.hours";

export type SettingTranslation = Review & {
  field: SettingField;
  /** `fingerprintText` of the exact English value this translation was written for. */
  fingerprint: string;
  fr: string;
};

/**
 * Reviewed French for free-text settings the founder has typed in English. Keyed by field
 * and fingerprint of the exact value: any edit of the setting removes the match and the
 * shopper sees the English original, labelled. Intentionally empty until the founder
 * supplies the real values and a reviewer translates them.
 */
export const SETTING_TRANSLATIONS: readonly SettingTranslation[] = [];

const POLICY = "/help/delivery-returns";
const EN_ONLY = " (en anglais)";

export const ANSWER_PAIRS: readonly AnswerPair[] = [
  {
    topic: "delivery",
    status: "draft",
    source: {
      kind: "policy",
      policy: "delivery-returns",
      headings: ["Delivery in Kigali"],
      fingerprint: "456c412ec4de81d1d53df48d616bccdb",
    },
    href: POLICY,
    variants: {
      base: {
        en: {
          text: "We deliver from our shop in Kigali, within the service area supported at checkout. The delivery fee depends on the distance to your confirmed destination, so I can’t give you a fee for a district or an area. Use “Deliver to” at the top of the shop to check your destination. The fee and the full total are always shown before you pay.",
          linkLabel: "Delivery and returns policy",
        },
        fr: {
          text: "Nous livrons depuis notre boutique de Kigali, dans la zone de service proposée au moment du paiement. Les frais de livraison dépendent de la distance jusqu’à votre destination confirmée ; je ne peux donc pas vous indiquer de tarif pour un quartier ou une zone. Utilisez « Deliver to » (« Livrer à »), en haut de la boutique, pour vérifier votre destination. Les frais et le montant total sont toujours affichés avant le paiement.",
          linkLabel: `Politique de livraison et de retour${EN_ONLY}`,
        },
      },
      promise: {
        en: {
          text: "We deliver from our shop in Kigali, within the service area supported at checkout. The delivery fee depends on the distance to your confirmed destination, so I can’t give you a fee for a district or an area. Use “Deliver to” at the top of the shop to check your destination. The fee and the full total are always shown before you pay. Delivery time shown by the shop: {promise}",
          linkLabel: "Delivery and returns policy",
        },
        fr: {
          text: "Nous livrons depuis notre boutique de Kigali, dans la zone de service proposée au moment du paiement. Les frais de livraison dépendent de la distance jusqu’à votre destination confirmée ; je ne peux donc pas vous indiquer de tarif pour un quartier ou une zone. Utilisez « Deliver to » (« Livrer à »), en haut de la boutique, pour vérifier votre destination. Les frais et le montant total sont toujours affichés avant le paiement. Délai de livraison indiqué par la boutique : {promise}",
          linkLabel: `Politique de livraison et de retour${EN_ONLY}`,
        },
      },
    },
  },
  {
    topic: "payment",
    status: "draft",
    source: {
      kind: "policy",
      policy: "delivery-returns",
      headings: ["Payments and refunds"],
      fingerprint: "44fe3bc752cace584df26e27d2904d6e",
    },
    href: POLICY,
    variants: {
      methods: {
        en: {
          text: "You can pay by mobile money: {methods}. Approve the request on your own phone. Never share your wallet PIN with BeautyBOX or anyone else. Checkout always shows the methods available at that moment.",
          linkLabel: "Payments and refunds guide",
        },
        fr: {
          text: "Vous pouvez payer par mobile money : {methods}. Validez la demande sur votre propre téléphone. Ne communiquez jamais votre code PIN mobile money à BeautyBOX ni à personne d’autre. La page de paiement affiche toujours les moyens disponibles à ce moment-là.",
          linkLabel: `Guide des paiements et remboursements${EN_ONLY}`,
        },
      },
      unavailable: {
        en: {
          text: "I can’t confirm which mobile-money methods are available right now. Checkout shows the methods available at that moment. Never share your wallet PIN with anyone.",
          linkLabel: "Payments and refunds guide",
        },
        fr: {
          text: "Je ne peux pas confirmer pour le moment quels moyens de paiement mobile money sont disponibles. La page de paiement affiche les moyens disponibles à ce moment-là. Ne communiquez jamais votre code PIN mobile money à personne.",
          linkLabel: `Guide des paiements et remboursements${EN_ONLY}`,
        },
      },
    },
  },
  {
    topic: "returns",
    status: "draft",
    source: {
      kind: "policy",
      policy: "delivery-returns",
      headings: [
        "Damaged, incorrect or defective products",
        "Change-of-mind returns",
      ],
      fingerprint: "1fe3ebeaec9577f723f33fc511769859",
    },
    href: POLICY,
    variants: {
      base: {
        en: {
          text: "For a change-of-mind return, contact BeautyBOX within seven calendar days of delivery. The item must be unused, unopened and in its original packaging, with seals and labels intact. Opened cosmetics and other hygiene-sensitive products cannot be returned for a change of mind. We will explain the return arrangement and any return-delivery cost before you decide whether to go ahead. For a damaged, incorrect or defective item, keep the item and its packaging and contact support as soon as you notice the problem, with photos if useful. Do not send anything back before you receive return instructions. The Help page lists how to contact support.",
          linkLabel: "Delivery and returns policy",
        },
        fr: {
          text: "Pour un retour par simple changement d’avis, contactez BeautyBOX dans les sept jours calendaires suivant la livraison. L’article doit être inutilisé, non ouvert et dans son emballage d’origine, avec ses scellés et ses étiquettes intacts. Les cosmétiques ouverts et les autres produits sensibles sur le plan de l’hygiène ne peuvent pas être retournés pour un changement d’avis. Nous vous expliquerons les modalités du retour et les éventuels frais de retour avant que vous décidiez de poursuivre ou non. Pour un article endommagé, incorrect ou défectueux, conservez l’article et son emballage et contactez le service client dès que vous constatez le problème, avec des photos si cela est utile. Ne renvoyez rien avant d’avoir reçu les instructions de retour. La page d’aide indique comment joindre le service client.",
          linkLabel: `Politique de livraison et de retour${EN_ONLY}`,
        },
      },
    },
  },
  {
    topic: "support-hours",
    status: "draft",
    source: { kind: "live" },
    href: "/help",
    variants: {
      hours: {
        en: {
          text: "BeautyBOX support hours: {hours}. These are not the shop’s opening hours or its dispatch hours. Contact details are on the Help page.",
          linkLabel: "Open Help",
        },
        fr: {
          text: "Horaires du service client de BeautyBOX : {hours}. Ce ne sont ni les horaires d’ouverture de la boutique ni ses horaires d’expédition. Les coordonnées figurent sur la page d’aide.",
          linkLabel: `Ouvrir l’aide${EN_ONLY}`,
        },
      },
      unknown: {
        en: {
          text: "BeautyBOX has not published support hours right now. The Help page lists the support contact details when they are available.",
          linkLabel: "Open Help",
        },
        fr: {
          text: "BeautyBOX n’a pas publié d’horaires du service client pour le moment. La page d’aide indique les coordonnées du service client lorsqu’elles sont disponibles.",
          linkLabel: `Ouvrir l’aide${EN_ONLY}`,
        },
      },
    },
  },
  {
    topic: "dispatch-hours",
    status: "draft",
    source: { kind: "live" },
    href: "/help#delivery-help",
    variants: {
      hours: {
        en: {
          text: "Dispatch hours: {hours}. These are the times when orders leave the shop. They are not the shop’s opening hours or its support hours, and they are not a delivery time.",
          linkLabel: "Delivery help",
        },
        fr: {
          text: "Horaires d’expédition : {hours}. Ce sont les heures auxquelles les commandes quittent la boutique. Ce ne sont ni les horaires d’ouverture de la boutique ni ceux du service client, et ils n’indiquent pas de délai de livraison.",
          linkLabel: `Aide à la livraison${EN_ONLY}`,
        },
      },
      unknown: {
        en: {
          text: "BeautyBOX has not published dispatch hours right now. The Help page lists delivery guidance and the support contact details.",
          linkLabel: "Delivery help",
        },
        fr: {
          text: "BeautyBOX n’a pas publié d’horaires d’expédition pour le moment. La page d’aide indique les conseils de livraison et les coordonnées du service client.",
          linkLabel: `Aide à la livraison${EN_ONLY}`,
        },
      },
    },
  },
  {
    topic: "opening-hours",
    status: "draft",
    source: { kind: "fixed" },
    href: "/help",
    variants: {
      base: {
        en: {
          text: "BeautyBOX has not published opening hours for the shop, so I can’t say when it is open. Support hours and dispatch hours are different; you can ask me about either. The Help page has the shop’s address and contact details.",
          linkLabel: "Open Help",
        },
        fr: {
          text: "BeautyBOX n’a pas publié d’horaires d’ouverture pour la boutique ; je ne peux donc pas dire quand elle est ouverte. Les horaires du service client et les horaires d’expédition sont différents : vous pouvez me demander les uns ou les autres. La page d’aide indique l’adresse de la boutique et ses coordonnées.",
          linkLabel: `Ouvrir l’aide${EN_ONLY}`,
        },
      },
    },
  },
  {
    topic: "order",
    status: "draft",
    source: { kind: "fixed" },
    href: "/order-access",
    variants: {
      base: {
        en: {
          text: "For anything about a specific order, open your private order page, use Track your order to find it again, or contact support through the Help page. I never ask for an order reference or personal details, so please don’t type them here.",
          linkLabel: "Track your order",
        },
        fr: {
          text: "Pour toute question sur une commande précise, ouvrez votre page de commande privée, utilisez « Track your order » (Suivre votre commande) pour la retrouver, ou contactez le service client depuis la page d’aide. Je ne demande jamais de référence de commande ni de données personnelles : merci de ne pas les saisir ici.",
          linkLabel: `Suivre votre commande${EN_ONLY}`,
        },
      },
    },
  },
  {
    topic: "health",
    status: "draft",
    source: { kind: "fixed" },
    href: "/help",
    variants: {
      base: {
        en: {
          text: "I can’t advise on skin conditions, allergies or treatments, and I can’t say that a product treats or cures anything. For that, please speak to a pharmacist or another health professional.",
          linkLabel: "Open Help",
        },
        fr: {
          text: "Je ne peux pas vous conseiller sur une affection de la peau, une allergie ou un traitement, ni affirmer qu’un produit soigne ou guérit quoi que ce soit. Pour cela, adressez-vous à un pharmacien ou à un autre professionnel de santé.",
          linkLabel: `Ouvrir l’aide${EN_ONLY}`,
        },
      },
    },
  },
];

/**
 * Wording when a topic has no current reviewed pair (draft, stale source, missing). It
 * names the topic, says the source is in English and points to the source and Help. It
 * promises no agent and no reply. Part of the same bilingual review, tracked by `review`.
 */
export const FALLBACK = {
  review: { status: "draft" } as Review,
  topicName: {
    delivery: { en: "delivery", fr: "la livraison" },
    payment: { en: "payment", fr: "le paiement" },
    returns: { en: "returns", fr: "les retours" },
    "support-hours": { en: "support hours", fr: "les horaires du service client" },
    "dispatch-hours": { en: "dispatch hours", fr: "les horaires d’expédition" },
    "opening-hours": { en: "opening hours", fr: "les horaires d’ouverture" },
    order: { en: "an order", fr: "une commande" },
    health: { en: "treatments and health advice", fr: "les traitements et les conseils de santé" },
  } satisfies Record<Topic, Record<Locale, string>>,
  text: {
    en: "I can’t give a reviewed answer about {topic} right now. The link below opens the current page, in English. The Help page lists how to contact BeautyBOX support.",
    fr: "Je ne peux pas vous donner de réponse vérifiée sur {topic} pour le moment. Le lien ci-dessous ouvre la page à jour, en anglais. La page d’aide indique comment joindre le service client de BeautyBOX.",
  } satisfies Record<Locale, string>,
  sourceLabel: {
    en: "Read the source (English)",
    fr: "Lire la source (en anglais)",
  } satisfies Record<Locale, string>,
  helpLabel: {
    en: "Open Help",
    fr: "Ouvrir l’aide (en anglais)",
  } satisfies Record<Locale, string>,
  helpHref: "/help",
};
