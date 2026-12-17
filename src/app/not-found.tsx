import type { Metadata } from "next";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { Wordmark } from "@/components/layout/Wordmark";
import { messages } from "@/messages";
import NotFoundPanel from "./NotFoundPanel";
import styles from "./not-found.module.css";

export const metadata: Metadata = { title: messages.errors.notFoundTitle };

export default function NotFound() {
  return (
    <main id="main" className={styles.page}>
      <div className={styles.header}>
        <Link
          href="/"
          prefetch={false}
          className={styles.brand}
          aria-label={messages.brand.homeLabel}
        >
          <Wordmark reversed />
        </Link>
        <Link href="/order-access" prefetch={false} className={styles.track}>
          {messages.errors.trackOrder}
        </Link>
        <Link href="/help" prefetch={false} className={styles.help}>
          {messages.nav.help}
          <ArrowUpRight size={17} aria-hidden="true" />
        </Link>
      </div>

      <NotFoundPanel />
    </main>
  );
}
