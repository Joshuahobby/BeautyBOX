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
  identity: string;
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
  criteriaEmpty: string;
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
  askHeading: string;
  disclosureTitle: string;
  disclosureBody: string;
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
    identity:
      "Neza is BeautyBOX's automated shopping assistant. Neza finds items on the Kigali shelf and explains how the shop works.",
    close: "Close Neza",
    language: "Language",
    languageNames: { en: "English", fr: "Français" },
    startOver: "Start over",
    guidedHeading: "Choose a topic",
    guided: {
      findProduct: "Find a product",
      delivery: "Check delivery",
      payment: "Ways to pay",
      returns: "Returns",
      order: "Help with an order",
      supportHours: "Support hours",
      dispatchHours: "Dispatch times",
    },
    criteriaHeading: "What you are looking for",
    criteriaEmpty: "No requirements yet. Add one below or ask a question.",
    fields: {
      type: "Product type",
      brand: "Brand",
      shade: "Shade",
      size: "Size",
      maxPrice: "Budget (RWF)",
      ceiling: "Budget rule",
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
    askHeading: "Ask in your own words",
    disclosureTitle: "Before you type",
    disclosureBody:
      "Neza is running as a local simulated assistant for testing. Your question, the language you chose and the requirements shown above are processed on the BeautyBOX server only. Nothing is sent to an outside service.",
    disclosureNoPrivate:
      "Do not type phone numbers, order references, payment details or PINs. For an order, use Help.",
    privacyLink: "Privacy notice",
    questionLabel: "Your question",
    questionHint: "For example: a hair oil under RWF 10,000.",
    send: "Send question",
    sending: "Sending your question",
    thinking: "Neza is checking the shelf.",
    resultsHeading: "Matches",
    count: {
      zero: "No matching options.",
      one: "1 matching option.",
      other: "{count} matching options.",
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
        "Some items fit your budget, but their labels do not confirm every requirement. Would you like to see them anyway?",
      INCOMPLETE:
        "We could not finish checking the shelf, so this list may be incomplete. Please try again.",
      READ_FAILED:
        "We could not read the shelf just now. Please try again or browse the shop.",
    },
    showAnyway: "Show them anyway",
    codes: {
      CLARIFY:
        "Could you tell us a little more? Choose a requirement above or rephrase your question.",
      GUIDED_FALLBACK:
        "Neza could not read that question. The choices above still work.",
      DUPLICATE_TURN:
        "That question was already sent. Use the choices above to continue.",
      NOTICE_CHANGED:
        "The notice about how your question is processed has changed. Please read it again before you send.",
      TYPED_LIMIT:
        "You have asked many questions in a short time. The choices above still work.",
      SENSITIVE:
        "For questions about an order or a payment, please use Help. Neza does not handle private details.",
    },
    translated: "Shown in {language}: the reviewed translation is not available yet.",
    helpRoute: "Go to Help",
    helpRouteBody: "Help has delivery, payment and order guidance and the support contact.",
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
    identity:
      "Neza est l’assistante d’achat automatisée de BeautyBOX. Neza trouve des articles en rayon à Kigali et vous explique le fonctionnement de la boutique.",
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
    criteriaEmpty:
      "Aucun critère pour l’instant. Ajoutez-en un ci-dessous ou posez une question.",
    fields: {
      type: "Type de produit",
      brand: "Marque",
      shade: "Teinte",
      size: "Format",
      maxPrice: "Budget (RWF)",
      ceiling: "Règle de budget",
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
    askHeading: "Posez votre question",
    disclosureTitle: "Avant de saisir votre question",
    disclosureBody:
      "Neza fonctionne comme une assistante simulée locale, à des fins de test. Votre question, la langue choisie et les critères affichés ci-dessus sont traités uniquement sur le serveur de BeautyBOX. Rien n’est envoyé à un service extérieur.",
    disclosureNoPrivate:
      "N’indiquez pas de numéro de téléphone, de référence de commande, de données de paiement ni de code PIN. Pour une commande, utilisez l’Aide.",
    privacyLink: "Politique de confidentialité",
    questionLabel: "Votre question",
    questionHint: "Par exemple : une huile pour cheveux à moins de 10 000 RWF.",
    send: "Envoyer la question",
    sending: "Envoi de votre question",
    thinking: "Neza vérifie le rayon.",
    resultsHeading: "Résultats",
    count: {
      zero: "Aucune option ne correspond.",
      one: "1 option correspond.",
      other: "{count} options correspondent.",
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
        "Certains articles respectent votre budget, mais leur fiche ne confirme pas tous les critères. Voulez-vous les voir quand même ?",
      INCOMPLETE:
        "Nous n’avons pas pu vérifier tout le rayon : cette liste peut être incomplète. Veuillez réessayer.",
      READ_FAILED:
        "Nous n’avons pas pu consulter le rayon pour le moment. Veuillez réessayer ou parcourir la boutique.",
    },
    showAnyway: "Les voir quand même",
    codes: {
      CLARIFY:
        "Pouvez-vous préciser votre demande ? Choisissez un critère ci-dessus ou reformulez votre question.",
      GUIDED_FALLBACK:
        "Neza n’a pas pu lire cette question. Les choix ci-dessus restent disponibles.",
      DUPLICATE_TURN:
        "Cette question a déjà été envoyée. Utilisez les choix ci-dessus pour continuer.",
      NOTICE_CHANGED:
        "L’information sur le traitement de votre question a changé. Veuillez la relire avant d’envoyer.",
      TYPED_LIMIT:
        "Vous avez posé beaucoup de questions en peu de temps. Les choix ci-dessus restent disponibles.",
      SENSITIVE:
        "Pour une question sur une commande ou un paiement, veuillez utiliser l’Aide. Neza ne traite pas les informations privées.",
    },
    translated: "Affiché en {language} : la traduction relue n’est pas encore disponible.",
    helpRoute: "Aller à l’Aide",
    helpRouteBody:
      "L’Aide présente la livraison, le paiement, les commandes et le contact du service client.",
    errors: {
      disabled:
        "Neza n’est pas disponible pour le moment. La recherche et l’Aide fonctionnent toujours.",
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
