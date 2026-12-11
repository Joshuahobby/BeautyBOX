import type { Criteria, Interpretation, Locale, Topic } from "@/modules/neza/turn";

export type ScreenedTurn = { locale: Locale; question: string; criteria: Criteria };
export type Usage = { inputUnits: number; outputUnits: number };
/**
 * Candidate edits as returned (validated by the resolver, never trusted here) and the
 * provider's reported usage, or null when unknown so the ledger keeps the full reservation.
 */
export type InterpreterReply = { interpretation: unknown; usage: Usage | null };
export type Interpreter = (input: ScreenedTurn, signal: AbortSignal) => Promise<InterpreterReply>;

// Fixed synthetic examples exercise the server boundary without sending shopper text anywhere.
// Complete-phrase matching ensures an unfamiliar qualifier cannot disappear from a request.
const examples = new Map<string, Interpretation>();
function add(phrases: string[], set: Criteria, topics: Topic[] = [], products = true) {
  for (const phrase of phrases) examples.set(phrase, { set, products, topics, unresolved: [] });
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

export const interpretSynthetic: Interpreter = async (input, signal) => {
  signal.throwIfAborted();
  const phrase = input.question.normalize("NFKC").trim().toLowerCase().replace(/[?!.]+$/, "").trim();
  const interpretation = examples.get(phrase) ?? { products: false, topics: [], unresolved: ["clarify"] };
  return {
    interpretation,
    usage: { inputUnits: Buffer.byteLength(JSON.stringify(input)), outputUnits: Buffer.byteLength(JSON.stringify(interpretation)) },
  };
};
