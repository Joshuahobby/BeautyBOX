// Why BeautyBOX closes a shop (Seller Agreement 11.4, DR-216). The agreement lets BeautyBOX close a shop by giving
// 14 days' notice, and at once for a serious breach, a product that is not allowed, fraud, or when the law or a
// regulator requires it. Staff choose one, and the audit records it. Shared by the server, the request check and the
// staff screen.

export const CLOSE_BASES = ["NOTICE", "SERIOUS_BREACH", "PRODUCT_NOT_ALLOWED", "FRAUD", "LAW_OR_REGULATOR"] as const;
export type CloseBasis = (typeof CLOSE_BASES)[number];

export const CLOSE_BASIS_LABEL: Record<CloseBasis, string> = {
  NOTICE: "14 days' notice was given",
  SERIOUS_BREACH: "A serious breach of the agreement",
  PRODUCT_NOT_ALLOWED: "A product that is not allowed",
  FRAUD: "Fraud",
  LAW_OR_REGULATOR: "The law or a regulator requires it",
};

/** The four reasons that let BeautyBOX close a shop at once, without the notice period. */
export const CLOSE_AT_ONCE_BASES = CLOSE_BASES.filter((basis) => basis !== "NOTICE");

/**
 * The choices in the close dialog: "14 days' notice was given" only once the notice period has run, and none
 * pre-selected, so a reason is never recorded because nobody looked at the list.
 */
export function closeBasisOptions(periodOver: boolean): { value: string; label: string }[] {
  const bases = periodOver ? CLOSE_BASES : CLOSE_AT_ONCE_BASES;
  return [{ value: "", label: "Choose why" }, ...bases.map((basis) => ({ value: basis, label: CLOSE_BASIS_LABEL[basis] }))];
}
