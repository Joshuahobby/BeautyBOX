import { describe, expect, it, vi } from "vitest";
import {
  BAG_ARRIVED_EVENT,
  BAG_DROP_EASE_OUT,
  BAG_DROP_EVENT,
  MAX_BAG_DROP_CARDS,
  computeBagExitKeyframes,
  computeProductDropKeyframes,
  emitBagArrived,
  emitBagDrop,
  isRectVisibleInViewport,
  normalizeBagDropPayload,
  rectFromElement,
  subscribeBagArrived,
  subscribeBagDrop,
  type BagDropRect,
} from "@/lib/bag-drop";

describe("bag-drop helpers", () => {
  it("exports expected constants", () => {
    expect(BAG_DROP_EVENT).toBe("bb:bag-drop");
    expect(BAG_ARRIVED_EVENT).toBe("bb:bag-arrived");
    expect(MAX_BAG_DROP_CARDS).toBe(4);
    expect(BAG_DROP_EASE_OUT).toBe("cubic-bezier(0.23, 1, 0.32, 1)");
  });

  it("caps visual items at 4 while preserving true addedCount and rejects empty/non-positive payloads", () => {
    expect(normalizeBagDropPayload({ items: [], addedCount: 2 })).toBeNull();
    expect(
      normalizeBagDropPayload({
        items: [{ title: "Lip Hue", imageUrl: "/a.webp" }],
        addedCount: 0,
      }),
    ).toBeNull();
    expect(
      normalizeBagDropPayload({
        items: [{ title: "Lip Hue", imageUrl: "/a.webp" }],
        addedCount: -1,
      }),
    ).toBeNull();

    const sixItems = Array.from({ length: 6 }, (_, i) => ({
      title: `Item ${i + 1}`,
      imageUrl: `/img-${i + 1}.webp`,
    }));
    const normalized = normalizeBagDropPayload({
      items: sixItems,
      addedCount: 6,
    });
    expect(normalized).not.toBeNull();
    expect(normalized!.items).toHaveLength(4);
    expect(normalized!.addedCount).toBe(6);
    expect(normalized!.items[3]!.title).toBe("Item 4");
  });

  it("snapshots valid DOM rects and rejects null or detached 0x0 rects", () => {
    expect(rectFromElement(null)).toBeNull();
    expect(rectFromElement(undefined)).toBeNull();

    const zeroEl = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
    } as unknown as Element;
    expect(rectFromElement(zeroEl)).toBeNull();

    const validEl = {
      getBoundingClientRect: () => ({
        left: 120.5,
        top: 240,
        width: 180,
        height: 220,
      }),
    } as unknown as Element;
    expect(rectFromElement(validEl)).toEqual({
      left: 120.5,
      top: 240,
      width: 180,
      height: 220,
    });
  });

  it("detects when an origin rect is scrolled outside the viewport", () => {
    expect(isRectVisibleInViewport(null, 1280, 800)).toBe(false);
    expect(
      isRectVisibleInViewport(
        { left: 20, top: -150, width: 100, height: 100 },
        1280,
        800,
      ),
    ).toBe(false);
    expect(
      isRectVisibleInViewport(
        { left: 20, top: 820, width: 100, height: 100 },
        1280,
        800,
      ),
    ).toBe(false);
    expect(
      isRectVisibleInViewport(
        { left: 1300, top: 100, width: 100, height: 100 },
        1280,
        800,
      ),
    ).toBe(false);
    expect(
      isRectVisibleInViewport(
        { left: 40, top: 120, width: 120, height: 120 },
        1280,
        800,
      ),
    ).toBe(true);
  });

  it("builds compositor-only product drop keyframes from a visible origin or upper-center fallback", () => {
    const bagRect: BagDropRect = {
      left: 552,
      top: 590,
      width: 176,
      height: 176,
    };
    const visibleOrigin: BagDropRect = {
      left: 100,
      top: 200,
      width: 200,
      height: 200,
    };

    const frames = computeProductDropKeyframes({
      originRect: visibleOrigin,
      bagRect,
      mouthXRatio: 0.545,
      mouthYRatio: 0.352,
      dropDepthPx: 74,
      viewportWidth: 1280,
      viewportHeight: 800,
      index: 0,
    });

    expect(frames).toHaveLength(5);
    for (const frame of frames) {
      expect(Object.keys(frame).every((k) => k === "transform" || k === "opacity" || k === "offset")).toBe(true);
    }
    // Starts offset left & above the bag mouth toward visibleOrigin center (200, 300) vs mouth (~648, ~652)
    expect(String(frames[0]!.transform)).toMatch(/translate\(-4\d\d/);
    expect(frames[4]!.opacity).toBe(0);

    // Off-screen origin falls back cleanly to ~110px above mouth (not viewport top-left 0,0)
    const fallbackFrames = computeProductDropKeyframes({
      originRect: { left: 10, top: -300, width: 100, height: 100 },
      bagRect,
      mouthXRatio: 0.545,
      mouthYRatio: 0.352,
      dropDepthPx: 74,
      viewportWidth: 1280,
      viewportHeight: 800,
      index: 0,
    });
    expect(String(fallbackFrames[0]!.transform)).toContain("translate(0px, -110px)");
  });

  it("builds compositor-only bag exit keyframes targeting header cart or top-right fallback", () => {
    const bagRect: BagDropRect = {
      left: 552,
      top: 590,
      width: 176,
      height: 176,
    };
    const cartRect: BagDropRect = {
      left: 1120,
      top: 20,
      width: 96,
      height: 44,
    };

    const targeted = computeBagExitKeyframes({
      bagRect,
      targetRect: cartRect,
      viewportWidth: 1280,
    });
    expect(targeted).toHaveLength(4);
    // Mid-flight keyframe keeps the bag clearly visible while gliding toward the Cart button
    expect(targeted[1]!.offset).toBeGreaterThanOrEqual(0.5);
    expect(Number(targeted[1]!.opacity)).toBeGreaterThanOrEqual(0.85);
    expect(String(targeted[2]!.transform)).toContain("scale(0.24)");
    expect(targeted[2]!.opacity).toBeGreaterThan(0.8);
    expect(targeted[3]!.opacity).toBe(0);
    // Accounts for .bagAnchor's transform-origin (50% 85%):
    // Scaled visual center Y = 590 + 176 * (0.5 + (1 - 0.24) * (0.85 - 0.5)) = 724.816
    // Target center Y = 42 -> dy = Math.round(42 - 724.816) = -683px (delta X = 1168 - 640 = +528px)
    expect(String(targeted[2]!.transform)).toContain("translate(528px, -683px)");

    const fallback = computeBagExitKeyframes({
      bagRect,
      targetRect: null,
      viewportWidth: 390,
    });
    expect(fallback).toHaveLength(4);
    // Fallback target is (390 - 28 = 362, 24) -> dx = -278, dy = Math.round(24 - 724.816) = -701
    expect(String(fallback[2]!.transform)).toContain("translate(-278px, -701px)");
    expect(fallback[3]!.opacity).toBe(0);
  });

  it("emits and unsubscribes bag-drop and bag-arrived events cleanly", () => {
    const events: Event[] = [];
    const listeners = new Map<string, Set<EventListener>>();
    const fakeWindow = {
      dispatchEvent(ev: Event) {
        events.push(ev);
        listeners.get(ev.type)?.forEach((fn) => fn(ev));
        return true;
      },
      addEventListener(type: string, fn: EventListener) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: EventListener) {
        listeners.get(type)?.delete(fn);
      },
    };
    vi.stubGlobal("window", fakeWindow);
    try {
      const received: unknown[] = [];
      const unsubDrop = subscribeBagDrop((payload) => received.push(payload));

      // Invalid payload emits nothing
      emitBagDrop({ items: [], addedCount: 0 });
      expect(received).toHaveLength(0);

      emitBagDrop({
        items: [{ title: "Velvet Lip Hue", imageUrl: "/lip.webp" }],
        addedCount: 1,
      });
      expect(received).toHaveLength(1);

      unsubDrop();
      emitBagDrop({
        items: [{ title: "Velvet Lip Hue", imageUrl: "/lip.webp" }],
        addedCount: 1,
      });
      expect(received).toHaveLength(1);

      let arrived = 0;
      const unsubArrived = subscribeBagArrived(() => {
        arrived += 1;
      });
      emitBagArrived();
      expect(arrived).toBe(1);
      unsubArrived();
      emitBagArrived();
      expect(arrived).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
