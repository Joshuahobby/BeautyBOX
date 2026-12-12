import { z } from "zod";
import type { KnowledgeItem } from "./knowledge";
import { refusalSchema, type Interpretation, type ShopReply } from "./turn";

/**
 * Server checks on Neza's written answer (DR-113). The model's reply is untrusted: it is
 * shown only if it passes every check below, and anything else becomes the fixed
 * "not found" reply that points to Help.
 *
 * - A refusal is shown with BeautyBOX's own fixed wording; the model's text is dropped.
 * - The answer must cite one to three knowledge items by id.
 * - It may contain no link, e-mail address or number that the shop's published text
 *   does not contain, so a fee, time, price or phone number can never be invented.
 * - It is plain text of bounded length.
 */

const rawSchema = z.object({
  answer: z.string().nullish(),
  sources: z.array(z.string()).nullish(),
  refusal: z.string().nullish(),
});

const MAX_ANSWER = 900;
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
    const reason = refusalSchema.safeParse(refusal);
    return { kind: "refused", reason: reason.success ? reason.data : "not-found" };
  }

  const text = (answer ?? "")
    .replace(/\*\*|__/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text || text.length > MAX_ANSWER || LINK.test(text)) return NOT_FOUND;

  const byId = new Map(items.map((item) => [item.id, item]));
  const cited = [...new Set(sources ?? [])].map((id) => byId.get(id)).filter((i): i is KnowledgeItem => !!i);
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
  const other = edits.topics.some((t) => t !== "order");
  if (edits.shop === true || other) return "write";
  if (edits.topics.includes("order")) return "order";
  if (!edits.products && edits.unresolved.length === 0) return "write";
  return null;
}
