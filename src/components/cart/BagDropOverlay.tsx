"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
} from "react";
import { usePathname } from "next/navigation";
import { createPortal } from "react-dom";
import { useMobile } from "@/components/pwa/context";
import { BagConfirmation, BagThumbnail } from "./BagConfirmation";
import { BAG_ASSETS } from "@/design/bag/geometry";
import {
  emitOpenCart,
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
  bagAtTop,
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

/** The cart provider owns add announcements. Only the controls are interactive. */
export function BagDropOverlay() {
  const pathname = usePathname();
  const { t } = useMobile();
  const [state, dispatch] = useReducer(
    bagDropReducer,
    INITIAL_BAG_OVERLAY_STATE,
  );

  const bagRef = useRef<HTMLDivElement>(null);
  const badgeRef = useRef<HTMLSpanElement>(null);
  const keyboardTrigger = useRef<EventTarget | null>(null);
  const playedRef = useRef(false);
  const requestRef = useRef(0);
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
      requestIdleCallback?: (
        cb: () => void,
        opts?: { timeout: number },
      ) => number;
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
    requestRef.current++;
    cardRefs.current.forEach((node) => cancelNodeAnimations(node));
    animatedCardIdsRef.current.clear();
    wasIdleRef.current = true;
    dispatch({ type: "reset" });
  }, [pathname]);

  const dismiss = useCallback(() => {
    requestRef.current++;
    clearTimers();
    dispatch({ type: "reset" });
  }, []);

  function open() {
    dismiss();
    emitOpenCart();
  }

  // Subscribe to confirmed storefront add-to-cart drops.
  useEffect(() => {
    let disposed = false;
    // A cold burst shares one decode. Promise callbacks then deliver confirmed
    // adds in emission order, including their separate undo snapshots.
    let decoding: Promise<boolean> | undefined;
    // A keyboard add can lose focus when its button becomes disabled.
    // Cancel the handoff if the shopper moves on during the request or flight.
    const rememberActivation = (event: KeyboardEvent) => {
      keyboardTrigger.current = event.key === "Enter" || event.key === " " ? event.target : null;
    };
    const clearActivation = () => { keyboardTrigger.current = null; };
    document.addEventListener("keydown", rememberActivation, true);
    document.addEventListener("pointerdown", clearActivation, true);
    const unsubscribe = subscribeBagDrop((payload) => {
      const emittedPath = prevPathRef.current;
      const request = requestRef.current;
      void (async () => {
        const liftAboveSticky = hasVisibleStickyBottomBar();
        const placement = () => bagAtTop(
          rectFromElement(payload.triggerEl) ?? payload.triggerRect ?? null,
          window.innerHeight,
          liftAboveSticky,
        );
        if (
          prefersReducedMotion() ||
          window.innerHeight < 480 ||
          !Element.prototype.animate
        ) {
          if (
            shouldCommitDecodedDrop({
              disposed,
              emittedPath,
              currentPath: prevPathRef.current,
            })
          ) {
            dispatch({
              type: "enqueue",
              atTop: placement(),
              mode: "reduced",
              payload,
              liftAboveSticky,
            });
          }
          return;
        }

        decoding ??= awaitBagAssetsReady(
          [
            () => decodeAsset(BAG_ASSETS.back.src),
            () => decodeAsset(BAG_ASSETS.front.src),
          ],
          BAG_TIMING.assetDecodeTimeoutMs,
        ).finally(() => {
          decoding = undefined;
        });
        const ready = await decoding;
        if (
          request !== requestRef.current ||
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
          atTop: placement(),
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
      document.removeEventListener("keydown", rememberActivation, true);
      document.removeEventListener("pointerdown", clearActivation, true);
    };
  }, []);

  // Drive WAAPI choreography whenever a new batch enters `open`.
  useLayoutEffect(() => {
    if (state.phase === "idle" || state.phase === "confirmed") {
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
      emitBagArrived();
      wasIdleRef.current = true;
      return;
    }

    const repeat = playedRef.current;
    playedRef.current = true;
    const bag = bagRef.current;
    const badge = badgeRef.current;
    const justOpened = wasIdleRef.current;
    wasIdleRef.current = false;

    if (!bag) return;

    // Cancel any mid-exit or prior bag animation so rapid double-taps keep the bag open cleanly.
    const interrupted = !justOpened && bag.getAnimations().length > 0;
    const previous = interrupted ? getComputedStyle(bag) : null;
    const from = previous
      ? { transform: previous.transform, opacity: previous.opacity }
      : null;
    cancelNodeAnimations(bag);
    cancelNodeAnimations(badge);

    // Measure the untransformed resting rect BEFORE starting the entrance transform.
    const bagRect = rectFromElement(bag) ?? {
      left: window.innerWidth / 2 - 104,
      top: window.innerHeight - 232,
      width: 208,
      height: 208,
    };

    if (justOpened || from) {
      bag.animate(
        [
          from ?? { transform: "translateY(12px) scale(0.92)", opacity: 0 },
          { transform: "translateY(0px) scale(1)", opacity: 1 },
        ],
        {
          duration: from ? 180 : BAG_TIMING.entranceMs,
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
          originRect: rectFromElement(card.originEl) ?? card.originRect ?? null,
          bagRect,
          mouthXRatio: BAG_ASSETS.mouthCenterXRatio,
          mouthYRatio: BAG_ASSETS.mouthTopYRatio,
          dropDepthPx,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          index: card.staggerIndex,
        });
        // The source may be below the bag. Clip only once this card has
        // cleared the rim, independently of other staggered products.
        node.parentElement?.animate(
          [{ clipPath: "none" }, { clipPath: "none" }],
          {
            duration: delay + BAG_TIMING.cardDropDurationMs * 0.42,
          },
        );
        node.animate(frames, {
          delay,
          duration: BAG_TIMING.cardDropDurationMs,
          easing: "linear",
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
          { duration: BAG_TIMING.catchSettleMs, easing: "linear" },
        );
      }
      if (badge && typeof badge.animate === "function") {
        cancelNodeAnimations(badge);
        badge.animate(
          [
            { transform: "translate(-50%, 8px) scale(0.86)", opacity: 0 },
            {
              transform: "translate(-50%, -10px) scale(1.06)",
              opacity: 1,
              offset: 0.2,
            },
            {
              transform: "translate(-50%, -22px) scale(1)",
              opacity: 1,
              offset: 0.72,
            },
            { transform: "translate(-50%, -34px) scale(0.96)", opacity: 0 },
          ],
          {
            duration: repeat
              ? BAG_TIMING.repeatHoldMs
              : BAG_TIMING.badgeDurationMs,
            easing: "linear",
          },
        );
      }
    }, catchAt);

    // Hold cleanly so the shopper sees the bag + item landed, then glide to the header Cart.
    schedule(
      () => {
        dispatch({ type: "begin-exit", generation });
        const liveBagRect = rectFromElement(bagRef.current) ?? bagRect;
        const targetRect =
          resolveCartTargetRect(
            document.querySelector(
              '[data-neza-panel] [data-bag-drop-target="cart"]',
            ),
          ) ??
          resolveCartTargetRect(
            document.querySelector('[data-bag-drop-target="cart"]'),
          );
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
            easing: "linear",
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
      },
      catchAt +
        (repeat ? BAG_TIMING.repeatHoldMs : BAG_TIMING.holdAfterCatchMs),
    );
  }, [
    state.phase,
    state.batchId,
    state.mode,
    state.exitGeneration,
    state.cards,
  ]);

  if (!state.latest) return null;
  const payload = state.latest;
  const position = state.atTop
    ? styles.atTop
    : state.liftAboveSticky
      ? styles.bagAnchorLift
      : "";
  const reduced = state.mode === "reduced";
  const panel = document.querySelector("[data-neza-panel]");
  const content =
    reduced || state.phase === "confirmed" ? (
      <div
        className={styles.root}
        data-bag-drop-overlay={reduced ? "reduced" : undefined}
      >
        {/* A fresh node keeps the completed WAAPI exit off the confirmation. */}
        <div key="confirmation" className={styles.confirmAnchor + " " + position}>
          <BagConfirmation
            key={state.batchId}
            payload={payload}
            keyboardTrigger={keyboardTrigger}
            dismiss={dismiss}
            open={open}
          />
        </div>
      </div>
    ) : (
      <div className={styles.root} data-bag-drop-overlay="active">
        <div ref={bagRef} className={styles.bagAnchor + " " + position}>
          <div className={styles.bagStage} aria-hidden="true">
            <img
              className={styles.layerBack}
              src={BAG_ASSETS.back.src}
              width={BAG_ASSETS.width}
              height={BAG_ASSETS.height}
              alt=""
              draggable={false}
            />
            {state.cards.map((card) => (
              <div className={styles.itemMask} key={card.id}>
                <div
                  ref={(node) => {
                    if (node) cardRefs.current.set(card.id, node);
                    else cardRefs.current.delete(card.id);
                  }}
                  className={styles.dropCard}
                  data-bag-drop-card="true"
                >
                  <BagThumbnail item={card} />
                </div>
              </div>
            ))}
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
          {state.phase === "open" ? (
            <button
              type="button"
              className={styles.tap}
              onClick={open}
              data-bag-drop-open=""
              tabIndex={-1}
              aria-label={t("View cart", "Voir le panier")}
            />
          ) : null}
        </div>
      </div>
    );
  return panel ? createPortal(content, panel) : content;
}
