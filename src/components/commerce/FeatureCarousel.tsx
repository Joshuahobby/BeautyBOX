"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Pause, Play } from "lucide-react";
import { format, messages } from "@/messages";
import styles from "./FeatureCarousel.module.css";
import { responsiveImage } from "@/lib/responsive-image";

const SLIDE_MS = 8000;

const features = [
  {
    emphasis: "Beauty,",
    title: "for every day.",
    body: "Skincare, makeup and personal care from BeautyBOX's shop in Kigali.",
    link: "/shop",
    cta: "Shop the collection",
    image: "everyday-beauty",
    alt: "Beauty campaign portrait with natural coiled hair and warm sunlight",
    tone: "rose",
  },
  {
    emphasis: "A little colour,",
    title: "all your own.",
    body: "Find the finishing touches that feel like you.",
    link: "/shop?category=makeup",
    cta: "Explore makeup",
    image: "lip-hue",
    alt: "Illustrative lip colour on a warm pink background",
    tone: "lilac",
  },
  {
    emphasis: "Small rituals,",
    title: "good mornings.",
    body: "Make space for your everyday skincare routine.",
    link: "/shop?category=skincare",
    cta: "Find your skincare",
    image: "green-ritual",
    alt: "An emerald skincare jar and botanical leaves",
    tone: "mint",
  },
] as const;

/**
 * Hero slideshow (DR-066). It moves on every 8 seconds, but never while the pointer is
 * over it, while keyboard focus is inside it, while the tab is hidden, or after the
 * shopper presses Pause. It does not start on its own when the device asks for reduced
 * motion. Slides change with a short cross-fade; phones can swipe; every slide and its
 * button work without the timer.
 */
export function FeatureCarousel() {
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(true);
  const hovering = useRef(false);
  const keyboardFocus = useRef(false);
  const touch = useRef<{ x: number; y: number } | null>(null);
  const [tick, setTick] = useState(0);
  const feature = features[index]!;

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      // Deferred so the state change happens after the first commit.
      void Promise.resolve().then(() => setPlaying(false));
    }
  }, []);

  useEffect(() => {
    if (!playing) return;
    const id = window.setInterval(() => {
      if (hovering.current || keyboardFocus.current || document.hidden) return;
      setIndex((i) => (i + 1) % features.length);
    }, SLIDE_MS);
    return () => window.clearInterval(id);
  }, [playing, tick]);

  // Choosing a slide restarts the full 8 seconds.
  const go = (i: number) => {
    setIndex((i + features.length) % features.length);
    setTick((t) => t + 1);
  };

  return (
    <div
      className={styles.hero + " " + styles[feature.tone]}
      role="region"
      aria-roledescription="carousel"
      aria-label="BeautyBOX featured collections"
      onMouseEnter={() => (hovering.current = true)}
      onMouseLeave={() => (hovering.current = false)}
      onFocus={(event) => {
        keyboardFocus.current = (event.target as HTMLElement).matches(
          ":focus-visible",
        );
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          keyboardFocus.current = false;
      }}
      onTouchStart={(event) => {
        const t = event.touches[0];
        if (t) touch.current = { x: t.clientX, y: t.clientY };
      }}
      onTouchEnd={(event) => {
        const start = touch.current;
        const t = event.changedTouches[0];
        touch.current = null;
        if (!start || !t) return;
        const dx = t.clientX - start.x;
        const dy = t.clientY - start.y;
        if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.5)
          go(index + (dx < 0 ? 1 : -1));
      }}
    >
      <div
        key={index}
        className={styles.copy}
        aria-live={playing ? "off" : "polite"}
      >
        <h1>
          <span className={styles.band}>{feature.emphasis}</span>
          <br />
          <span>{feature.title}</span>
        </h1>
        <p className={styles.body}>{feature.body}</p>
        <Link className={styles.cta} href={feature.link}>
          {feature.cta}
          <ArrowUpRight size={18} aria-hidden="true" />
        </Link>
      </div>
      <div className={styles.art}>
        {features.map((item, i) => (
          <img
            key={item.image + i}
            className={styles.photo}
            data-active={i === index || undefined}
            src={"/images/editorial/" + item.image + ".webp"}
            alt={i === index ? item.alt : ""}
            aria-hidden={i === index ? undefined : true}
            width={800}
            height={800}
            {...responsiveImage(
              `/images/editorial/${item.image}.webp`,
              "(max-width: 640px) 42vw, (max-width: 900px) 50vw, 420px",
            )}
            loading={i === 0 ? "eager" : "lazy"}
            fetchPriority={i === 0 ? "high" : "auto"}
          />
        ))}
      </div>
      <div className={styles.controls}>
        {features.map((item, i) => (
          <button
            key={item.emphasis}
            type="button"
            aria-label={format(messages.store.showSlide, { n: i + 1 })}
            aria-pressed={index === i}
            className={styles.dot}
            onClick={() => go(i)}
          >
            <span />
          </button>
        ))}
        <button
          type="button"
          className={styles.pause}
          aria-label={playing ? messages.store.pause : messages.store.play}
          onClick={() => setPlaying((p) => !p)}
        >
          {playing ? (
            <Pause size={14} aria-hidden="true" />
          ) : (
            <Play size={14} aria-hidden="true" />
          )}
        </button>
      </div>
    </div>
  );
}
