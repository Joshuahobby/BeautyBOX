"use client";

import { useEffect, useRef, type ReactNode } from "react";
import styles from "./Account.module.css";

/**
 * What a press has done, in place of the control that was pressed. It takes the focus when it appears, so
 * that it is seen and heard and the focus is not lost with the control. Give it a new `key` for a new
 * outcome.
 */
export function Outcome({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <div ref={ref} tabIndex={-1} className={styles.outcome}>
      {children}
    </div>
  );
}
