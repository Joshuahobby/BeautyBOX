"use client";

import { useEffectEvent, useLayoutEffect, useRef, useSyncExternalStore } from "react";

const never = () => () => {};

/**
 * Keeps what somebody typed into a field of the server's page before the page's code arrived, as happens on
 * a slow connection. React leaves such text on the screen without telling the form, which then sends its own
 * empty value, and wipes the text the next time it draws the field. This hands the text to the form's own
 * onChange, once, as soon as React has taken the field over. A field made in the browser is left alone.
 * Holds for inputs and empty text areas: for a text area with a non-empty server value, React resets the
 * element value during hydration before effects run.
 */
export function useEarlyTyping<T extends HTMLInputElement | HTMLTextAreaElement>(
  value: unknown,
  onChange: ((event: React.ChangeEvent<T>) => void) | undefined,
  existingRef?: React.RefObject<T | null>,
) {
  const ownRef = useRef<T>(null);
  const field = existingRef ?? ownRef;
  const takingOver = useSyncExternalStore(never, () => false, () => true);
  const handOver = useEffectEvent(() => {
    const el = field.current;
    // `value` is missing where the page itself keeps the text: there React changes nothing. A box's is its tick.
    if (!el || value === undefined || (typeof value === "boolean" ? (el as HTMLInputElement).checked === value : el.value === String(value ?? ""))) return;
    onChange?.({ target: el, currentTarget: el } as unknown as React.ChangeEvent<T>);
  });
  useLayoutEffect(() => {
    if (takingOver) handOver();
  }, [takingOver]);
  return field;
}
