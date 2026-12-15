/**
 * Default delivery promise seeded when Kigali delivery is configured (`F2`).
 * Shoppers still see only what is stored in `SettingsVersion.deliveryPromise` (DR-058);
 * `promiseSentence(null)` continues to return `null` when no promise is configured.
 */
export const DEFAULT_KIGALI_DELIVERY_PROMISE = "Same-day delivery in Kigali";

/**
 * The delivery promise shown to shoppers comes only from Staff → Settings
 * (`deliveryPromise`, DR-058); the marketplace handoff says never to hard-code a time.
 * Returns the promise as one sentence, or null when it is not set, in which case the
 * shop makes no speed promise.
 */
export function promiseSentence(
  promise: string | null | undefined,
): string | null {
  const text = promise?.trim();
  if (!text) return null;
  return /[.!?]$/.test(text) ? text : `${text}.`;
}
