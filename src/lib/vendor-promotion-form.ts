import { PROMOTION_COPY } from "@/components/vendor/labels";

/**
 * What the seller is told before the offer or bundle is sent: the first thing left wrong, in the
 * order of the form (a bundle's name, the products, the discount, the start, then the end of an offer).
 * Null when it can be sent. The form turns off the browser's own required-field bubbles (noValidate), so
 * these are the only messages a seller sees for a field left empty.
 */
export function promotionProblem(form: {
  bundle: boolean; name: string; selected: number; discount: string; start: string; end: string;
}): string | null {
  if (form.bundle && !form.name.trim()) return PROMOTION_COPY.nameBundle;
  if (form.bundle ? form.selected < 2 || form.selected > 6 : form.selected !== 1) {
    return form.bundle ? PROMOTION_COPY.chooseMany : PROMOTION_COPY.chooseOne;
  }
  const percent = Number(form.discount);
  if (!form.discount.trim() || !Number.isInteger(percent) || percent < 1 || percent > 90) return PROMOTION_COPY.discountRange;
  if (!form.start) return PROMOTION_COPY.chooseStart;
  // A bundle may run until it is ended; an offer always has an end.
  if (!form.bundle && !form.end) return PROMOTION_COPY.chooseEnd;
  return null;
}
