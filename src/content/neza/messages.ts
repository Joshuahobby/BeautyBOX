// Neza panel strings in English and French (DR-106, DR-108). French uses "vous".
// Brand, product and shade names are never translated: they are printed as the shop
// lists them. Status: DRAFT until the founder's nominated bilingual reviewer signs off
// (plan task 3/7). Every key exists in both languages; the type below enforces it.

import type { Locale } from "@/modules/neza/turn";

export type NezaLocale = Locale;

type Plural = { one: string; other: string };

export type NezaMessages = {
  launcher: string;
  title: string;
  /** Shown under the name in the chat header. */
  role: string;
  identity: string;
  /** Neza's opening question when typed questions are available. */
  prompt: string;
  /** Neza's opening question when only guided choices are available. */
  promptGuided: string;
  /** Accessible name of the conversation. */
  conversation: string;
  /** Screen-reader sender labels. */
  you: string;
  refine: string;
  refineIntro: string;
  close: string;
  language: string;
  languageNames: Record<NezaLocale, string>;
  startOver: string;
  guidedHeading: string;
  guided: {
    findProduct: string;
    delivery: string;
    payment: string;
    returns: string;
    order: string;
    supportHours: string;
    dispatchHours: string;
  };
  criteriaHeading: string;
  fields: {
    type: string;
    brand: string;
    shade: string;
    size: string;
    maxPrice: string;
    ceiling: string;
    under: string;
    upTo: string;
  };
  showMatches: string;
  removeCriterion: string; // {label}
  chip: {
    type: string;
    brand: string;
    shade: string;
    size: string;
    under: string; // {amount}
    upTo: string; // {amount}
    from: string; // {amount}
    above: string; // {amount}
    claim: string; // {claim}
    without: string; // {claim}
  };
  disclosureTitle: string;
  /** Notice for the local simulated assistant (synthetic-v1). */
  disclosureBody: string;
  /** Notice for the hosted interpreter (openrouter-v1, DR-111). */
  disclosureBodyHosted: string;
  disclosureNoPrivate: string;
  privacyLink: string;
  questionLabel: string;
  questionHint: string;
  send: string;
  sending: string;
  thinking: string;
  resultsHeading: string;
  count: Plural & { zero: string };
  answersHeading: string;
  option: string; // {label}
  available: string;
  demo: string;
  openProduct: string; // {title}
  languageInText: Record<NezaLocale, string>;
  status: Record<"EMPTY" | "MISSING_EVIDENCE" | "INCOMPLETE" | "READ_FAILED", string>;
  showAnyway: string;
  codes: Record<
    | "CLARIFY"
    | "GUIDED_FALLBACK"
    | "DUPLICATE_TURN"
    | "NOTICE_CHANGED"
    | "TYPED_LIMIT"
    | "SENSITIVE",
    string
  >;
  translated: string; // {language}
  helpRoute: string;
  helpRouteBody: string;
  /** Neza's written answer to a shop question (DR-113). */
  written: {
    note: string;
    sources: string;
  };
  /** Fixed wording when Neza declines to answer (DR-113). */
  refused: Record<"health" | "order" | "internal" | "privacy-request" | "off-topic" | "not-found", string>;
  trackOrder: string;
  contactSupport: string;
  errors: {
    disabled: string;
    rateLimited: string;
    network: string;
    generic: string;
  };
};

export const nezaMessages: Record<NezaLocale, NezaMessages> = {
  en: {
    launcher: "Ask Neza",
    title: "Neza",
    role: "Shopping assistant",
    identity:
      "Neza is BeautyBOX's automated shopping assistant. Neza finds items on the Kigali shelf and explains how the shop works.",
    prompt: "What are you looking for? Type it in your own words, or choose a topic.",
    promptGuided: "What are you looking for? Choose a topic, or use Refine search.",
    conversation: "Conversation with Neza",
    you: "You",
    refine: "Refine search",
    refineIntro: "Fill in what you know. Every field is optional.",
    close: "Close Neza",
    language: "Language",
    languageNames: { en: "English", fr: "Français" },
    startOver: "Start again",
    guidedHeading: "Choose a topic",
    guided: {
      findProduct: "Find a product",
      delivery: "Check delivery",
      payment: "Ways to pay",
      returns: "Returns",
      order: "Help with an order",
      supportHours: "Support hours",
      dispatchHours: "Dispatch hours",
    },
    criteriaHeading: "What you are looking for",
    fields: {
      type: "Product type",
      brand: "Brand",
      shade: "Shade",
      size: "Size",
      maxPrice: "Budget (RWF)",
      ceiling: "Budget limit",
      under: "Less than",
      upTo: "Up to and including",
    },
    showMatches: "Show matches",
    removeCriterion: "Remove: {label}",
    chip: {
      type: "Type: {value}",
      brand: "Brand: {value}",
      shade: "Shade: {value}",
      size: "Size: {value}",
      under: "Less than {amount}",
      upTo: "Up to {amount}",
      from: "From {amount}",
      above: "More than {amount}",
      claim: "{claim}",
      without: "Without {claim}",
    },
    disclosureTitle: "Before you type",
    disclosureBody:
      "Neza is running as a local simulated assistant for testing. Your question, the language you chose and your current search requirements are processed on the BeautyBOX server only. Nothing is sent to an outside service.",
    disclosureBodyHosted:
      "Neza uses an AI service to read your question and, for questions about the shop, to write an answer from BeautyBOX's published pages. Your question, the language you chose and your current search requirements are sent through OpenRouter to Anthropic, or to Google if Anthropic is unavailable. These services are set up not to keep your question or use it to train AI. Products, prices and stock always come from BeautyBOX. A written answer links to the pages it is based on; they have the full details.",
    disclosureNoPrivate:
      "Do not type phone numbers, order references, payment details or PINs. For an order, use Help.",
    privacyLink: "Privacy notice",
    questionLabel: "Your question",
    questionHint: "For example: a hair oil under RWF 10,000.",
    send: "Send question",
    sending: "Sending your question",
    thinking: "Neza is looking into it.",
    resultsHeading: "Matches",
    count: {
      zero: "No matching options.",
      one: "Showing 1 matching option.",
      other: "Showing {count} matching options.",
    },
    answersHeading: "Shop answers",
    option: "Option: {label}",
    available: "Available",
    demo: "Demo item",
    openProduct: "View {title}",
    languageInText: { en: "English", fr: "French" },
    status: {
      EMPTY:
        "We checked the whole shelf and nothing meets every requirement. Try removing one.",
      MISSING_EVIDENCE:
        "Some items match your other requirements, but their product details do not confirm every one. Would you like to see them anyway?",
      INCOMPLETE:
        "We could not finish checking the shelf, so this list may be incomplete. Please try again.",
      READ_FAILED:
        "We could not read the shelf just now. Please try again or browse the shop.",
    },
    showAnyway: "Show them anyway",
    codes: {
      CLARIFY:
        "Could you tell me a little more? Rephrase your question or use Refine search.",
      GUIDED_FALLBACK:
        "Neza could not process that question. The topics and Refine search still work.",
      DUPLICATE_TURN:
        "That question was already sent. Use the topics or Refine search to continue.",
      NOTICE_CHANGED:
        "The notice about how your question is processed has changed. Please read it again before you send.",
      TYPED_LIMIT:
        "You have asked many questions in a short time. The topics and Refine search still work.",
      SENSITIVE:
        "For questions about an order or a payment, please use Help. Neza does not handle private details.",
    },
    translated: "The source for this answer is in {language}.",
    helpRoute: "Go to Help",
    helpRouteBody: "Help has delivery, payment and order guidance and the support contact.",
    written: {
      note: "Neza wrote this from the shop's pages. Check them for the full details.",
      sources: "From the shop's pages:",
    },
    refused: {
      health:
        "I can't give health or skin advice, or say whether a product is right for your body. Please ask a pharmacist or a doctor.",
      order:
        "I can't look into a specific order, payment or complaint. Support can help with those, and you can track an order with its number and your phone number.",
      internal:
        "I can't share BeautyBOX's internal information. I'm happy to help with anything else about the shop.",
      "privacy-request":
        "I can't handle requests about your personal data or give legal advice. The privacy notice explains your rights and how to contact BeautyBOX.",
      "off-topic":
        "I can only help with shopping at BeautyBOX: products, delivery, payment, returns and the shop itself.",
      "not-found":
        "I couldn't find that in the shop's information. Support can help, and Help explains how to reach them.",
    },
    trackOrder: "Track an order",
    contactSupport: "Contact support",
    errors: {
      disabled: "Neza is not available right now. Shop search and Help still work.",
      rateLimited: "Too many requests in a short time. Please wait a few minutes.",
      network: "We couldn't reach BeautyBOX. Check your connection and try again.",
      generic: "Something went wrong. Please try again.",
    },
  },
  fr: {
    launcher: "Demander à Neza",
    title: "Neza",
    role: "Assistante d’achat",
    identity:
      "Neza est l’assistante d’achat automatisée de BeautyBOX. Neza trouve des articles en rayon à Kigali et vous explique le fonctionnement de la boutique.",
    prompt: "Que recherchez-vous ? Écrivez-le avec vos propres mots ou choisissez un sujet.",
    promptGuided: "Que recherchez-vous ? Choisissez un sujet ou utilisez « Affiner la recherche ».",
    conversation: "Conversation avec Neza",
    you: "Vous",
    refine: "Affiner la recherche",
    refineIntro: "Indiquez ce que vous savez. Tous les champs sont facultatifs.",
    close: "Fermer Neza",
    language: "Langue",
    languageNames: { en: "English", fr: "Français" },
    startOver: "Recommencer",
    guidedHeading: "Choisissez un sujet",
    guided: {
      findProduct: "Trouver un produit",
      delivery: "Vérifier la livraison",
      payment: "Moyens de paiement",
      returns: "Retours",
      order: "Aide pour une commande",
      supportHours: "Horaires du service client",
      dispatchHours: "Horaires d’expédition",
    },
    criteriaHeading: "Ce que vous recherchez",
    fields: {
      type: "Type de produit",
      brand: "Marque",
      shade: "Teinte",
      size: "Format",
      maxPrice: "Budget (RWF)",
      ceiling: "Limite du budget",
      under: "Moins de",
      upTo: "Jusqu’à (inclus)",
    },
    showMatches: "Voir les résultats",
    removeCriterion: "Retirer : {label}",
    chip: {
      type: "Type : {value}",
      brand: "Marque : {value}",
      shade: "Teinte : {value}",
      size: "Format : {value}",
      under: "Moins de {amount}",
      upTo: "Jusqu’à {amount}",
      from: "À partir de {amount}",
      above: "Plus de {amount}",
      claim: "{claim}",
      without: "Sans {claim}",
    },
    disclosureTitle: "Avant de saisir votre question",
    disclosureBody:
      "Neza fonctionne actuellement comme une assistante simulée, en local, à des fins de test. Votre question, la langue choisie et les critères de votre recherche en cours sont traités uniquement sur le serveur de BeautyBOX. Rien n’est envoyé à un service extérieur.",
    disclosureBodyHosted:
      "Neza utilise un service d’IA pour lire votre question et, pour les questions sur la boutique, pour rédiger une réponse à partir des pages publiées par BeautyBOX. Votre question, la langue choisie et les critères de votre recherche en cours sont transmis via OpenRouter à Anthropic, ou à Google si Anthropic n’est pas disponible. Ces services sont configurés pour ne pas conserver votre question ni l’utiliser pour entraîner une IA. Les produits, les prix et le stock proviennent toujours de BeautyBOX. Une réponse rédigée renvoie aux pages sur lesquelles elle s’appuie ; elles donnent tous les détails.",
    disclosureNoPrivate:
      "Ne saisissez pas de numéro de téléphone, de référence de commande, de données de paiement ni de code PIN. Pour une commande, utilisez la page d’aide.",
    privacyLink: "Politique de confidentialité (en anglais)",
    questionLabel: "Votre question",
    questionHint: "Par exemple : une huile pour cheveux à moins de 10 000 RWF.",
    send: "Envoyer la question",
    sending: "Envoi de votre question",
    thinking: "Neza cherche la réponse.",
    resultsHeading: "Résultats",
    count: {
      zero: "Aucune option ne correspond.",
      one: "1 option correspondante affichée.",
      other: "{count} options correspondantes affichées.",
    },
    answersHeading: "Réponses de la boutique",
    option: "Option : {label}",
    available: "Disponible",
    demo: "Article de démonstration",
    openProduct: "Voir {title}",
    languageInText: { en: "anglais", fr: "français" },
    status: {
      EMPTY:
        "Nous avons vérifié tout le rayon et aucun article ne remplit tous les critères. Essayez d’en retirer un.",
      MISSING_EVIDENCE:
        "Certains articles correspondent à vos autres critères, mais leur fiche produit ne les confirme pas tous. Voulez-vous les voir quand même ?",
      INCOMPLETE:
        "Nous n’avons pas pu vérifier tout le rayon : cette liste peut être incomplète. Veuillez réessayer.",
      READ_FAILED:
        "Nous n’avons pas pu consulter le rayon pour le moment. Veuillez réessayer ou parcourir la boutique.",
    },
    showAnyway: "Les voir quand même",
    codes: {
      CLARIFY:
        "Pouvez-vous préciser votre demande ? Reformulez votre question ou utilisez « Affiner la recherche ».",
      GUIDED_FALLBACK:
        "Neza n’a pas pu traiter cette question. Les sujets et « Affiner la recherche » restent disponibles.",
      DUPLICATE_TURN:
        "Cette question a déjà été envoyée. Utilisez les sujets ou « Affiner la recherche » pour continuer.",
      NOTICE_CHANGED:
        "L’information sur le traitement de votre question a changé. Veuillez la relire avant d’envoyer votre question.",
      TYPED_LIMIT:
        "Vous avez posé beaucoup de questions en peu de temps. Les sujets et « Affiner la recherche » restent disponibles.",
      SENSITIVE:
        "Pour une question sur une commande ou un paiement, veuillez utiliser la page d’aide. Neza ne traite pas les informations privées.",
    },
    translated: "La source de cette réponse est en {language}.",
    helpRoute: "Aller à la page d’aide (en anglais)",
    helpRouteBody:
      "La page d’aide donne des informations sur la livraison, le paiement et les commandes, ainsi que les coordonnées du service client.",
    written: {
      note: "Neza a rédigé cette réponse à partir des pages de la boutique. Consultez-les pour tous les détails.",
      sources: "Pages de la boutique (en anglais) :",
    },
    refused: {
      health:
        "Je ne peux pas donner de conseils de santé ou de soins de la peau, ni dire si un produit vous convient. Demandez conseil à un pharmacien ou à un médecin.",
      order:
        "Je ne peux pas traiter une commande, un paiement ou une réclamation en particulier. Le service client peut vous aider, et vous pouvez suivre une commande avec son numéro et votre numéro de téléphone.",
      internal:
        "Je ne peux pas communiquer d’informations internes de BeautyBOX. Je reste à votre disposition pour toute autre question sur la boutique.",
      "privacy-request":
        "Je ne peux pas traiter les demandes concernant vos données personnelles ni donner de conseils juridiques. La politique de confidentialité explique vos droits et comment contacter BeautyBOX.",
      "off-topic":
        "Je peux uniquement vous aider pour vos achats chez BeautyBOX : produits, livraison, paiement, retours et la boutique elle-même.",
      "not-found":
        "Je n’ai pas trouvé cette information dans les pages de la boutique. Le service client peut vous aider : la page d’aide indique comment le joindre.",
    },
    trackOrder: "Suivre une commande (page en anglais)",
    contactSupport: "Contacter le service client (page en anglais)",
    errors: {
      disabled:
        "Neza n’est pas disponible pour le moment. La recherche de la boutique et la page d’aide restent disponibles.",
      rateLimited: "Trop de demandes en peu de temps. Veuillez patienter quelques minutes.",
      network:
        "Impossible de joindre BeautyBOX. Vérifiez votre connexion et réessayez.",
      generic: "Une erreur s’est produite. Veuillez réessayer.",
    },
  },
};

export const fill = (template: string, values: Record<string, string | number>) =>
  template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? ""));

export function formatNezaRwf(amount: number, locale: NezaLocale): string {
  return locale === "fr"
    ? `${new Intl.NumberFormat("fr-FR").format(amount)} RWF`
    : `RWF ${new Intl.NumberFormat("en-US").format(amount)}`;
}
