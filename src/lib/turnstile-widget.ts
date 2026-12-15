// Sizing and re-drawing of the Turnstile check. The check comes in two sizes: "flexible" needs at
// least 300 px and "compact" is 150 px wide. The size is decided from the width of the frame that
// really holds the check, and decided again whenever that width changes (a phone turned sideways,
// a window resized), because a widget that was drawn wide and then squeezed would be cut off.
// Kept apart from the component so those cases can be tested without a browser.

/** Below this frame width the compact check is used. The full check needs 300 px; the rest is margin. */
export const COMPACT_BELOW_WIDTH = 310;

export type TurnstileSize = "compact" | "flexible";

export const turnstileSizeFor = (frameWidth: number): TurnstileSize => (frameWidth < COMPACT_BELOW_WIDTH ? "compact" : "flexible");

export type MountOptions = {
  turnstile: {
    render: (element: HTMLElement, params: { size: TurnstileSize } & Record<string, unknown>) => string;
    remove: (widgetId: string) => void;
    reset: (widgetId: string) => void;
  };
  element: HTMLElement;
  /** The current width of the frame that holds the check, in pixels. */
  measure: () => number;
  /** Calls back whenever the frame may have changed width; returns a function that stops watching. */
  observe: (callback: () => void) => () => void;
  /** Everything that does not depend on size: site key, action and the result callbacks. */
  params: Record<string, unknown>;
  /** Reports a used, expired or thrown-away token as null. */
  onToken: (token: string | null) => void;
  onStatus: (status: "ready") => void;
};

/**
 * Draws the check at the size that fits the frame now and keeps it fitting. When the size has to
 * change, the old widget is removed, its token is cleared (a token belongs to the widget that
 * produced it) and a new one is drawn. A frame that reports no width (hidden) never causes a redraw
 * once a check is on screen.
 */
export function mountTurnstile(options: MountOptions) {
  let widgetId: string | null = null;
  let size: TurnstileSize | null = null;
  let disposed = false;

  const draw = () => {
    if (disposed) return;
    const width = options.measure();
    if (width <= 0 && widgetId) return;
    const next = turnstileSizeFor(width);
    if (widgetId && next === size) return;
    if (widgetId) {
      options.turnstile.remove(widgetId);
      widgetId = null;
      options.onToken(null);
    }
    size = next;
    widgetId = options.turnstile.render(options.element, { ...options.params, size: next });
    options.onStatus("ready");
  };

  draw();
  const stopWatching = options.observe(draw);

  return {
    /** Throws the current check away and shows a fresh one at the same size. */
    reset() {
      if (widgetId) options.turnstile.reset(widgetId);
    },
    /** Removes the widget and stops watching the frame. */
    dispose() {
      if (disposed) return;
      stopWatching();
      if (widgetId) options.turnstile.remove(widgetId);
      widgetId = null;
      disposed = true;
    },
  };
}

/** Watches an element's width: with a ResizeObserver where there is one, otherwise the window's resize event. */
export function observeWidth(element: Element, callback: () => void): () => void {
  if (typeof ResizeObserver !== "undefined") {
    const observer = new ResizeObserver(() => callback());
    observer.observe(element);
    return () => observer.disconnect();
  }
  window.addEventListener("resize", callback);
  return () => window.removeEventListener("resize", callback);
}
