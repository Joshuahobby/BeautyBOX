import Link from "next/link";
import { ArrowRight } from "lucide-react";
import digits from "@/design/not-found/404.webp";
import compact from "@/design/not-found/compact.webp";
import lipstick from "@/design/not-found/lipstick.webp";
import { messages } from "@/messages";
import { Sparkles } from "./Sparkles";
import styles from "./not-found.module.css";

// Matched routes can stream their own header and main before calling notFound().
// Only an unmatched address needs the standalone shell in app/not-found.tsx.
export default function NotFoundPanel() {
  const copy = messages.errors;
  return (
    <div className={styles.panel}>
      <div className={styles.content}>
        <div className={styles.scene}>
          {/* React otherwise preloads the boundary's images on successful shop pages too. */}
          <img
            className={styles.lipstick}
            src={lipstick.src}
            width={lipstick.width}
            height={lipstick.height}
            alt=""
            draggable={false}
            loading="lazy"
          />
          <img
            className={styles.digits}
            src={digits.src}
            width={digits.width}
            height={digits.height}
            alt="404"
            draggable={false}
            loading="lazy"
            crossOrigin="anonymous"
          />
          <span className={styles.shine} aria-hidden="true" />
          <img
            className={styles.compact}
            src={compact.src}
            width={compact.width}
            height={compact.height}
            alt=""
            draggable={false}
            loading="lazy"
          />
        </div>
        <h1>{copy.notFoundTitle}</h1>
        <p>{copy.notFoundBody}</p>
        <div className={styles.links}>
          <Link href="/" prefetch={false}>
            {copy.backHome}
            <ArrowRight size={19} aria-hidden="true" />
          </Link>
          <Link href="/shop" prefetch={false}>
            {messages.home.shopProducts}
            <ArrowRight size={19} aria-hidden="true" />
          </Link>
        </div>
      </div>
      <Sparkles label={copy.holdToSparkle} />
    </div>
  );
}
