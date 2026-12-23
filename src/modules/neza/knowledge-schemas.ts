import { z } from "@/lib/validation";
import { hasSensitiveIdentifier, SENSITIVE_REASON_MESSAGE } from "@/modules/shared/sensitive-text";
import { localeSchema } from "./chat";

// Neza knowledge entries (Phase 2 M3c, CC-56): the shapes staff send and the rules their text must
// pass. No "server-only" import here, so the staff screen can use the same lists, limits and text
// check as the routes; src/modules/neza/knowledge-admin.ts re-exports everything and does the work.
//
// A published entry becomes part of what Neza may say, and of the text its replies are checked
// against. So an entry is plain words only: no markup (which could pass for the delimiters put
// around untrusted shop text), no web address (links are only ever the entry's own button, to a
// page on this site) and no personal details.

export const NEZA_KNOWLEDGE_TOPICS = ["DELIVERY", "PAYMENT", "RETURNS", "MARKETPLACE", "SHOPS", "SELLERS", "POLICY", "FAQ"] as const;
export type NezaKnowledgeTopic = (typeof NEZA_KNOWLEDGE_TOPICS)[number];

export const NEZA_KNOWLEDGE_STATUSES = ["DRAFT", "PUBLISHED", "ARCHIVED"] as const;
export type NezaKnowledgeStatus = (typeof NEZA_KNOWLEDGE_STATUSES)[number];

/** Limits shared with the database CHECK constraints (migration 20261224000000_phase2_m3c_neza_2). */
export const NEZA_KNOWLEDGE_LIMITS = {
  slug: { min: 2, max: 80 },
  title: { min: 3, max: 140 },
  body: { min: 10, max: 2000 },
  ctaHref: { max: 200 },
  ctaLabel: { min: 1, max: 80 },
  reason: { min: 1, max: 500 },
} as const;

export const KNOWLEDGE_TEXT_MESSAGES = {
  markup: "Write plain words only: no < or > signs, tags or other markup.",
  link: "Do not put a web address in the text. Use the button link for a page on this site.",
  personal: "Do not include phone numbers, e-mail addresses, order numbers, passwords, ID or account numbers.",
  control: "Remove the hidden or control characters.",
  ctaPair: "Give the button both a link and a label, or neither.",
} as const;

/**
 * Invisible format characters (zero-width spaces and joiners, direction marks, soft hyphens) and
 * the Unicode line and paragraph separators, which break a line without being a "\n".
 */
const HIDDEN = /[\p{Cf}\p{Zl}\p{Zp}]/u;
const CONTROL = /\p{Cc}/u;
const CONTROL_EXCEPT_NEWLINE = /[^\P{Cc}\n]/u;
/** Any angle bracket, so "<catalog_item>", "</b>", "< script" and full-width forms are all refused. */
const MARKUP = /[<>]/;
/**
 * Endings refused on their own ("beautybox.fr"). Two-letter endings that are also words ("me",
 * "co", "ly", "be") are refused only with a path after them, so a missing space after a full stop
 * ("...in Kigali.Me and my...") is not read as an address.
 */
const BARE_ENDINGS = "com|rw|org|net|io|africa|shop|app|fr|uk|ke|ug|tz|info|biz|store|online|site|xyz";
const LINK_SHORTENERS = "wa\\.me|t\\.me|bit\\.ly|youtu\\.be|goo\\.gl";
const WEB_ADDRESS = new RegExp(
  [
    "https?:\\/\\/",
    // Any other scheme ("ftp://", "whatsapp://"), then a scheme-relative address ("//evil.test/deal").
    "\\b[a-z][a-z0-9+.-]{1,20}:\\/\\/",
    "\\/\\/[a-z0-9]",
    "www\\.",
    // A Markdown link.
    "\\]\\(",
    `\\b(?:${LINK_SHORTENERS})\\b`,
    `\\b[a-z0-9-]+\\.(?:${BARE_ENDINGS})\\b`,
    // Any other ending with a path: "foo.co/bar", "foo.me/bar", "foo.ly/bar".
    "\\b[a-z0-9-]+\\.[a-z]{2,24}\\/",
  ].join("|"),
  "i",
);
const EMAIL = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i;
/**
 * A BeautyBOX order reference: "BB-7K3M-9QXP" with both hyphens, or the same eight characters
 * with other or no separators ("BB 7K3M 9QXP", "bb7k3m9qxp") when at least one of them is a
 * digit. The digit is what tells a reference from shop wording such as "BB skin care" or
 * "BB glow kits". Narrower than the chat's own screen (src/modules/neza/chat.ts), which reads a
 * shopper's message, not text staff write.
 */
const ORDER_REFERENCE = /\bBB(?:-[A-Z0-9]{4}-[A-Z0-9]{4}|[- ]?(?=[A-Z0-9 -]{0,8}\d)[A-Z0-9]{4}[- ]?[A-Z0-9]{4})\b/i;
/**
 * A secret that is written out: "PIN 1234", "password: secret123", "password=hunter". Naming a
 * PIN or a password in advice is fine, also before a colon ("Votre mot de passe : gardez-le
 * secret."): after ":" only a word with a digit in it is read as the secret itself.
 */
const CREDENTIAL =
  /\b(?:pin|otp|password|passcode|mot de passe|code secret|code pin)\b[\s:=]*(?:(?:is|est)\b)?[\s:=]*\d{4,}|\b(?:password|passcode|mot de passe)\s*[:=]\s*(?=\S*\d)\S{4,}|\b(?:password|passcode|mot de passe)\s*=\s*\S{3,}/i;

/**
 * Why a title, body or button label cannot be saved, or null when it can. Compatibility forms
 * (full-width "＜", for example) are folded and invisible format characters removed before the
 * text is read, so neither hides a tag or an address.
 */
export function knowledgeTextProblem(text: string, options: { multiline?: boolean } = {}): string | null {
  const folded = text.normalize("NFKC");
  if ((options.multiline ? CONTROL_EXCEPT_NEWLINE : CONTROL).test(folded) || HIDDEN.test(folded)) {
    return KNOWLEDGE_TEXT_MESSAGES.control;
  }
  if (MARKUP.test(folded)) return KNOWLEDGE_TEXT_MESSAGES.markup;
  // An e-mail address is named as a personal detail before its domain is read as a web address.
  if (EMAIL.test(folded)) return KNOWLEDGE_TEXT_MESSAGES.personal;
  if (WEB_ADDRESS.test(folded)) return KNOWLEDGE_TEXT_MESSAGES.link;
  if (ORDER_REFERENCE.test(folded) || CREDENTIAL.test(folded) || hasSensitiveIdentifier(text)) {
    return KNOWLEDGE_TEXT_MESSAGES.personal;
  }
  return null;
}

const { slug: SLUG, title: TITLE, body: BODY, ctaHref: HREF, ctaLabel: LABEL, reason: REASON } = NEZA_KNOWLEDGE_LIMITS;

const slugSchema = z.string().min(SLUG.min).max(SLUG.max).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const titleSchema = z.string().trim().min(TITLE.min).max(TITLE.max);
/** Line endings are stored as "\n" whatever the browser, or a caller that skips the schema, sent. */
export const normalizeKnowledgeBody = (value: string) => value.replace(/\r\n?/g, "\n").trim();
const bodySchema = z
  .string()
  .max(BODY.max * 2)
  .transform(normalizeKnowledgeBody)
  .pipe(z.string().min(BODY.min).max(BODY.max));
/**
 * A page on this site: one leading slash, then only characters an address needs. Never "//host",
 * and no backslash, which a browser reads as a slash.
 */
export const knowledgeHrefSchema = z.string().max(HREF.max).regex(/^\/(?!\/)[A-Za-z0-9\-._~/?#&=%+:@,;!*()]*$/);
const labelSchema = z.string().trim().min(LABEL.min).max(LABEL.max);
const versionSchema = z.number().int().min(1).max(2_147_483_647);
const reasonSchema = z
  .string()
  .trim()
  .min(REASON.min)
  .max(REASON.max)
  .refine((value) => !hasSensitiveIdentifier(value), { message: SENSITIVE_REASON_MESSAGE });
/** A whole number in a query string: digits only, so "1e2", "0x10" and "" are refused. */
const queryInt = (min: number, max: number) =>
  z.string().regex(/^\d{1,4}$/).transform(Number).pipe(z.number().int().min(min).max(max));

export const NEZA_KNOWLEDGE_PAGE = { default: 50, max: 100 } as const;

/** GET /staff/neza-knowledge. An unknown filter is refused. */
export const knowledgeListQuery = z.strictObject({
  locale: localeSchema.optional(),
  status: z.enum(NEZA_KNOWLEDGE_STATUSES).optional(),
  topic: z.enum(NEZA_KNOWLEDGE_TOPICS).optional(),
  cursor: z.uuid().optional(),
  limit: queryInt(1, NEZA_KNOWLEDGE_PAGE.max).optional(),
});
export type KnowledgeListQuery = z.infer<typeof knowledgeListQuery>;

/** POST /staff/neza-knowledge. The entry starts as a draft; slug and locale never change afterwards. */
export const knowledgeCreateInput = z.strictObject({
  slug: slugSchema,
  locale: localeSchema,
  topic: z.enum(NEZA_KNOWLEDGE_TOPICS),
  title: titleSchema,
  body: bodySchema,
  /** The button under the answer. Both or neither; left out, the entry has no button. */
  ctaHref: knowledgeHrefSchema.nullable().optional(),
  ctaLabel: labelSchema.nullable().optional(),
});
export type KnowledgeCreateInput = z.infer<typeof knowledgeCreateInput>;

/** PATCH /staff/neza-knowledge/{entryId}. A field left out keeps its value; null removes the button. */
export const knowledgeUpdateInput = z.strictObject({
  expectedVersion: versionSchema,
  reason: reasonSchema,
  topic: z.enum(NEZA_KNOWLEDGE_TOPICS).optional(),
  title: titleSchema.optional(),
  body: bodySchema.optional(),
  ctaHref: knowledgeHrefSchema.nullable().optional(),
  ctaLabel: labelSchema.nullable().optional(),
});
export type KnowledgeUpdateInput = z.infer<typeof knowledgeUpdateInput>;

/** POST /staff/neza-knowledge/{entryId}/publish and /archive. */
export const knowledgeTransitionInput = z.strictObject({
  expectedVersion: versionSchema,
  reason: reasonSchema,
});
export type KnowledgeTransitionInput = z.infer<typeof knowledgeTransitionInput>;

/**
 * A query string read strictly: a parameter the schema does not know, or one sent twice, is
 * refused (null), so a mistyped filter never returns the unfiltered list.
 */
export function parseStrictQuery<T extends z.ZodType>(schema: T, params: URLSearchParams): z.infer<T> | null {
  const keys = [...params.keys()];
  if (new Set(keys).size !== keys.length) return null;
  const parsed = schema.safeParse(Object.fromEntries(params));
  return parsed.success ? parsed.data : null;
}
