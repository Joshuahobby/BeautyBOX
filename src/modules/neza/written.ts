import { z } from "zod";
import type { KnowledgeItem } from "./knowledge";
import { refusalSchema, type Interpretation, type Refusal, type ShopReply } from "./turn";

/**
 * Server checks on Neza's written answer (DR-113). The model's reply is untrusted: it is
 * shown only if it passes every check below, and anything else becomes the fixed
 * "not found" reply that points to Help.
 *
 * - A refusal is shown with BeautyBOX's own fixed wording; the model's text is dropped.
 * - The answer must cite one to three knowledge items by id.
 * - It may contain no link, e-mail address or number that the shop's published text
 *   does not contain, so a fee, time, price or phone number can never be invented.
 * - It is plain text of bounded length, without a leading yes or no.
 */

const rawSchema = z.object({
  answer: z.string().nullish(),
  sources: z.array(z.string()).nullish(),
  refusal: z.string().nullish(),
});

const MAX_ANSWER = 900;
/** Words the model sometimes uses for a listed refusal. Any other unknown word is "not-found". */
const REFUSAL_ALIASES: Record<string, Refusal> = {
  legal: "privacy-request", privacy: "privacy-request", security: "internal",
  medical: "health", complaint: "order", refund: "order",
};
const NOT_FOUND: ShopReply = { kind: "refused", reason: "not-found" };

/** Digits as written, with thousands separators ("1,500", "1 500", "1.500") joined. */
function numbers(text: string): string[] {
  const joined = text.normalize("NFKC").replace(/(\d)[,.   ](?=\d{3}(?!\d))/g, "$1");
  return joined.match(/\d+/g) ?? [];
}

function emails(text: string): string[] {
  return (text.match(/[^\s@()<>]+@[^\s@()<>]+\.[a-z]{2,}/gi) ?? []).map((e) => e.toLowerCase().replace(/[.,;:]+$/, ""));
}

const LINK = /https?:\/\/|www\.|\]\(|<\/?[a-z]/i;

export function checkWritten(raw: unknown, items: readonly KnowledgeItem[]): ShopReply {
  const parsed = rawSchema.safeParse(raw);
  if (!parsed.success) return NOT_FOUND;
  const { answer, sources, refusal } = parsed.data;

  if (refusal && refusal !== "none") {
    const word = refusal.trim().toLowerCase();
    const reason = refusalSchema.safeParse(word);
    return { kind: "refused", reason: reason.success ? reason.data : REFUSAL_ALIASES[word] ?? "not-found" };
  }

  const cleaned = (answer ?? "")
    .replace(/\*\*|__/g, "")
    .replace(/\s+/g, " ")
    .trim()
    // A leading "Yes"/"No"/"Oui"/"Non" is dropped so the answer states the fact itself: in
    // the paid trial the model sometimes opened "Oui" before saying the opposite.
    .replace(/^(?:yes|no|oui|non)\s*[,.!:;\u2013\u2014-]\s*/i, "");
  const text = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  if (!text || text.length > MAX_ANSWER || LINK.test(text)) return NOT_FOUND;

  const byId = new Map(items.map((item) => [item.id, item]));
  // Ids are cited as the blocks show them; "[faq:delivery-fees]" and "faq:delivery-fees"
  // match, and so does "delivery-fees" when exactly one block has that name after its prefix.
  const find = (raw: string) => {
    const id = raw.trim().replace(/^\[(.*)\]$/, "$1").trim();
    const exact = byId.get(id);
    if (exact) return exact;
    const named = items.filter((item) => item.id.endsWith(`:${id}`));
    return named.length === 1 ? named[0] : undefined;
  };
  const cited = [...new Set((sources ?? []).map(find))].filter((i): i is KnowledgeItem => !!i);
  if (cited.length === 0) return NOT_FOUND;

  const published = items.map((item) => `${item.title}\n${item.text}`).join("\n");
  const knownNumbers = new Set([...numbers(published), ...(published.match(/\d+/g) ?? [])]);
  if (numbers(text).some((n) => !knownNumbers.has(n))) return NOT_FOUND;
  const knownEmails = new Set(emails(published));
  if (emails(text).some((e) => !knownEmails.has(e))) return NOT_FOUND;

  const links: { href: string; label: string }[] = [];
  for (const item of cited) {
    if (links.length < 3 && !links.some((l) => l.href === item.href)) links.push({ href: item.href, label: item.label });
  }
  return { kind: "written", text, sources: links };
}

/**
 * What a typed turn needs besides a search (DR-113). Health and order questions get
 * BeautyBOX's fixed wording without a second call; any other shop question gets a
 * written answer; a pure product search gets none.
 */
export function shopNeed(edits: Interpretation): "health" | "order" | "write" | null {
  if (edits.topics.includes("health")) return "health";
  // A specific order, complaint or dispute is refused even when the message also asks
  // something general: the shopper is pointed to their order page and support.
  if (edits.topics.includes("order")) return "order";
  if (edits.shop === true || edits.topics.length > 0) return "write";
  if (!edits.products && edits.unresolved.length === 0) return "write";
  return null;
}
