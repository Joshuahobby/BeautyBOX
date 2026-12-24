import { describe, expect, it } from "vitest";
import { orderStatusPill } from "@/components/shop/marketplace";

// The list on /orders and the order's own page use one set of words. With accounts off, the live shop's
// badge changed in one way only: an order that waits for payment says so (task-5-fix-2, I1).

const STATES = ["AWAITING_PAYMENT", "PAID", "PREPARING", "ON_HOLD", "DISPATCHED", "DELIVERED", "CANCELLED"] as const;
const PAYMENTS = ["UNPAID", "PENDING", "PAID", "PARTIALLY_REFUNDED", "REFUNDED", "EXCEPTION"] as const;

/** `statusBadgeFor` of the order page on main (24 December 2026), with its colour classes as tones. */
function badgeOnMain(state: string, paymentState: string) {
  if (state === "DELIVERED") return { label: "Delivered", tone: "delivered" };
  if (state === "DISPATCHED") return { label: "On the way", tone: "onWay" };
  if (state === "PREPARING") return { label: "Packed", tone: "packed" };
  if (state === "PAID" && paymentState === "PAID") return { label: "Order confirmed", tone: "delivered" };
  return { label: state === "ON_HOLD" ? "On hold" : state === "CANCELLED" ? "Cancelled" : "Pending", tone: "pending" };
}

describe("the status of an order", () => {
  it.each(STATES.flatMap((state) => PAYMENTS.map((paymentState) => ({ state, paymentState }))))("$state, payment $paymentState", ({ state, paymentState }) => {
    const { label, tone } = orderStatusPill({ state, paymentState });
    expect({ label, tone }).toEqual(state === "AWAITING_PAYMENT" ? { label: "Waiting for payment", tone: "pending" } : badgeOnMain(state, paymentState));
  });
});
