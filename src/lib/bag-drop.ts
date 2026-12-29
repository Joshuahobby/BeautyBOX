/**
 * Decoupled browser event bus and pure Web Animations API (WAAPI) trajectory helpers
 * for the BeautyBOX branded shopping-bag drop experience (DR-209).
 *
 * All generated keyframes touch only GPU-composited `transform` and `opacity` properties
 * so animations remain smooth on mobile and strictly compliant with `DR-039` CSP.
 */

export type BagDropRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type BagDropItem = {
  title: string;
  imageUrl: string | null;
  /** Viewport rect of the product photo, captured at tap time (fallback for originEl). */
  originRect?: BagDropRect | null;
  /** The live element the product lifts from. The overlay measures it again when the
   * drop plays, so a scroll during the request does not move the lift-off point. */
  originEl?: Element | null;
  /** The chosen option in words, for example the shade "Brownie". */
  detail?: string | null;
  /** CSS hex colour of the chosen shade, when the caller has one. */
  swatchHex?: string | null;
  /** Units of this item added by this action. Defaults to 1. */
  quantity?: number;
};

/** One cart line as it was before the add, so Undo can put it back. */
export type BagDropUndoLine = {
  variantId: string;
  previousQuantity: number;
};

export type BagDropPayload = {
  items: BagDropItem[];
  addedCount: number;
  /** Rect of the control the shopper tapped, captured at tap time. The bag rests away from it. */
  triggerRect?: BagDropRect | null;
  /** The control the shopper tapped, measured again when the bag opens. */
  triggerEl?: Element | null;
  /** Lines to restore when the shopper taps Undo. Omit when the add cannot be undone. */
  undo?: BagDropUndoLine[];
  /** Rise in the server's bundle saving caused by this add, in RWF. Set only from a
   * cart the server has confirmed, never from an offline projection. */
  bundleSavingRwf?: number;
  /** The bundle that was completed, when exactly one new bundle name appeared. */
  bundleName?: string | null;
  /** True when the add was saved offline and the shop has not confirmed it yet. */
  pending?: boolean;
  /** Products of a grouped add that could not be added. The bag plays for the rest. */
  failedTitles?: string[];
};

export const BAG_DROP_EVENT = "bb:bag-drop";
export const BAG_ARRIVED_EVENT = "bb:bag-arrived";
export const BAG_OPEN_CART_EVENT = "bb:open-cart";
export const MAX_BAG_DROP_CARDS = 4;
export const BAG_DROP_EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";


/** Snapshot a plain viewport rect before async cart mutations or modal closes. */
export function rectFromElement(
  el: Element | null | undefined,
): BagDropRect | null {
  if (!el || typeof el.getBoundingClientRect !== "function") return null;
  const r = el.getBoundingClientRect();
  if (
    !Number.isFinite(r.left) ||
    !Number.isFinite(r.top) ||
    !Number.isFinite(r.width) ||
    !Number.isFinite(r.height) ||
    r.width <= 0 ||
    r.height <= 0
  ) {
    return null;
  }
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

/** Return the first non-empty viewport rect among candidate elements (handles hidden 0x0 images). */
export function pickVisibleOriginRect(
  ...elements: readonly (Element | null | undefined)[]
): BagDropRect | null {
  for (const el of elements) {
    const rect = rectFromElement(el);
    if (rect) return rect;
  }
  return null;
}

/** True when at least part of the rect lies inside the active viewport. */
export function isRectVisibleInViewport(
  rect: BagDropRect | null | undefined,
  viewportWidth: number,
  viewportHeight: number,
): boolean {
  if (!rect || rect.width <= 0 || rect.height <= 0) return false;
  return (
    rect.left + rect.width > 0 &&
    rect.left < viewportWidth &&
    rect.top + rect.height > 0 &&
    rect.top < viewportHeight
  );
}

/** Cap visual flying cards at MAX_BAG_DROP_CARDS while preserving the true addedCount. */
export function normalizeBagDropPayload(
  payload: BagDropPayload,
): BagDropPayload | null {
  if (
    !payload ||
    !Array.isArray(payload.items) ||
    payload.items.length === 0 ||
    !Number.isFinite(payload.addedCount) ||
    payload.addedCount <= 0
  ) {
    return null;
  }
  return {
    ...payload,
    items: payload.items.slice(0, MAX_BAG_DROP_CARDS),
    addedCount: Math.floor(payload.addedCount),
  };
}

/**
 * Compute compositor-only WAAPI keyframes for a single product card arcing from its
 * captured origin rect into the bag mouth and dropping behind `bag-front.webp`.
 * Coordinates are relative to the card's anchored resting center at the bag mouth.
 */
export function computeProductDropKeyframes(params: {
  originRect: BagDropRect | null;
  bagRect: BagDropRect;
  mouthXRatio: number;
  mouthYRatio: number;
  dropDepthPx: number;
  viewportWidth: number;
  viewportHeight: number;
  index: number;
}): Keyframe[] {
  const {
    originRect,
    bagRect,
    mouthXRatio,
    mouthYRatio,
    dropDepthPx,
    viewportWidth,
    viewportHeight,
    index,
  } = params;

  const mouthX = bagRect.left + bagRect.width * mouthXRatio;
  const mouthY = bagRect.top + bagRect.height * mouthYRatio;
  const hasVisibleOrigin = isRectVisibleInViewport(
    originRect,
    viewportWidth,
    viewportHeight,
  );

  // Small horizontal spread for multi-item bundle staggers so cards stay distinct.
  const spreadX = index === 0 ? 0 : (index % 2 === 1 ? -1 : 1) * Math.min(18, index * 7);
  const startRotate = index % 2 === 0 ? -9 : 8;

  let startX = spreadX;
  let startY = -110;
  if (hasVisibleOrigin && originRect) {
    startX = Math.round(originRect.left + originRect.width / 2 - mouthX);
    startY = Math.round(originRect.top + originRect.height / 2 - mouthY);
  }

  const peakX = Math.round(startX * 0.35 + spreadX * 0.6);
  const peakY = Math.round(Math.max(34 - mouthY, Math.min(startY, -46) - 34));
  const mouthEntryY = -14;
  const landedY = Math.round(dropDepthPx);
  const deepY = Math.round(dropDepthPx + 22);

  return [
    {
      transform: `translate(${startX}px, ${startY}px) rotate(${startRotate}deg) scale(0.96)`,
      opacity: hasVisibleOrigin ? 0.96 : 0,
    },
    {
      transform: `translate(${peakX}px, ${peakY}px) rotate(${Math.round(startRotate * 0.4)}deg) scale(0.94)`,
      opacity: 1,
      offset: 0.3,
    },
    {
      transform: `translate(${spreadX}px, ${mouthEntryY}px) rotate(${index % 2 === 0 ? 3 : -3}deg) scale(0.88)`,
      opacity: 1,
      offset: 0.7,
    },
    {
      transform: `translate(${Math.round(spreadX * 0.4)}px, ${landedY}px) rotate(0deg) scale(0.74)`,
      opacity: 1,
      offset: 0.92,
    },
    {
      transform: `translate(${Math.round(spreadX * 0.4)}px, ${deepY}px) rotate(0deg) scale(0.7)`,
      opacity: 0,
    },
  ];
}

/**
 * Compute compositor-only WAAPI keyframes lifting and shrinking the bag from its
 * resting position toward the header Cart button (or top-right viewport fallback).
 */
export function computeBagExitKeyframes(params: {
  bagRect: BagDropRect;
  targetRect: BagDropRect | null;
  viewportWidth: number;
  /** Vertical transform-origin ratio of `.bagAnchor` (default 0.85 for `50% 85%`). */
  originYRatio?: number;
}): Keyframe[] {
  const { bagRect, targetRect, viewportWidth, originYRatio = 0.85 } = params;
  const exitScale = 0.24;
  const bagCenterX = bagRect.left + bagRect.width / 2;
  // Account for non-centered vertical transform-origin so the scaled bag's visual center
  // lands directly on the header Cart button instead of shifting below it.
  const scaledCenterY =
    bagRect.top +
    bagRect.height * (0.5 + (1 - exitScale) * (originYRatio - 0.5));

  const targetX = targetRect
    ? targetRect.left + targetRect.width / 2
    : Math.max(28, viewportWidth - 28);
  const targetY = targetRect ? targetRect.top + targetRect.height / 2 : 24;

  const dx = Math.round(targetX - bagCenterX);
  const dy = Math.round(targetY - scaledCenterY);
  const midX = Math.round(dx * 0.58);
  const midY = Math.round(dy * 0.58);

  return [
    { transform: "translate(0px, 0px) scale(1)", opacity: 1 },
    {
      transform: `translate(${midX}px, ${midY}px) scale(0.56)`,
      opacity: 0.92,
      offset: 0.6,
    },
    { transform: `translate(${dx}px, ${dy}px) scale(${exitScale})`, opacity: 0.86, offset: 0.88 },
    { transform: `translate(${dx}px, ${dy}px) scale(${exitScale})`, opacity: 0 },
  ];
}

export function emitBagDrop(payload: BagDropPayload): void {
  if (typeof window === "undefined") return;
  const normalized = normalizeBagDropPayload(payload);
  if (!normalized) return;
  window.dispatchEvent(
    new CustomEvent<BagDropPayload>(BAG_DROP_EVENT, { detail: normalized }),
  );
}

export function subscribeBagDrop(
  handler: (payload: BagDropPayload) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (event: Event) => {
    const custom = event as CustomEvent<BagDropPayload>;
    const normalized = normalizeBagDropPayload(custom.detail);
    if (normalized) handler(normalized);
  };
  window.addEventListener(BAG_DROP_EVENT, listener);
  return () => window.removeEventListener(BAG_DROP_EVENT, listener);
}

export function emitBagArrived(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(BAG_ARRIVED_EVENT));
}

export function subscribeBagArrived(handler: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(BAG_ARRIVED_EVENT, handler);
  return () => window.removeEventListener(BAG_ARRIVED_EVENT, handler);
}

/** Ask the header Cart button to open the cart panel (used by the bag and its card). */
export function emitOpenCart(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(BAG_OPEN_CART_EVENT));
}

export function subscribeOpenCart(handler: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(BAG_OPEN_CART_EVENT, handler);
  return () => window.removeEventListener(BAG_OPEN_CART_EVENT, handler);
}
