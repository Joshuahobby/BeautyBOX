import { describe, expect, it } from "vitest";
import {
  BAG_TIMING,
  INITIAL_BAG_OVERLAY_STATE,
  awaitBagAssetsReady,
  bagDropReducer,
  bagAtTop,
  resolveCartTargetRect,
  shouldCommitDecodedDrop,
} from "@/components/cart/bag-drop-state";

describe("bag-drop overlay state and DOM guards", () => {
  it("cancels exit, stays open, and accumulates count on rapid double-tap during fly-out", () => {
    const first = bagDropReducer(INITIAL_BAG_OVERLAY_STATE, {
      type: "enqueue",
      mode: "active",
      payload: {
        items: [{ title: "Lip Hue", imageUrl: "/lip.webp" }],
        addedCount: 1,
      },
      liftAboveSticky: false,
    });
    expect(first.phase).toBe("open");
    expect(first.mode).toBe("active");
    expect(first.sessionAddedCount).toBe(1);
    expect(first.cards).toHaveLength(1);

    const exiting = bagDropReducer(first, {
      type: "begin-exit",
      generation: first.exitGeneration,
    });
    expect(exiting.phase).toBe("exiting");

    const second = bagDropReducer(exiting, {
      type: "enqueue",
      mode: "active",
      payload: {
        items: [{ title: "Pure Zen Cleanser", imageUrl: "/cleanser.webp" }],
        addedCount: 1,
      },
      liftAboveSticky: false,
    });
    expect(second.phase).toBe("open");
    expect(second.sessionAddedCount).toBe(2);
    expect(second.exitGeneration).toBeGreaterThan(exiting.exitGeneration);
    expect(second.cards).toHaveLength(2);
    expect(second.cards[0]!.id).not.toBe(second.cards[1]!.id);

    // Stale finish-exit from the cancelled generation is ignored
    const afterStaleFinish = bagDropReducer(second, {
      type: "finish-exit",
      generation: exiting.exitGeneration,
    });
    expect(afterStaleFinish.phase).toBe("open");
    expect(afterStaleFinish.sessionAddedCount).toBe(2);
  });

  it("resets immediately to idle on route change", () => {
    const active = bagDropReducer(INITIAL_BAG_OVERLAY_STATE, {
      type: "enqueue",
      mode: "active",
      payload: {
        items: [{ title: "Lip Hue", imageUrl: "/lip.webp" }],
        addedCount: 2,
      },
      liftAboveSticky: true,
    });
    expect(active.phase).toBe("open");
    expect(active.liftAboveSticky).toBe(true);

    const cleared = bagDropReducer(active, { type: "reset" });
    expect(cleared.phase).toBe("idle");
    expect(cleared.cards).toEqual([]);
    expect(cleared.sessionAddedCount).toBe(0);
  });

  it("degrades to calm pill when bag image decode fails or exceeds 200ms", async () => {
    const fast = await awaitBagAssetsReady(
      [() => Promise.resolve(), () => Promise.resolve()],
      200,
    );
    expect(fast).toBe(true);

    const failed = await awaitBagAssetsReady(
      [() => Promise.resolve(), () => Promise.reject(new Error("network"))],
      200,
    );
    expect(failed).toBe(false);

    const slow = await awaitBagAssetsReady(
      [() => new Promise(() => {}), () => Promise.resolve()],
      40,
    );
    expect(slow).toBe(false);
  });

  it("returns null when header cart button is occluded by a full-screen dialog (mobile NezaChat)", () => {
    const cartButton = {
      getBoundingClientRect: () => ({
        left: 300,
        top: 16,
        width: 72,
        height: 44,
      }),
      contains: () => false,
    } as unknown as Element;

    const dialogNode = {
      closest: (selector: string) =>
        selector === '[role="dialog"]'
          ? ({ contains: () => false } as unknown as Element)
          : null,
    } as unknown as Element;

    const occluded = resolveCartTargetRect(cartButton, () => [
      dialogNode,
      cartButton,
    ]);
    expect(occluded).toBeNull();

    // Unoccluded when top hit element is the cartButton itself
    const clear = resolveCartTargetRect(cartButton, () => [cartButton]);
    expect(clear).toEqual({ left: 300, top: 16, width: 72, height: 44 });
  });

  it("drops a pending async decode when the route changed before decode resolved", () => {
    expect(
      shouldCommitDecodedDrop({
        disposed: false,
        emittedPath: "/",
        currentPath: "/",
      }),
    ).toBe(true);
    expect(
      shouldCommitDecodedDrop({
        disposed: false,
        emittedPath: "/",
        currentPath: "/cart",
      }),
    ).toBe(false);
    expect(
      shouldCommitDecodedDrop({
        disposed: true,
        emittedPath: "/",
        currentPath: "/",
      }),
    ).toBe(false);
  });

  it("holds the bag visible long enough to watch the drop, catch, and glide to Cart", () => {
    expect(BAG_TIMING.cardDropDurationMs).toBeGreaterThanOrEqual(650);
    expect(
      BAG_TIMING.catchAtMs + BAG_TIMING.holdAfterCatchMs,
    ).toBeGreaterThanOrEqual(1400);
    expect(BAG_TIMING.exitDurationMs).toBeGreaterThanOrEqual(450);
    expect(BAG_TIMING.assetDecodeTimeoutMs).toBeGreaterThanOrEqual(800);
  });
});

describe("signature bag placement and confirmation", () => {
  it("uses the edge opposite the tapped control, including a sticky buy bar", () => {
    const trigger = { left: 80, top: 590, width: 200, height: 48 };
    expect(bagAtTop(trigger, 800, false)).toBe(true);
    expect(bagAtTop({ ...trigger, top: 100 }, 800, true)).toBe(false);
    expect(bagAtTop({ ...trigger, top: 740 }, 800, true)).toBe(true);
    expect(bagAtTop(null, 800, false)).toBe(false);
  });

  it("keeps the most recent undo snapshot intact after a burst, then starts fresh", () => {
    const payload = {
      items: [{ title: "Rose", imageUrl: null }],
      addedCount: 1,
      undo: [{ variantId: "rose", previousQuantity: 0 }],
    };
    const add = {
      type: "enqueue",
      mode: "active",
      payload,
      liftAboveSticky: false,
    } as const;
    const first = bagDropReducer(INITIAL_BAG_OVERLAY_STATE, add);
    const latest = {
      ...payload,
      undo: [{ variantId: "rose", previousQuantity: 1 }],
    };
    const second = bagDropReducer(first, { ...add, payload: latest });
    const receipt = bagDropReducer(second, {
      type: "finish-exit",
      generation: second.exitGeneration,
    });
    expect(receipt.phase).toBe("confirmed");
    expect(receipt.latest?.undo).toBe(latest.undo);
    expect(receipt.cards).toHaveLength(0);
    expect(bagDropReducer(receipt, add).sessionAddedCount).toBe(1);
    expect(bagDropReducer(receipt, { type: "reset" }).latest).toBeNull();
  });

  it("synchronizes catch, arrival, and a shorter repeat hold", () => {
    const entry =
      BAG_TIMING.cardDropDelayMs + BAG_TIMING.cardDropDurationMs * 0.7;
    expect(BAG_TIMING.catchAtMs - entry).toBeLessThan(80);
    expect(BAG_TIMING.catchAtMs).toBeGreaterThanOrEqual(entry);
    expect(
      Math.abs(BAG_TIMING.arrivalOffsetMs - BAG_TIMING.exitDurationMs * 0.88),
    ).toBeLessThan(20);
    expect(BAG_TIMING.repeatHoldMs).toBeLessThan(BAG_TIMING.holdAfterCatchMs);
  });
});
