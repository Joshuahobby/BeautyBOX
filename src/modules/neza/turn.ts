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
}).refine(value => !value.remove?.some(key => value.set?.[key] !== undefined), {
  message: "A criterion cannot be set and removed together.",
});
export type Interpretation = z.infer<typeof interpretationSchema>;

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
export const turnResultSchema = z.strictObject({
  criteria: criteriaSchema,
  code: z.enum(["OK", "CLARIFY", "GUIDED_FALLBACK", "DUPLICATE_TURN", "NOTICE_CHANGED", "TYPED_LIMIT", "SENSITIVE"]),
  match: matchResultSchema.nullable(), answers: z.array(helpAnswerSchema).max(8),
});
export type TurnResult = z.infer<typeof turnResultSchema>;
export const eventInputSchema = z.strictObject({
  event: z.enum(["PRODUCT_OPEN", "CRITERION_EDIT"]), locale: localeSchema,
});
