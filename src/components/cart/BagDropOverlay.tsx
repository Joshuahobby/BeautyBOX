"use client";

import { useEffect, useLayoutEffect, useReducer, useRef } from "react";
import { usePathname } from "next/navigation";
import { ShoppingBag } from "lucide-react";
import { BAG_ASSETS } from "@/design/bag/geometry";
import {
  BAG_DROP_ARC_EASE,
  BAG_DROP_EASE_OUT,
  computeBagExitKeyframes,
  computeProductDropKeyframes,
  emitBagArrived,
  rectFromElement,
  subscribeBagDrop,
} from "@/lib/bag-drop";
import { prefersReducedMotion } from "@/lib/view-transition";
import {
  BAG_TIMING,
  INITIAL_BAG_OVERLAY_STATE,
  awaitBagAssetsReady,
  bagDropReducer,
  hasVisibleStickyBottomBar,
  resolveCartTargetRect,
  shouldCommitDecodedDrop,
} from "./bag-drop-state";
import styles from "./BagDropOverlay.module.css";

function decodeAsset(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof Image === "undefined") {
      resolve();
      return;
    }
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    if (img.complete && img.naturalWidth > 0) {
      resolve();
      return;
    }
    if (typeof img.decode === "function") {
      img.decode().then(
        () => resolve(),
        () => reject(new Error("decode failed")),
      );
      return;
    }
    img.onload = () => resolve();
    img.onerror = () => reject(new Error("load failed"));
  });
}

function cancelNodeAnimations(el: Element | null | undefined) {
  if (!el || typeof el.getAnimations !== "function") return;
  for (const animation of el.getAnimations()) {
    animation.cancel();
  }
}

/**
 * Global storefront visual feedback when a shopper adds an item to their cart (DR-209).
 * Decorative only (`aria-hidden`, `pointer-events: none`); screen-reader announcements
 * remain owned by `CartProvider`.
 */
export function BagDropOverlay() {
  const pathname = usePathname();
  const [state, dispatch] = useReducer(
    bagDropReducer,
    INITIAL_BAG_OVERLAY_STATE,
  );

  const bagRef = useRef<HTMLDivElement>(null);
  const badgeRef = useRef<HTMLSpanElement>(null);
  const pillRef = useRef<HTMLDivElement>(null);
  const cardRefs = useRef(new Map<number, HTMLDivElement>());
  const animatedCardIdsRef = useRef(new Set<number>());
  const lastBatchRef = useRef(0);
  const wasIdleRef = useRef(true);
  const timersRef = useRef<number[]>([]);
  const assetsPreloadedRef = useRef(false);

  const clearTimers = () => {
    for (const id of timersRef.current) {
      window.clearTimeout(id);
    }
    timersRef.current = [];
  };

  const schedule = (fn: () => void, ms: number) => {
    const id = window.setTimeout(fn, ms);
    timersRef.current.push(id);
  };

  // Lazy preload both transparent WebP bag layers on idle so LCP stays unaffected
  // while the first add-to-cart click plays instantaneously.
  useEffect(() => {
    const preload = () => {
      if (assetsPreloadedRef.current) return;
      assetsPreloadedRef.current = true;
      void decodeAsset(BAG_ASSETS.back.src).catch(() => {});
      void decodeAsset(BAG_ASSETS.front.src).catch(() => {});
    };

    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof win.requestIdleCallback === "function") {
      const idleId = win.requestIdleCallback(preload, { timeout: 400 });
      return () => win.cancelIdleCallback?.(idleId);
    }
    const timerId = window.setTimeout(preload, 300);
    return () => window.clearTimeout(timerId);
  }, []);

  // Cancel any in-flight animations immediately on route navigation.
  const prevPathRef = useRef(pathname);
  useEffect(() => {
    if (prevPathRef.current === pathname) return;
    prevPathRef.current = pathname;
    clearTimers();
    cancelNodeAnimations(bagRef.current);
    cancelNodeAnimations(badgeRef.current);
    cancelNodeAnimations(pillRef.current);
    cardRefs.current.forEach((node) => cancelNodeAnimations(node));
    animatedCardIdsRef.current.clear();
    wasIdleRef.current = true;
    dispatch({ type: "reset" });
  }, [pathname]);

  // Subscribe to confirmed storefront add-to-cart drops.
  useEffect(() => {
    let disposed = false;
    const unsubscribe = subscribeBagDrop((payload) => {
      const emittedPath = prevPathRef.current;
      void (async () => {
        const liftAboveSticky = hasVisibleStickyBottomBar();
        if (prefersReducedMotion()) {
          if (
            shouldCommitDecodedDrop({
              disposed,
              emittedPath,
              currentPath: prevPathRef.current,
            })
          ) {
            dispatch({
              type: "enqueue",
              mode: "reduced",
              payload,
              liftAboveSticky,
            });
          }
          return;
        }

        const ready = await awaitBagAssetsReady(
          [
            () => decodeAsset(BAG_ASSETS.back.src),
            () => decodeAsset(BAG_ASSETS.front.src),
          ],
          BAG_TIMING.assetDecodeTimeoutMs,
        );
        if (
          !shouldCommitDecodedDrop({
            disposed,
            emittedPath,
            currentPath: prevPathRef.current,
          })
        ) {
          return;
        }

        dispatch({
          type: "enqueue",
          mode: ready ? "active" : "reduced",
          payload,
          liftAboveSticky,
        });
      })();
    });

    return () => {
      disposed = true;
      clearTimers();
      unsubscribe();
    };
  }, []);

  // Drive WAAPI choreography whenever a new batch enters `open`.
  useLayoutEffect(() => {
    if (state.phase === "idle") {
      wasIdleRef.current = true;
      animatedCardIdsRef.current.clear();
      return;
    }

    if (state.phase !== "open" || state.batchId === lastBatchRef.current) {
      return;
    }
    lastBatchRef.current = state.batchId;
    clearTimers();

    const generation = state.exitGeneration;

    if (state.mode === "reduced") {
      const pill = pillRef.current;
      cancelNodeAnimations(pill);
      if (pill && typeof pill.animate === "function") {
        pill.animate(
          [
            { opacity: 0 },
            { opacity: 1, offset: 0.14 },
            { opacity: 1, offset: 0.8 },
            { opacity: 0 },
          ],
          {
            duration: BAG_TIMING.reducedPillDurationMs,
            easing: "ease-out",
            fill: "forwards",
          },
        );
      }
      emitBagArrived();
      schedule(() => {
        dispatch({ type: "finish-exit", generation });
      }, BAG_TIMING.reducedPillDurationMs + 40);
      wasIdleRef.current = false;
      return;
    }

    const bag = bagRef.current;
    const badge = badgeRef.current;
    const justOpened = wasIdleRef.current;
    wasIdleRef.current = false;

    if (!bag) return;

    // Cancel any mid-exit or prior bag animation so rapid double-taps keep the bag open cleanly.
    cancelNodeAnimations(bag);

    // Measure the untransformed resting rect BEFORE starting the entrance transform.
    const bagRect = rectFromElement(bag) ?? {
      left: window.innerWidth / 2 - 104,
      top: window.innerHeight - 232,
      width: 208,
      height: 208,
    };

    if (justOpened && typeof bag.animate === "function") {
      bag.animate(
        [
          { transform: "translateY(28px) scale(0.92)", opacity: 0 },
          { transform: "translateY(0px) scale(1)", opacity: 1 },
        ],
        {
          duration: BAG_TIMING.entranceMs,
          easing: BAG_DROP_EASE_OUT,
          fill: "none",
        },
      );
    }
    const dropDepthPx = Math.round(
      bagRect.height *
        (BAG_ASSETS.interiorBottomYRatio - BAG_ASSETS.mouthTopYRatio) *
        0.72,
    );

    const newCards = state.cards.filter(
      (c) => !animatedCardIdsRef.current.has(c.id),
    );
    let maxStagger = 0;

    for (const card of newCards) {
      animatedCardIdsRef.current.add(card.id);
      const node = cardRefs.current.get(card.id);
      const delay =
        BAG_TIMING.cardDropDelayMs +
        card.staggerIndex * BAG_TIMING.cardStaggerMs;
      if (card.staggerIndex * BAG_TIMING.cardStaggerMs > maxStagger) {
        maxStagger = card.staggerIndex * BAG_TIMING.cardStaggerMs;
      }
      if (node && typeof node.animate === "function") {
        const frames = computeProductDropKeyframes({
          originRect: card.originRect ?? null,
          bagRect,
          mouthXRatio: BAG_ASSETS.mouthCenterXRatio,
          mouthYRatio: BAG_ASSETS.mouthTopYRatio,
          dropDepthPx,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          index: card.staggerIndex,
        });
        node.animate(frames, {
          delay,
          duration: BAG_TIMING.cardDropDurationMs,
          easing: BAG_DROP_ARC_EASE,
          fill: "both",
        });
      }
    }

    // Catch weight settle + +N badge float right as the last card lands inside the bag.
    const catchAt = BAG_TIMING.catchAtMs + maxStagger;
    schedule(() => {
      if (bag && typeof bag.animate === "function") {
        bag.animate(
          [
            { transform: "translateY(0px) scale(1, 1)" },
            { transform: "translateY(4px) scale(1.045, 0.95)", offset: 0.4 },
            { transform: "translateY(-2px) scale(0.99, 1.015)", offset: 0.72 },
            { transform: "translateY(0px) scale(1, 1)" },
          ],
          { duration: BAG_TIMING.catchSettleMs, easing: BAG_DROP_EASE_OUT },
        );
      }
      if (badge && typeof badge.animate === "function") {
        cancelNodeAnimations(badge);
        badge.animate(
          [
            { transform: "translate(-50%, 8px) scale(0.86)", opacity: 0 },
            { transform: "translate(-50%, -10px) scale(1.06)", opacity: 1, offset: 0.2 },
            { transform: "translate(-50%, -22px) scale(1)", opacity: 1, offset: 0.72 },
            { transform: "translate(-50%, -34px) scale(0.96)", opacity: 0 },
          ],
          { duration: BAG_TIMING.badgeDurationMs, easing: BAG_DROP_EASE_OUT },
        );
      }
    }, catchAt);

    // Hold cleanly so the shopper sees the bag + item landed, then glide to the header Cart.
    schedule(() => {
      dispatch({ type: "begin-exit", generation });
      const liveBagRect = rectFromElement(bagRef.current) ?? bagRect;
      const cartEl = document.querySelector('[data-bag-drop-target="cart"]');
      const targetRect = resolveCartTargetRect(cartEl);
      const exitFrames = computeBagExitKeyframes({
        bagRect: liveBagRect,
        targetRect,
        viewportWidth: window.innerWidth,
      });

      schedule(() => {
        emitBagArrived();
      }, BAG_TIMING.arrivalOffsetMs);

      const currentBag = bagRef.current;
      if (currentBag && typeof currentBag.animate === "function") {
        const anim = currentBag.animate(exitFrames, {
          duration: BAG_TIMING.exitDurationMs,
          easing: BAG_DROP_EASE_OUT,
          fill: "forwards",
        });
        anim.finished.then(
          () => dispatch({ type: "finish-exit", generation }),
          () => {},
        );
      } else {
        schedule(() => {
          dispatch({ type: "finish-exit", generation });
        }, BAG_TIMING.exitDurationMs);
      }
    }, catchAt + BAG_TIMING.holdAfterCatchMs);
  }, [state.phase, state.batchId, state.mode, state.exitGeneration, state.cards]);

  if (state.phase === "idle") return null;

  if (state.mode === "reduced") {
    return (
      <div
        className={styles.root}
        aria-hidden="true"
        data-bag-drop-overlay="reduced"
      >
        <div
          ref={pillRef}
          className={
            styles.reducedPill +
            (state.liftAboveSticky ? " " + styles.reducedPillLift : "")
          }
        >
          {state.sessionAddedCount > 1
            ? `Added ${state.sessionAddedCount} items to BeautyBOX bag`
            : "Added to BeautyBOX bag"}
        </div>
      </div>
    );
  }

  return (
    <div
      className={styles.root}
      aria-hidden="true"
      data-bag-drop-overlay="active"
    >
      <div
        ref={bagRef}
        className={
          styles.bagAnchor +
          (state.liftAboveSticky ? " " + styles.bagAnchorLift : "")
        }
      >
        <div className={styles.bagStage}>
          <img
            className={styles.layerBack}
            src={BAG_ASSETS.back.src}
            width={BAG_ASSETS.width}
            height={BAG_ASSETS.height}
            alt=""
            draggable={false}
          />
          <div className={styles.itemMask}>
            {state.cards.map((card) => (
              <div
                key={card.id}
                ref={(node) => {
                  if (node) cardRefs.current.set(card.id, node);
                  else cardRefs.current.delete(card.id);
                }}
                className={styles.dropCard}
                data-bag-drop-card="true"
              >
                {card.imageUrl ? (
                  <img
                    className={styles.dropImg}
                    src={card.imageUrl}
                    width={64}
                    height={64}
                    alt=""
                    draggable={false}
                  />
                ) : (
                  <span className={styles.fallbackCard}>
                    <ShoppingBag size={24} strokeWidth={1.8} />
                  </span>
                )}
              </div>
            ))}
          </div>
          <img
            className={styles.layerFront}
            src={BAG_ASSETS.front.src}
            width={BAG_ASSETS.width}
            height={BAG_ASSETS.height}
            alt=""
            draggable={false}
          />
          <span
            ref={badgeRef}
            className={styles.badge}
            data-bag-drop-badge="true"
          >
            +{state.sessionAddedCount}
          </span>
        </div>
      </div>
    </div>
  );
}
