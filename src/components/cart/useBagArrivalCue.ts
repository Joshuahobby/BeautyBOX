"use client";

import { useEffect, useState } from "react";
import { subscribeBagArrived } from "@/lib/bag-drop";
import { prefersReducedMotion } from "@/lib/view-transition";
import { arrivalCue, type ArrivalCue } from "./cart-surface";
import styles from "./ArrivalCue.module.css";

/**
 * Class names for a cart control that reacts when the bag arrives: a bump with a coral
 * ring, or a still ring under reduced motion. Add them to the control's own classes.
 */
export function useBagArrivalCue(): string {
  const [cue, setCue] = useState<ArrivalCue["kind"] | null>(null);

  useEffect(() => {
    let timer: number | undefined;
    let frame: number | undefined;
    const unsubscribe = subscribeBagArrived(() => {
      const next = arrivalCue(prefersReducedMotion());
      // Clear first, then set on the next frame, so a second arrival restarts the cue.
      setCue(null);
      window.clearTimeout(timer);
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        setCue(next.kind);
        timer = window.setTimeout(() => setCue(null), next.durationMs);
      });
    });
    return () => {
      window.clearTimeout(timer);
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      unsubscribe();
    };
  }, []);

  return styles.target + (cue ? " " + styles[cue] : "");
}
