import { flushSync } from "react-dom";

/** True when the user's operating system or browser requests reduced motion. */
export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Progressive view transition wrapper (DR-091).
 * Runs synchronously without animation during SSR, when reduced motion is enabled,
 * or when `document.startViewTransition` is unsupported.
 */
export function runViewTransition(update: () => void): void {
  if (typeof document === "undefined" || prefersReducedMotion()) {
    update();
    return;
  }
  const doc = document as Document & {
    startViewTransition?: (callback: () => void) => unknown;
  };
  if (typeof doc.startViewTransition === "function") {
    try {
      doc.startViewTransition(() => {
        try {
          flushSync(update);
        } catch {
          update();
        }
      });
      return;
    } catch {
      // Fall back to direct update if a view transition cannot be started.
    }
  }
  update();
}
