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
 *
 * When `afterCommit` is supplied, it runs after the DOM update has committed
 * (immediately after `flushSync` inside `startViewTransition`, or on the next
 * animation frame otherwise) so focus targets the newly rendered element.
 */
export function runViewTransition(
  update: () => void,
  afterCommit?: () => void,
): void {
  if (typeof document === "undefined") {
    update();
    return;
  }
  if (prefersReducedMotion()) {
    update();
    if (afterCommit) {
      window.requestAnimationFrame(afterCommit);
    }
    return;
  }
  const doc = document as Document & {
    startViewTransition?: (callback: () => void) => unknown;
  };
  if (typeof doc.startViewTransition === "function") {
    try {
      doc.startViewTransition(() => {
        let synced = false;
        try {
          flushSync(update);
          synced = true;
        } catch {
          update();
        }
        if (afterCommit) {
          if (synced) {
            afterCommit();
          } else {
            window.requestAnimationFrame(afterCommit);
          }
        }
      });
      return;
    } catch {
      // Fall back to direct update if a view transition cannot be started.
    }
  }
  update();
  if (afterCommit) {
    window.requestAnimationFrame(afterCommit);
  }
}
