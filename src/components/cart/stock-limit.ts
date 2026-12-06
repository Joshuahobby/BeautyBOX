/** Explain why the quantity control cannot increase this line. */
export function stockLimitMessage(quantity: number, available: number): string | null {
  if (quantity >= 99 && available >= 99) return "Maximum 99 of this item per cart.";
  if (available > 0 && quantity === available) {
    return `Only ${available} ${available === 1 ? "is" : "are"} available right now. ${available === 1 ? "It is" : "All are"} in your cart.`;
  }
  return null;
}
