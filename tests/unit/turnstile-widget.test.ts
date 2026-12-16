import { afterEach, describe, expect, it, vi } from "vitest";
import { COMPACT_BELOW_WIDTH, mountTurnstile, observeWidth, turnstileSizeFor } from "@/lib/turnstile-widget";

// The widget is drawn by Cloudflare's script and sized by the page, neither of which exists in the
// unit project, so both are replaced with small recorders.

function harness(startWidth: number) {
  let width = startWidth;
  let resize: (() => void) | null = null;
  const calls: string[] = [];
  const rendered: { id: string; size: string }[] = [];
  const tokens: (string | null)[] = [];
  const statuses: string[] = [];
  let counter = 0;
  const mounted = mountTurnstile({
    turnstile: {
      render: (_element, params) => {
        counter += 1;
        const id = `w${counter}`;
        rendered.push({ id, size: params.size });
        calls.push(`render:${id}:${params.size}`);
        return id;
      },
      remove: (id) => {
        calls.push(`remove:${id}`);
      },
      reset: (id) => {
        calls.push(`reset:${id}`);
      },
    },
    element: {} as HTMLElement,
    measure: () => width,
    observe: (callback) => {
      resize = callback;
      return () => {
        resize = null;
        calls.push("disconnect");
      };
    },
    params: { sitekey: "site", action: "vendor_onboarding" },
    onToken: (token) => tokens.push(token),
    onStatus: (status) => statuses.push(status),
  });
  return {
    mounted,
    calls,
    rendered,
    tokens,
    statuses,
    resizeTo(next: number) {
      width = next;
      resize?.();
    },
  };
}

describe("which check fits the frame", () => {
  it("keeps the full-width check for frames that clear its 300 pixel minimum", () => {
    expect(COMPACT_BELOW_WIDTH).toBe(310);
    expect(turnstileSizeFor(310)).toBe("flexible");
    expect(turnstileSizeFor(420)).toBe("flexible");
    expect(turnstileSizeFor(309)).toBe("compact");
    expect(turnstileSizeFor(204)).toBe("compact");
  });
});

describe("the check follows the real width of its frame", () => {
  it("starts compact when the frame is already narrow", () => {
    const view = harness(204);
    expect(view.rendered).toEqual([{ id: "w1", size: "compact" }]);
    expect(view.statuses).toEqual(["ready"]);
    expect(view.tokens).toEqual([]);
  });

  it("starts flexible when the frame is wide", () => {
    expect(harness(358).rendered).toEqual([{ id: "w1", size: "flexible" }]);
  });

  it("wide to narrow: removes the old widget, clears its token and draws the compact one", () => {
    const view = harness(358);
    view.resizeTo(204);
    expect(view.calls).toEqual(["render:w1:flexible", "remove:w1", "render:w2:compact"]);
    expect(view.tokens).toEqual([null]);
    expect(view.statuses).toEqual(["ready", "ready"]);
  });

  it("narrow to wide switches back the same way", () => {
    const view = harness(204);
    view.resizeTo(400);
    expect(view.calls).toEqual(["render:w1:compact", "remove:w1", "render:w2:flexible"]);
    expect(view.tokens).toEqual([null]);
  });

  it("does not redraw, or throw away a finished check, while the size stays on the same side", () => {
    const view = harness(358);
    view.resizeTo(340);
    view.resizeTo(500);
    expect(view.calls).toEqual(["render:w1:flexible"]);
    expect(view.tokens).toEqual([]);
  });

  it("ignores a frame with no width, such as a hidden tab, instead of dropping a finished check", () => {
    const view = harness(358);
    view.resizeTo(0);
    expect(view.calls).toEqual(["render:w1:flexible"]);
    expect(view.tokens).toEqual([]);
  });

  it("draws compact first when the frame has no width yet", () => {
    expect(harness(0).rendered).toEqual([{ id: "w1", size: "compact" }]);
  });

  it("removes the widget and stops watching when the screen goes away, and then ignores later resizes", () => {
    const view = harness(358);
    view.mounted.dispose();
    expect(view.calls).toEqual(["render:w1:flexible", "disconnect", "remove:w1"]);
    view.resizeTo(204);
    expect(view.calls).toHaveLength(3);
  });

  it("can be told to throw the current check away and show a fresh one", () => {
    const view = harness(358);
    view.mounted.reset();
    expect(view.calls).toEqual(["render:w1:flexible", "reset:w1"]);
  });
});

describe("watching the frame width", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("uses a ResizeObserver on the frame when the browser has one", () => {
    const watched: unknown[] = [];
    let disconnected = false;
    const hook: { notify: (() => void) | null } = { notify: null };
    class FakeObserver {
      constructor(callback: () => void) {
        hook.notify = callback;
      }
      observe(target: unknown) {
        watched.push(target);
      }
      disconnect() {
        disconnected = true;
      }
    }
    vi.stubGlobal("ResizeObserver", FakeObserver);
    const frame = { id: "frame" };
    const seen: string[] = [];
    const stop = observeWidth(frame as unknown as Element, () => seen.push("changed"));
    expect(watched).toEqual([frame]);
    hook.notify?.();
    expect(seen).toEqual(["changed"]);
    stop();
    expect(disconnected).toBe(true);
  });

  it("falls back to the window's resize event without one", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    const listeners = new Map<string, () => void>();
    vi.stubGlobal("window", {
      addEventListener: (name: string, callback: () => void) => listeners.set(name, callback),
      removeEventListener: (name: string) => listeners.delete(name),
    });
    const seen: string[] = [];
    const stop = observeWidth({} as Element, () => seen.push("changed"));
    listeners.get("resize")?.();
    expect(seen).toEqual(["changed"]);
    stop();
    expect(listeners.size).toBe(0);
  });
});
