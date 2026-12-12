import type { Criteria, Interpretation, Locale, Topic } from "@/modules/neza/turn";

export type ScreenedTurn = { locale: Locale; question: string; criteria: Criteria };
export type Usage = { inputUnits: number; outputUnits: number };
/**
 * Candidate edits as returned (validated by the resolver, never trusted here) and the
 * provider's reported usage, or null when unknown so the ledger keeps the full reservation.
 */
export type InterpreterReply = { interpretation: unknown; usage: Usage | null };
export type Interpreter = (input: ScreenedTurn, signal: AbortSignal) => Promise<InterpreterReply>;

/** A shop question with the shop's published information (DR-113). */
export type AnswerTurn = { locale: Locale; question: string; shop: string };
/** The model's candidate answer, checked by `checkWritten` before anything is shown. */
export type AnswererReply = { reply: unknown; usage: Usage | null };
export type Answerer = (input: AnswerTurn, signal: AbortSignal) => Promise<AnswererReply>;

// Fixed synthetic examples exercise the server boundary without sending shopper text anywhere.
// Complete-phrase matching ensures an unfamiliar qualifier cannot disappear from a request.
const examples = new Map<string, Interpretation>();
function add(phrases: string[], set: Criteria, topics: Topic[] = [], products = true, shop?: true) {
  for (const phrase of phrases) examples.set(phrase, { set, products, topics, unresolved: [], ...(shop ? { shop } : {}) });
}
add(["hair oil", "huile pour cheveux"], { type: "hair oil" });
add(["lipstick", "rouge à lèvres"], { type: "lipstick" });
add(["cleanser", "nettoyant"], { type: "cleanser" });
add(["hair oil under 10000 rwf", "huile pour cheveux à moins de 10000 rwf"], {
  type: "hair oil", maxPrice: { rwf: 10000, inclusive: false },
});
add(["fragrance-free hair oil", "huile pour cheveux sans parfum"], { type: "hair oil", claims: ["fragrance-free"] });
add(["hair oil and delivery", "huile pour cheveux et livraison"], { type: "hair oil" }, ["delivery"]);
add(["delivery", "livraison"], {}, ["delivery"], false);
add(["returns", "retours"], {}, ["returns"], false);
add(["payment", "paiement"], {}, ["payment"], false);
add(["support hours", "horaires du service client"], {}, ["support-hours"], false);
// Shop questions answered in writing (DR-113).
add(["do you deliver outside kigali", "livrez-vous en dehors de kigali"], {}, [], false, true);
add(["where is your shop", "où se trouve votre boutique"], {}, [], false, true);
add(["what is the capital of france", "quelle est la capitale de la france"], {}, [], false, true);
add(["is this cream safe for my eczema", "cette crème convient-elle à mon eczéma"], {}, ["health"], false);
add(["where is my order", "où est ma commande"], {}, ["order"], false);

export const interpretSynthetic: Interpreter = async (input, signal) => {
  signal.throwIfAborted();
  const phrase = input.question.normalize("NFKC").trim().toLowerCase().replace(/[?!.]+$/, "").trim();
  const interpretation = examples.get(phrase) ?? { products: false, topics: [], unresolved: ["clarify"] };
  return {
    interpretation,
    usage: { inputUnits: Buffer.byteLength(JSON.stringify(input)), outputUnits: Buffer.byteLength(JSON.stringify(interpretation)) },
  };
};

// Fixed synthetic answers: each cites the knowledge block it copies from. Anything else
// is "not found", and the off-topic example is declined.
const answers = new Map<string, unknown>([
  ["do you deliver outside kigali", { answer: "Not yet. Delivery covers the City of Kigali only.", sources: ["faq:outside-kigali"], refusal: null }],
  ["livrez-vous en dehors de kigali", { answer: "Pas encore. La livraison couvre uniquement la ville de Kigali.", sources: ["faq:outside-kigali"], refusal: null }],
  ["delivery", { answer: "Delivery is available within our Kigali service area. Your exact fee and total are shown at checkout before you pay.", sources: ["faq:delivery-fees", "help:delivery-help"], refusal: null }],
  ["livraison", { answer: "La livraison est disponible dans notre zone de service à Kigali. Les frais exacts et le total s’affichent au moment du paiement, avant de payer.", sources: ["faq:delivery-fees", "help:delivery-help"], refusal: null }],
  ["returns", { answer: "Unused, unopened products in their original sealed packaging can be returned within 7 days of delivery, except unsealed hygiene items.", sources: ["faq:returns-cancellations"], refusal: null }],
  ["retours", { answer: "Les produits inutilisés, non ouverts et dans leur emballage scellé d’origine peuvent être retournés dans les 7 jours suivant la livraison, sauf les articles d’hygiène descellés.", sources: ["faq:returns-cancellations"], refusal: null }],
  ["payment", { answer: "You approve the mobile-money payment prompt on your phone. BeautyBOX never asks for your wallet PIN.", sources: ["faq:payment-security"], refusal: null }],
  ["paiement", { answer: "Vous approuvez la demande de paiement mobile sur votre téléphone. BeautyBOX ne demande jamais votre code PIN.", sources: ["faq:payment-security"], refusal: null }],
  ["where is your shop", { answer: "Our shop is at Silverback Mall, Kicukiro, Kigali, Rwanda.", sources: ["about"], refusal: null }],
  ["où se trouve votre boutique", { answer: "Notre boutique se trouve au Silverback Mall, à Kicukiro, Kigali, Rwanda.", sources: ["about"], refusal: null }],
  ["what is the capital of france", { answer: null, sources: [], refusal: "off-topic" }],
  ["quelle est la capitale de la france", { answer: null, sources: [], refusal: "off-topic" }],
]);

export const answerSynthetic: Answerer = async (input, signal) => {
  signal.throwIfAborted();
  const phrase = input.question.normalize("NFKC").trim().toLowerCase().replace(/[?!.]+$/, "").trim();
  const reply = answers.get(phrase) ?? { answer: null, sources: [], refusal: "not-found" };
  return {
    reply,
    usage: { inputUnits: Buffer.byteLength(JSON.stringify(input)), outputUnits: Buffer.byteLength(JSON.stringify(reply)) },
  };
};
