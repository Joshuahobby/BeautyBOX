import { z } from "zod";

export const localeSchema = z.enum(["en", "fr"]);
export const topicSchema = z.enum(["delivery", "payment", "returns", "support-hours", "dispatch-hours", "opening-hours", "order", "health"]);
export type Locale = z.infer<typeof localeSchema>;
export type Topic = z.infer<typeof topicSchema>;

const label = z.string().trim().min(1).max(80);
const labels = z.array(label).max(8);
const bound = z.strictObject({ rwf: z.int().nonnegative().max(2147483647), inclusive: z.boolean() });
const fields = z.strictObject({
  type: label.optional(),
  brand: label.optional(),
  size: label.optional(),
  shade: label.optional(),
  minPrice: bound.optional(),
  maxPrice: bound.optional(),
  claims: labels.optional(),
  exclusions: labels.optional(),
});
export const criteriaSchema = fields.refine(({ minPrice, maxPrice }) =>
  !minPrice || !maxPrice ||
  minPrice.rwf + Number(!minPrice.inclusive) <= maxPrice.rwf - Number(!maxPrice.inclusive),
{ message: "Price range contains no whole RWF amount." });
export type Criteria = z.infer<typeof criteriaSchema>;

export const interpretationSchema = z.strictObject({
  set: criteriaSchema.optional(),
  remove: z.array(fields.keyof()).max(8).optional(),
  products: z.boolean(),
  topics: z.array(topicSchema).max(8),
  unresolved: labels,
  /**
   * Typed turns only (DR-113): the message asks something about BeautyBOX itself that a
   * written answer from the shop's published pages could cover. Ignored on guided turns.
   */
  shop: z.boolean().optional(),
}).refine(value => !value.remove?.some(key => value.set?.[key] !== undefined), {
  message: "A criterion cannot be set and removed together.",
});
export type Interpretation = z.infer<typeof interpretationSchema>;

/**
 * Reads the interpreter's reply. A topic outside the list (the model sometimes writes
 * "privacy" or "shipping") is dropped rather than failing the whole reply, so the turn
 * still reaches the written answer or the search instead of guided choices. Everything
 * else is validated strictly.
 */
export function parseInterpretation(raw: unknown) {
  if (raw && typeof raw === "object" && !Array.isArray(raw) && Array.isArray((raw as { topics?: unknown }).topics)) {
    const known: readonly string[] = topicSchema.options;
    const topics = (raw as { topics: unknown[] }).topics.filter((t) => typeof t === "string" && known.includes(t));
    return interpretationSchema.safeParse({ ...raw, topics });
  }
  return interpretationSchema.safeParse(raw);
}

export function applyInterpretation(current: Criteria, edits: Interpretation): Criteria {
  const next = { ...current, ...edits.set };
  for (const key of edits.remove ?? []) delete next[key];
  return criteriaSchema.parse(next);
}

const common = { locale: localeSchema, criteria: criteriaSchema };
export const turnInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...common, kind: z.literal("guided"), interpretation: interpretationSchema }),
  z.strictObject({ ...common, kind: z.literal("typed"), question: z.string().trim().min(1).max(500), turnId: z.uuid(), disclosureVersion: label.optional() }),
]);
export type TurnInput = z.infer<typeof turnInputSchema>;

const optionCardSchema = z.strictObject({
  productId: z.string(), variantId: z.string(), title: z.string(), brand: z.string(),
  optionLabel: z.string(), href: z.string().startsWith("/products/"), priceRwf: bound.shape.rwf, isDemo: z.boolean(),
});
export type OptionCard = z.infer<typeof optionCardSchema>;
const matchResultSchema = z.strictObject({
  status: z.enum(["MATCHES", "EMPTY", "MISSING_EVIDENCE", "INCOMPLETE", "READ_FAILED"]),
  cards: z.array(optionCardSchema).max(3),
});
export type MatchResult = z.infer<typeof matchResultSchema>;
const helpAnswerSchema = z.strictObject({
  topic: topicSchema, text: z.string(), href: z.string().regex(/^\/(?!\/)/),
  linkLabel: z.string(), sourceLocale: localeSchema.optional(),
});
export type HelpAnswer = z.infer<typeof helpAnswerSchema>;

/** Why Neza declined to write an answer (DR-113). Each has fixed, reviewed wording. */
export const refusalSchema = z.enum(["health", "order", "internal", "privacy-request", "off-topic", "not-found"]);
export type Refusal = z.infer<typeof refusalSchema>;
const sourceLinkSchema = z.strictObject({
  href: z.string().regex(/^\/(?!\/)/), label: z.string().min(1).max(120),
});
/**
 * Neza's written answer to a shop question, checked by the server against the shop's
 * published pages before it is sent (DR-113), or the reason it declined.
 */
export const shopReplySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("written"), text: z.string().min(1).max(900), sources: z.array(sourceLinkSchema).min(1).max(3) }),
  z.strictObject({ kind: z.literal("refused"), reason: refusalSchema }),
]);
export type ShopReply = z.infer<typeof shopReplySchema>;

export const turnResultSchema = z.strictObject({
  criteria: criteriaSchema,
  code: z.enum(["OK", "CLARIFY", "GUIDED_FALLBACK", "DUPLICATE_TURN", "NOTICE_CHANGED", "TYPED_LIMIT", "SENSITIVE"]),
  match: matchResultSchema.nullable(), answers: z.array(helpAnswerSchema).max(8),
  reply: shopReplySchema.nullable(),
});
export type TurnResult = z.infer<typeof turnResultSchema>;
export const eventInputSchema = z.strictObject({
  event: z.enum(["PRODUCT_OPEN", "CRITERION_EDIT"]), locale: localeSchema,
});
