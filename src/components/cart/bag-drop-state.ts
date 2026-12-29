import {
  rectFromElement,
  isRectVisibleInViewport,
  type BagDropItem,
  type BagDropPayload,
  type BagDropRect,
} from "@/lib/bag-drop";

export type BagOverlayPhase = "idle" | "open" | "exiting" | "confirmed";
export type BagOverlayMode = "active" | "reduced";

// The product enters at 70% of its flight. Keep each stage on a linear clock.
export const BAG_TIMING = {
  entranceMs: 260,
  cardDropDelayMs: 70,
  cardStaggerMs: 110,
  cardDropDurationMs: 760,
  catchAtMs: 660,
  catchSettleMs: 250,
  badgeDurationMs: 800,
  holdAfterCatchMs: 860,
  repeatHoldMs: 460,
  exitDurationMs: 540,
  arrivalOffsetMs: 465,
  confirmationMs: 6000,
  assetDecodeTimeoutMs: 1000,
} as const;

/** Keep the tapped control and its adjacent Buy Now button clear. */
export function bagAtTop(trigger: BagDropRect | null, height: number, sticky: boolean) {
  if (!trigger || !isRectVisibleInViewport(trigger, Infinity, height)) return false;
  const roomAbove = trigger.top - 84;
  const roomBelow = height - trigger.top - trigger.height - (sticky ? 100 : 24) - 72;
  return roomAbove > roomBelow;
}

export type BagDropCardEntry = BagDropItem & {
  id: number;
  staggerIndex: number;
  batchId: number;
};

export type BagOverlayState = {
  phase: BagOverlayPhase;
  latest: BagDropPayload | null;
  mode: BagOverlayMode;
  sessionAddedCount: number;
  cards: BagDropCardEntry[];
  exitGeneration: number;
  batchId: number;
  nextCardId: number;
  atTop: boolean;
  liftAboveSticky: boolean;
};

export const INITIAL_BAG_OVERLAY_STATE: BagOverlayState = {
  phase: "idle",
  latest: null,
  mode: "active",
  sessionAddedCount: 0,
  cards: [],
  exitGeneration: 0,
  batchId: 0,
  nextCardId: 1,
  atTop: false,
  liftAboveSticky: false,
};

export type BagOverlayAction =
  | {
      type: "enqueue";
      mode: BagOverlayMode;
      payload: BagDropPayload;
      atTop?: boolean;
      liftAboveSticky: boolean;
    }
  | { type: "begin-exit"; generation: number }
  | { type: "finish-exit"; generation: number }
  | { type: "reset" };

export function bagDropReducer(
  state: BagOverlayState,
  action: BagOverlayAction,
): BagOverlayState {
  switch (action.type) {
    case "enqueue": {
      const nextBatchId = state.batchId + 1;
      const nextGeneration = state.exitGeneration + 1;
      const continuingSession =
        (state.phase === "open" || state.phase === "exiting") && state.mode === action.mode;

      let nextId = state.nextCardId;
      const incomingCards: BagDropCardEntry[] = action.payload.items.map(
        (item, index) => ({
          ...item,
          id: nextId++,
          staggerIndex: index,
          batchId: nextBatchId,
        }),
      );

      // Keep recent cards bounded so rapid tapping never bloats the DOM.
      const mergedCards = continuingSession
        ? [...state.cards.slice(-8), ...incomingCards]
        : incomingCards;

      return {
        phase: "open",
        latest: action.payload,
        mode: action.mode,
        sessionAddedCount: continuingSession
          ? state.sessionAddedCount + action.payload.addedCount
          : action.payload.addedCount,
        cards: mergedCards,
        exitGeneration: nextGeneration,
        batchId: nextBatchId,
        nextCardId: nextId,
        atTop: action.atTop ?? false,
        liftAboveSticky: action.liftAboveSticky,
      };
    }

    case "begin-exit": {
      if (state.phase !== "open" || action.generation !== state.exitGeneration) {
        return state;
      }
      return { ...state, phase: "exiting" };
    }

    case "finish-exit": {
      if (action.generation !== state.exitGeneration) {
        return state;
      }
      return {
        ...INITIAL_BAG_OVERLAY_STATE,
        phase: "confirmed",
        latest: state.latest,
        atTop: state.atTop,
        liftAboveSticky: state.liftAboveSticky,
        exitGeneration: state.exitGeneration,
        batchId: state.batchId,
        nextCardId: state.nextCardId,
      };
    }

    case "reset": {
      return {
        ...INITIAL_BAG_OVERLAY_STATE,
        exitGeneration: state.exitGeneration + 1,
        batchId: state.batchId,
        nextCardId: state.nextCardId,
      };
    }
  }
}

/**
 * Wait up to `timeoutMs` for every image decoder to resolve.
 * Returns `false` if any decoder rejects or exceeds the timeout so the overlay can
 * degrade cleanly to the calm confirmation pill instead of flashing a broken bag.
 */
export async function awaitBagAssetsReady(
  decoders: readonly (() => Promise<unknown>)[],
  timeoutMs = 200,
): Promise<boolean> {
  if (decoders.length === 0) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const allDecoded = Promise.all(decoders.map((fn) => fn())).then(
      () => true,
      () => false,
    );
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    return await Promise.race([allDecoded, timedOut]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Resolve the header Cart target rect unless it is hidden or occluded by an open
 * full-screen dialog (such as mobile `NezaChat` at `<= 650px`).
 */
export function resolveCartTargetRect(
  targetEl: Element | null,
  elementsFromPointFn?: (x: number, y: number) => Element[],
): BagDropRect | null {
  const rect = rectFromElement(targetEl);
  if (!rect || !targetEl) return null;
  if (typeof window !== "undefined" && !isRectVisibleInViewport(rect, window.innerWidth, window.innerHeight)) return null;

  const probe =
    elementsFromPointFn ??
    (typeof document !== "undefined" &&
    typeof document.elementsFromPoint === "function"
      ? (x: number, y: number) => document.elementsFromPoint(x, y)
      : null);

  if (probe) {
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const stack = probe(cx, cy);
    for (const el of stack) {
      if (el === targetEl || targetEl.contains(el)) {
        return rect;
      }
      const dialog: Element | null =
        typeof el.closest === "function" ? el.closest('[role="dialog"]') : null;
      if (dialog && !dialog.contains(targetEl)) {
        return null;
      }
    }
  }

  return rect;
}

/** True when an async decode completed on the same route it started on and is still mounted. */
export function shouldCommitDecodedDrop(params: {
  disposed: boolean;
  emittedPath: string | null;
  currentPath: string | null;
}): boolean {
  return !params.disposed && params.emittedPath === params.currentPath;
}

/** True when a mobile sticky bottom purchase bar is currently mounted and visible. */
export function hasVisibleStickyBottomBar(): boolean {
  if (typeof document === "undefined") return false;
  return Array.from(document.querySelectorAll("[data-sticky-bottom]")).some((bar) =>
    isRectVisibleInViewport(rectFromElement(bar), window.innerWidth, window.innerHeight),
  );
}
