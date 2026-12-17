"use client";

import { useEffect, useRef } from "react";
import styles from "./not-found.module.css";

// The root not-found boundary travels with every route. Only load the effect
// when this control actually mounts on a missing page.
export function Sparkles({ label }: { label: string }) {
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const trigger = button.current;
    const scene = trigger
      ?.closest(`.${styles.panel}`)
      ?.querySelector<HTMLElement>(`.${styles.scene}`);
    if (!trigger || !scene || !trigger.animate) return;

    const motion = matchMedia("(prefers-reduced-motion: no-preference)");
    let detach: (() => void) | undefined;
    let disposed = false;
    const sync = async () => {
      detach?.();
      detach = undefined;
      if (!motion.matches) return;
      // Keep the static recovery links usable even if the optional chunk is offline.
      const effect = await import("./sparkle-burst").catch(() => null);
      if (effect && motion.matches && !disposed && !detach) {
        detach = effect.attachSparkles(trigger, scene);
      }
    };
    void sync();
    motion.addEventListener("change", sync);
    return () => {
      disposed = true;
      motion.removeEventListener("change", sync);
      detach?.();
    };
  }, []);

  return (
    <div className={styles.footer}>
      <button ref={button} type="button" className={styles.trigger} hidden>
        <svg viewBox="0 0 44 44" fill="none" aria-hidden="true">
          <circle cx="22" cy="22" r="21" stroke="currentColor" opacity=".36" />
          <circle
            className={styles.progress}
            cx="22"
            cy="22"
            r="21"
            stroke="currentColor"
            pathLength="1"
            transform="rotate(-90 22 22)"
          />
          <path
            fill="currentColor"
            d="M21 10c1 9 2 11 10 12-8 1-9 3-10 12-1-9-2-11-10-12 8-1 9-3 10-12Zm9 0c.5 3.8 1.2 4.5 5 5-3.8.5-4.5 1.2-5 5-.5-3.8-1.2-4.5-5-5 3.8-.5 4.5-1.2 5-5Z"
          />
        </svg>
        {label}
      </button>
    </div>
  );
}
