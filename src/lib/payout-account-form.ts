import { toCanonicalRwandaPhone } from "@/lib/phone-input";
import type { PayoutMethod } from "@/lib/vendor-onboarding-form";

// What the payout-account screen checks before it asks for a code (DR-222). The server checks it all again
// (vendorPayoutAccountInput); this only saves a seller a round trip and a wasted code.

export type PayoutAccountFields = { method: PayoutMethod; destination: string; holder: string };
export type PayoutAccountProblem = { field: "destination" | "holder"; message: string };

const BANK = /^[A-Za-z0-9]{6,34}$/;

/** The first thing wrong with what was typed, in form order, or null. */
export function payoutAccountProblem(fields: PayoutAccountFields): PayoutAccountProblem | null {
  const destination = fields.destination.trim();
  if (fields.method === "BANK_TRANSFER") {
    if (!destination) return { field: "destination", message: "Enter the bank account number." };
    if (!BANK.test(destination.replace(/[\s-]/g, ""))) return { field: "destination", message: "Use letters and digits only, 6 to 34 characters." };
  } else {
    if (!destination) return { field: "destination", message: "Enter the Mobile Money number." };
    if (!toCanonicalRwandaPhone(destination)) return { field: "destination", message: "Enter a Rwanda mobile number, such as 0788 123 456." };
  }
  const holder = fields.holder.trim();
  if (holder.length < 2) return { field: "holder", message: "Enter the name on the account." };
  if (holder.length > 100) return { field: "holder", message: "Use 100 characters or fewer for the name." };
  return null;
}

/** The account as the API takes it. */
export const asPayout = (fields: PayoutAccountFields) => ({
  method: fields.method, destination: fields.destination.trim(), accountHolderName: fields.holder.trim(),
});
