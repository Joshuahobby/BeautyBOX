import type { Recipient } from "@/lib/types";
import { cleanText } from "@/modules/customers/text";

type Typed = { name: string; phone: string | null; email: string; landmark: string; instructions: string };

/**
 * Whether the server already has what is typed, so that Back and Continue does not save and quote it again. It is
 * compared as the server keeps it (validateRecipient, checkout.ts), not as it was typed. `phone` is the canonical number.
 */
export const isSavedRecipient = (saved: Recipient | null, typed: Typed): boolean =>
  saved !== null &&
  saved.name === cleanText(typed.name) &&
  saved.phone === typed.phone &&
  (saved.email ?? "") === typed.email.trim().toLowerCase() &&
  (saved.landmark ?? "") === cleanText(typed.landmark) &&
  (saved.instructions ?? "") === cleanText(typed.instructions, { lines: true });
