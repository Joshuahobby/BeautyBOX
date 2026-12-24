import { isDefiniteRejection, newIdempotencyKey } from "@/lib/api-client";

/**
 * One Idempotency-Key for one intent. Pressing the button again after an answer that never arrived sends
 * the same request under the same key, so the server repeats its first answer instead of doing it twice.
 */
export function createIntentKey() {
  let held: { body: string; key: string } | null = null;
  return {
    keyFor(body: unknown): string {
      const text = JSON.stringify(body);
      if (held?.body !== text) held = { body: text, key: newIdempotencyKey() };
      return held.key;
    },
    /** Without an error the intent is done. After a definite refusal the next press is a new one. */
    answered(error?: unknown) {
      if (error === undefined || isDefiniteRejection(error)) held = null;
    },
  };
}
