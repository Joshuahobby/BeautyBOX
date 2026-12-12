"use client";

import { useEffect, type RefObject } from "react";

// One small scroll-progress utility shared by the About story's chapters. It writes a
// 0-1 progress value to the element as the CSS variable --p, once per animation frame,
// and never re-renders React. Each chapter's CSS turns --p into transforms.
//
// Motion is opt-in: the element gets data-live only while motion is allowed, and every
// moving rule in about.module.css is scoped to [data-live]. Reduced motion, a narrow
// screen where the chapter opts out, or no JavaScript all leave the static composition.

const REDUCE = "(prefers-reduced-motion: reduce)";

/** Bottom edge of the sticky shop header, so pinned stages start below it. */
export function headerBottom(): number {
  const header = document.querySelector("body header");
  return header
    ? Math.max(0, Math.round(header.getBoundingClientRect().bottom))
    : 0;
}

export type ProgressMode =
  /** Natural-flow element near the top of the page: 0 at rest, 1 once it has scrolled away. */
  | "exit"
  /** Tall element with a sticky stage: 0 when its top meets the header, 1 when its bottom meets the viewport bottom. */
  | "pinned"
  /** Natural-flow element further down: 0 as its top enters, 1 once it is well into view. */
  | "enter";

type Options = {
  mode: ProgressMode;
  /** A media query; when it does not match, the chapter uses `narrowMode`, or no motion when that is not set. */
  media?: string;
  narrowMode?: ProgressMode;
};

export function progressFor(
  el: HTMLElement,
  mode: ProgressMode,
  stick: number,
): number {
  const r = el.getBoundingClientRect();
  const vh = window.innerHeight;
  let p: number;
  if (mode === "pinned")
    p = (stick - r.top) / Math.max(1, r.height - (vh - stick));
  else if (mode === "exit")
    p = window.scrollY / Math.max(1, r.bottom + window.scrollY - stick);
  else p = (vh - r.top) / Math.max(1, vh * 0.8);
  return Math.min(1, Math.max(0, p));
}

export function useScrollProgress(
  ref: RefObject<HTMLElement | null>,
  { mode, media, narrowMode }: Options,
) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const reduce = window.matchMedia(REDUCE);
    const wide = media ? window.matchMedia(media) : null;
    let frame = 0;

    const write = () => {
      frame = 0;
      const active = wide && !wide.matches ? narrowMode : mode;
      if (reduce.matches || !active) {
        delete el.dataset.live;
        el.style.removeProperty("--p");
        return;
      }
      const stick = headerBottom();
      el.dataset.live = active;
      el.style.setProperty("--stick", stick + "px");
      el.style.setProperty("--p", progressFor(el, active, stick).toFixed(4));
    };
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(write);
    };

    write();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    reduce.addEventListener("change", schedule);
    wide?.addEventListener("change", schedule);
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      reduce.removeEventListener("change", schedule);
      wide?.removeEventListener("change", schedule);
      delete el.dataset.live;
      el.style.removeProperty("--p");
    };
  }, [ref, mode, media, narrowMode]);
}

/** Lerped pointer position (-1 to 1 on each axis) written as --mx and --my, on fine
 * pointers only and never under reduced motion. Pauses when the element is off screen. */
export function usePointerDepth(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fine = window.matchMedia("(hover: hover) and (pointer: fine)");
    const reduce = window.matchMedia(REDUCE);
    let tx = 0,
      ty = 0,
      x = 0,
      y = 0,
      frame = 0,
      onScreen = true;

    const tick = () => {
      frame = 0;
      x += (tx - x) * 0.08;
      y += (ty - y) * 0.08;
      el.style.setProperty("--mx", x.toFixed(4));
      el.style.setProperty("--my", y.toFixed(4));
      if (Math.abs(tx - x) > 0.001 || Math.abs(ty - y) > 0.001)
        frame = window.requestAnimationFrame(tick);
    };
    const move = (e: PointerEvent) => {
      if (!fine.matches || reduce.matches || !onScreen) return;
      const r = el.getBoundingClientRect();
      tx = Math.max(-1, Math.min(1, ((e.clientX - r.left) / r.width) * 2 - 1));
      ty = Math.max(-1, Math.min(1, ((e.clientY - r.top) / r.height) * 2 - 1));
      if (!frame) frame = window.requestAnimationFrame(tick);
    };
    const leave = () => {
      tx = 0;
      ty = 0;
      if (!frame) frame = window.requestAnimationFrame(tick);
    };
    const io = new IntersectionObserver(([entry]) => {
      onScreen = Boolean(entry?.isIntersecting);
      if (!onScreen) leave();
    });
    io.observe(el);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerleave", leave);
    return () => {
      io.disconnect();
      if (frame) window.cancelAnimationFrame(frame);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerleave", leave);
      el.style.removeProperty("--mx");
      el.style.removeProperty("--my");
    };
  }, [ref]);
}
