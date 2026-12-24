"use client";

import { useAccount } from "./AccountProvider";

/** False for a shopper who is signed in, or may be: "No account needed" is not a word for them. */
export function useGuestWords(): boolean {
  const { status } = useAccount();
  return status !== "signed-in" && status !== "unknown";
}

/** How to pay, under every way to checkout. */
export function PaymentNote() {
  return useGuestWords() ? "MTN MoMo or Airtel Money · No account needed" : "MTN MoMo or Airtel Money";
}
