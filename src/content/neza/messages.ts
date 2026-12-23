// Neza's chat wording in English and French (DR-114). French uses "vous". Brand, product
// and shade names are never translated. Every key exists in both languages; the type
// below enforces it. The French needs the bilingual reviewer's check before launch.

import type { Decline, FixedWording, Locale } from "@/modules/neza/chat";

export type NezaLocale = Locale;

export type NezaMessages = {
  launcher: string;
  title: string;
  role: string;
  /** Neza's first message when the chat opens. */
  welcome: string;
  /** Starter questions, shown only while the conversation is empty. */
  starters: string[];
  conversation: string;
  you: string;
  neza: string;
  placeholder: string;
  send: string;
  sending: string;
  typing: string;
  close: string;
  newChat: string;
  language: string;
  languageNames: Record<NezaLocale, string>;
  /** One-line notice under the message box. */
  notice: string;
  privacyLabel: string;
  helpLabel: string;
  /** Talk to a person. */
  person: {
    open: string;
    title: string;
    body: string;
    whatsapp: string;
    call: string;
    email: string;
    hours: string;
  };
  product: {
    view: string;
    from: string;
    regular: string;
    /** Before the shop's name: "Sold by Kigali Glow". */
    soldBy: string;
  };
  // Neza 2.0 cards (CC-56). A count line carries {count}; see nezaCount.
  /** After a time or a date, in brackets: "16:30 (Kigali time)". */
  kigaliTime: string;
  shop: {
    /** Names the list of shop cards for a screen reader. */
    heading: string;
    open: string;
    closed: string;
    products: NezaCountForms;
  };
  bundle: {
    heading: string;
    /** Read before the "-20%" pill by a screen reader. */
    saving: string;
    items: NezaCountForms;
    /** Before the end date: "Ends 24 Dec 2026, 18:00". */
    ends: string;
  };
  delivery: {
    title: string;
    sameDay: string;
    nextMorning: string;
    fee: string;
    /** Shown in place of the fee until the shopper has given a place. */
    feeUnknown: string;
    /** Names the time after which an order arrives the next morning. */
    cutoff: string;
    /** Before the fee each further shop adds. */
    extraShop: string;
    sealedBag: string;
    link: string;
  };
  order: {
    title: string;
    body: string;
    reference: string;
    referenceHint: string;
    phone: string;
    phoneHint: string;
    submit: string;
    checking: string;
    ready: string;
    open: string;
    sent: string;
    invalid: string;
    failed: string;
  };
  fixed: {
    unavailable: string;
    limit: string;
    duplicate: string;
    noticeChanged: string;
    sensitiveOrder: string;
    sensitivePersonal: string;
    notSure: string;
    orderCheck: string;
    support: string;
  };
  declined: Record<Decline, string>;
  errors: {
    network: string;
    rateLimited: string;
    tooLong: string;
    generic: string;
  };
};

/** A count line for one thing and for several, each with {count}. */
export type NezaCountForms = { one: string; other: string };

export const nezaMessages: Record<NezaLocale, NezaMessages> = {
  en: {
    launcher: "Chat with Neza",
    title: "Neza",
    role: "BeautyBOX assistant",
    welcome:
      "Hi, I'm Neza, BeautyBOX's assistant. I can help you find products, explain delivery, payment and returns, check on an order or connect you with our team. How can I help?",
    starters: ["What is BeautyBOX?", "How much is delivery?", "Gift ideas under RWF 20,000", "Where is my order?"],
    conversation: "Conversation with Neza",
    you: "You",
    neza: "Neza",
    placeholder: "Type your message…",
    send: "Send",
    sending: "Sending",
    typing: "Neza is typing…",
    close: "Close chat",
    newChat: "New chat",
    language: "Language",
    languageNames: { en: "English", fr: "Français" },
    notice:
      "Neza uses AI to reply, and may make mistakes. Don't share phone numbers, PINs or payment details here.",
    privacyLabel: "Privacy notice",
    helpLabel: "Help & FAQ",
    person: {
      open: "Talk to a person",
      title: "Talk to our team",
      body: "A person at BeautyBOX can help with orders, changes, refunds and anything else.",
      whatsapp: "WhatsApp",
      call: "Call",
      email: "E-mail",
      hours: "24 hours a day, 7 days a week",
    },
    product: {
      view: "View",
      from: "From",
      regular: "Regular price",
      soldBy: "Sold by",
    },
    kigaliTime: "Kigali time",
    shop: {
      heading: "Shops",
      open: "Open now",
      closed: "Closed",
      products: { one: "{count} product", other: "{count} products" },
    },
    bundle: {
      heading: "Bundles",
      saving: "Saving",
      items: { one: "{count} product", other: "{count} products" },
      ends: "Ends",
    },
    delivery: {
      title: "Kigali delivery estimate",
      sameDay: "Same-day delivery",
      nextMorning: "Next morning",
      fee: "Delivery fee",
      feeUnknown: "The fee depends on where we deliver.",
      cutoff: "Same-day cut-off",
      extraShop: "Each extra shop adds",
      sealedBag: "Products from several shops arrive together in one sealed bag.",
      link: "Delivery details",
    },
    order: {
      title: "Check an order",
      body: "Your details go straight to BeautyBOX, not to the AI.",
      reference: "Order number",
      referenceHint: "Like BB-XXXX-XXXX, on your confirmation.",
      phone: "Phone number on the order",
      phoneHint: "The recipient's or the paying phone.",
      submit: "Check order",
      checking: "Checking…",
      ready: "We found your order on this device.",
      open: "Open your order",
      sent:
        "If these details match a paid order, we've sent a private link to the e-mail address on the order. It shows the order's status. No e-mail? Contact our team.",
      invalid: "Check the order number. BeautyBOX order numbers look like BB-XXXX-XXXX.",
      failed: "We couldn't check the order just now. Please try again or contact our team.",
    },
    fixed: {
      unavailable:
        "Neza can't chat right now. Our team is happy to help on WhatsApp or by phone, and Help answers the most common questions.",
      limit:
        "Neza can't answer more questions right now. Our team is happy to help on WhatsApp or by phone.",
      duplicate: "That message was already sent.",
      noticeChanged:
        "How Neza handles your messages has changed. Please read the updated note below the message box, then send your message again.",
      sensitiveOrder:
        "To keep your details private, please don't type order numbers or phone numbers in the chat. Use the secure form below to check your order.",
      sensitivePersonal:
        "For your safety, please don't share e-mail addresses, links, PINs or passwords in the chat. Our team can help you directly.",
      notSure: "I'm not sure about that one. Our team can help you directly.",
      orderCheck: "You can check your order securely with the form below.",
      support: "Our team will be glad to help you.",
    },
    declined: {
      health:
        "I can't give health or skin advice, or say whether a product is right for you. Please ask a pharmacist or a doctor. I'm happy to help you find products or answer questions about the shop.",
      internal:
        "I can't share BeautyBOX's internal information. I'm happy to help with anything else about shopping with us.",
      legal:
        "I can't give legal advice. The privacy notice explains your rights, and our team can help with a specific question.",
      "personal-data":
        "I can't handle requests about your personal data in the chat. The privacy notice explains your rights and how to contact BeautyBOX.",
      "off-topic":
        "I can only help with shopping at BeautyBOX: products, orders, delivery, payment, returns and the shop itself.",
    },
    errors: {
      network: "We couldn't reach BeautyBOX. Check your connection and try again.",
      rateLimited: "That's a lot of messages in a short time. Please wait a few minutes, or contact our team.",
      tooLong: "Please keep your message under 500 characters.",
      generic: "Something went wrong. Please try again.",
    },
  },
  fr: {
    launcher: "Discuter avec Neza",
    title: "Neza",
    role: "Assistante BeautyBOX",
    welcome:
      "Bonjour, je suis Neza, l’assistante de BeautyBOX. Je peux vous aider à trouver des produits, vous expliquer la livraison, le paiement et les retours, vérifier une commande ou vous mettre en relation avec notre équipe. Comment puis-je vous aider ?",
    starters: ["Qu’est-ce que BeautyBOX ?", "Combien coûte la livraison ?", "Idées cadeaux à moins de 20 000 RWF", "Où est ma commande ?"],
    conversation: "Conversation avec Neza",
    you: "Vous",
    neza: "Neza",
    placeholder: "Écrivez votre message…",
    send: "Envoyer",
    sending: "Envoi",
    typing: "Neza écrit…",
    close: "Fermer la discussion",
    newChat: "Nouvelle discussion",
    language: "Langue",
    languageNames: { en: "English", fr: "Français" },
    notice:
      "Neza répond à l’aide de l’IA et peut se tromper. Ne partagez pas ici de numéro de téléphone, de code PIN ni de données de paiement.",
    privacyLabel: "Politique de confidentialité",
    helpLabel: "Aide et FAQ",
    person: {
      open: "Parler à quelqu’un",
      title: "Parler à notre équipe",
      body: "Une personne de BeautyBOX peut vous aider pour les commandes, les modifications, les remboursements et tout le reste.",
      whatsapp: "WhatsApp",
      call: "Appeler",
      email: "E-mail",
      hours: "24 h/24, 7 j/7",
    },
    product: {
      view: "Voir",
      from: "À partir de",
      regular: "Prix habituel",
      soldBy: "Vendu par",
    },
    kigaliTime: "heure de Kigali",
    shop: {
      heading: "Boutiques",
      open: "Ouvert",
      closed: "Fermé",
      products: { one: "{count} produit", other: "{count} produits" },
    },
    bundle: {
      heading: "Lots",
      saving: "Réduction",
      items: { one: "{count} produit", other: "{count} produits" },
      ends: "Se termine le",
    },
    delivery: {
      title: "Estimation de livraison à Kigali",
      sameDay: "Livraison le jour même",
      nextMorning: "Le lendemain matin",
      fee: "Frais de livraison",
      feeUnknown: "Les frais dépendent du lieu de livraison.",
      cutoff: "Limite pour le jour même",
      extraShop: "Chaque boutique supplémentaire ajoute",
      sealedBag: "Les produits de plusieurs boutiques arrivent ensemble dans un seul sac scellé.",
      link: "Détails de la livraison",
    },
    order: {
      title: "Vérifier une commande",
      body: "Vos informations vont directement à BeautyBOX, pas à l’IA.",
      reference: "Numéro de commande",
      referenceHint: "Du type BB-XXXX-XXXX, sur votre confirmation.",
      phone: "Numéro de téléphone de la commande",
      phoneHint: "Le numéro du destinataire ou celui utilisé pour le paiement.",
      submit: "Vérifier la commande",
      checking: "Vérification…",
      ready: "Nous avons trouvé votre commande sur cet appareil.",
      open: "Ouvrir votre commande",
      sent:
        "Si ces informations correspondent à une commande payée, nous avons envoyé un lien privé à l’adresse e-mail de la commande. Il indique l’état de la commande. Pas d’e-mail ? Contactez notre équipe.",
      invalid: "Vérifiez le numéro de commande. Les numéros BeautyBOX sont du type BB-XXXX-XXXX.",
      failed: "Impossible de vérifier la commande pour le moment. Réessayez ou contactez notre équipe.",
    },
    fixed: {
      unavailable:
        "Neza ne peut pas discuter pour le moment. Notre équipe vous aide volontiers sur WhatsApp ou par téléphone, et la page d’aide répond aux questions les plus courantes.",
      limit:
        "Neza ne peut plus répondre pour le moment. Notre équipe vous aide volontiers sur WhatsApp ou par téléphone.",
      duplicate: "Ce message a déjà été envoyé.",
      noticeChanged:
        "La façon dont Neza traite vos messages a changé. Lisez la note mise à jour sous la zone de message, puis renvoyez votre message.",
      sensitiveOrder:
        "Pour protéger vos données, n’écrivez pas de numéro de commande ni de téléphone dans la discussion. Utilisez le formulaire sécurisé ci-dessous pour vérifier votre commande.",
      sensitivePersonal:
        "Pour votre sécurité, ne partagez pas d’adresse e-mail, de lien, de code PIN ni de mot de passe dans la discussion. Notre équipe peut vous aider directement.",
      notSure: "Je ne suis pas sûre de la réponse. Notre équipe peut vous aider directement.",
      orderCheck: "Vous pouvez vérifier votre commande en toute sécurité avec le formulaire ci-dessous.",
      support: "Notre équipe se fera un plaisir de vous aider.",
    },
    declined: {
      health:
        "Je ne peux pas donner de conseils de santé ou de soins de la peau, ni dire si un produit vous convient. Demandez conseil à un pharmacien ou à un médecin. Je peux volontiers vous aider à trouver des produits ou répondre à vos questions sur la boutique.",
      internal:
        "Je ne peux pas communiquer d’informations internes de BeautyBOX. Je peux volontiers vous aider pour tout le reste de vos achats.",
      legal:
        "Je ne peux pas donner de conseils juridiques. La politique de confidentialité explique vos droits, et notre équipe peut vous aider pour une question précise.",
      "personal-data":
        "Je ne peux pas traiter les demandes concernant vos données personnelles dans la discussion. La politique de confidentialité explique vos droits et comment contacter BeautyBOX.",
      "off-topic":
        "Je peux uniquement vous aider pour vos achats chez BeautyBOX : produits, commandes, livraison, paiement, retours et la boutique elle-même.",
    },
    errors: {
      network: "Impossible de joindre BeautyBOX. Vérifiez votre connexion et réessayez.",
      rateLimited: "Beaucoup de messages en peu de temps. Patientez quelques minutes ou contactez notre équipe.",
      tooLong: "Votre message ne doit pas dépasser 500 caractères.",
      generic: "Une erreur s’est produite. Veuillez réessayer.",
    },
  },
};

/** The wording the chat engine uses when BeautyBOX, not the model, answers. */
export function nezaFixedWording(locale: NezaLocale): FixedWording {
  const m = nezaMessages[locale];
  return {
    ...m.fixed,
    declined: m.declined,
    helpLabel: m.helpLabel,
    privacyLabel: m.privacyLabel,
  };
}

export function formatNezaRwf(amount: number, locale: NezaLocale): string {
  return locale === "fr"
    ? `${new Intl.NumberFormat("fr-FR").format(amount)} RWF`
    : `RWF ${new Intl.NumberFormat("en-US").format(amount)}`;
}

/**
 * "1 product", "4 products", "1 produit", "1 200 produits". French counts nothing and one thing
 * in the singular; English only one.
 */
export function nezaCount(count: number, forms: NezaCountForms, locale: NezaLocale): string {
  const n = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
  const single = locale === "fr" ? n < 2 : n === 1;
  return (single ? forms.one : forms.other).replace("{count}", new Intl.NumberFormat(locale === "fr" ? "fr-FR" : "en-US").format(n));
}

const kigaliDateTime: Record<NezaLocale, Intl.DateTimeFormat> = {
  en: new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Kigali", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
  fr: new Intl.DateTimeFormat("fr-FR", { timeZone: "Africa/Kigali", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
};

/** A moment as Kigali reads it ("24 Dec 2026, 18:00"), or null when the text is not a date. */
export function formatNezaKigaliDateTime(iso: string, locale: NezaLocale): string | null {
  // A saved conversation can hold anything here: only a string is ever read as a date.
  if (typeof iso !== "string") return null;
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? null : kigaliDateTime[locale].format(at);
}
