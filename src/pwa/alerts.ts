export const alertText = {
  PAYMENT: ["Payment received successfully.", "Paiement reçu."],
  CONFIRMED: [
    "Your BeautyBOX order is confirmed.",
    "Votre commande BeautyBOX est confirmée.",
  ],
  DISPATCHED: ["Your order is on its way!", "Votre commande est en route !"],
  DELIVERED: ["Your order has been delivered.", "Votre commande a été livrée."],
  CANCELLED: [
    "Your order has been cancelled.",
    "Votre commande a été annulée.",
  ],
} as const;
export type AlertEvent = keyof typeof alertText;
export function isEvent(value: unknown): value is AlertEvent {
  return typeof value === "string" && Object.hasOwn(alertText, value);
}
