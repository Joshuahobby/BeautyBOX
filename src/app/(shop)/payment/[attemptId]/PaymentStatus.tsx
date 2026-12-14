"use client";
import { useMobile } from "@/components/pwa/context";
import { fingerprint, recover, stopRecovery } from "@/pwa/payment";
import { OrderAlerts } from "@/components/pwa/OrderAlerts";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Money } from "@/components/ui/Money";
import { Notice } from "@/components/ui/Notice";
import { api, ApiError } from "@/lib/api-client";
import { useCart } from "@/components/cart/CartProvider";
import type { PaymentAttempt } from "@/lib/types";
import { runViewTransition } from "@/lib/view-transition";
import { format, messages } from "@/messages";
import styles from "./payment.module.css";

const DELAYED_AFTER_MS = 60_000;

/**
 * U10 / U10U / U11 / DR-089. Maps Checkout.dc.html's waiting state onto /payment/[attemptId].
 * Shows only what the server has verified. A delay is never shown as a failure, there is
 * no countdown, and no unverified button ever marks an order paid (DR-013, FSD PAY-07).
 */
export function PaymentStatus({ attemptId }: { attemptId: string }) {
  const router = useRouter();
  const {
    config: { pwaRecovery },
  } = useMobile();
  const { refresh: refreshCart } = useCart();
  const [attempt, setAttempt] = useState<PaymentAttempt | null>(null);
  const [ageMs, setAgeMs] = useState(0);
  const [error, setError] = useState<"notFound" | "network" | null>(null);
  const [checking, setChecking] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const timer = useRef<number | null>(null);
  const lastState = useRef<string | null>(null);
  const checkLock = useRef(false);

  const check = useCallback(async () => {
    if (checkLock.current) return null;
    checkLock.current = true;
    setChecking(true);
    try {
      const next = await api<PaymentAttempt>(`/payments/${attemptId}`);
      setAttempt(next);
      if (
        pwaRecovery &&
        (next.state === "FAILED" || next.state === "SUCCEEDED")
      ) {
        const digest = fingerprint();
        if (digest)
          void recover(digest)
            .then((value) => {
              if (value.attemptId === next.id) stopRecovery(digest);
            })
            .catch(() => {});
      }
      setAgeMs(Date.now() - new Date(next.createdAt).getTime());
      setError(null);
      if (lastState.current && lastState.current !== next.state) {
        setAnnouncement(
          format(messages.payment.statusUpdated, {
            status: next.state.toLowerCase(),
          }),
        );
      }
      lastState.current = next.state;
      if (next.state === "SUCCEEDED") {
        await refreshCart(); // the paid cart was replaced by a fresh one on the server
        runViewTransition(() => {
          router.replace(`/orders/${next.orderId}`);
        });
      }
      return next;
    } catch (e) {
      setError(e instanceof ApiError && e.status === 404 ? "notFound" : "network");
      return null;
    } finally {
      checkLock.current = false;
      setChecking(false);
    }
  }, [attemptId, router, refreshCart, pwaRecovery]);

  useEffect(() => {
    let cancelled = false;
    const loop = async () => {
      const next = await check();
      if (cancelled) return;
      const unresolved =
        !next || next.state === "CREATED" || next.state === "PENDING";
      if (unresolved && document.visibilityState === "visible") {
        timer.current = window.setTimeout(
          loop,
          Math.max(3, next?.nextCheckAfterSeconds ?? 5) * 1000,
        );
      }
    };
    void loop();
    const onVisible = () => {
      if (document.visibilityState === "visible" && timer.current === null)
        void loop();
    };
    const onHidden = () => {
      if (document.visibilityState === "hidden" && timer.current !== null) {
        window.clearTimeout(timer.current);
        timer.current = null;
      }
    };
    const reconnect = () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = null;
      void loop();
    };
    if (pwaRecovery) window.addEventListener("online", reconnect);
    document.addEventListener("visibilitychange", onVisible);
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      cancelled = true;
      window.removeEventListener("online", reconnect);
      if (timer.current !== null) window.clearTimeout(timer.current);
      document.removeEventListener("visibilitychange", onVisible);
      document.removeEventListener("visibilitychange", onHidden);
    };
  }, [check, pwaRecovery]);

  if (error === "notFound") {
    return (
      <div className="stack-4">
        <h1 className="page-title">{messages.order.accessUnavailableTitle}</h1>
        <Notice
          tone="warning"
          title={messages.order.accessUnavailableTitle}
          actions={
            <ButtonLink href="/help" variant="secondary">
              {messages.checkout.contactSupport}
            </ButtonLink>
          }
        >
          <p>{messages.order.accessUnavailableBody}</p>
        </Notice>
      </div>
    );
  }

  if (!attempt) {
    return (
      <div className="stack-3">
        <h1 className="page-title">{messages.payment.pendingTitle}</h1>
        <p role="status" className="muted">
          {error === "network" ? messages.errors.network : messages.a11y.loading}
        </p>
      </div>
    );
  }

  const unresolved = attempt.state === "CREATED" || attempt.state === "PENDING";
  const delayed =
    unresolved && (ageMs > DELAYED_AFTER_MS || attempt.verificationFlag !== null);
  const methodName = messages.methods[attempt.method];
  const methodLine = format(messages.payment.amountWithMethod, {
    method: methodName,
    phone: attempt.payerPhoneMasked,
  });

  const badgeTone =
    attempt.state === "SUCCEEDED"
      ? styles.badgeSuccess
      : attempt.state === "FAILED"
        ? styles.badgeDanger
        : styles.badgePending;

  const badgeLabel =
    attempt.state === "SUCCEEDED"
      ? "Payment received"
      : attempt.state === "FAILED"
        ? "Payment not completed"
        : delayed
          ? "Still checking"
          : "Payment pending";

  const heading =
    attempt.state === "FAILED"
      ? messages.payment.failedTitle
      : attempt.state === "SUCCEEDED"
        ? messages.payment.confirmedTitle
        : delayed
          ? messages.payment.delayedTitle
          : messages.payment.pendingTitle;

  return (
    <div className={styles.card}>
      <span className={styles.badge + " " + badgeTone}>{badgeLabel}</span>

      <h1 className={styles.title}>{heading}</h1>
      {unresolved ? <OrderAlerts orderId={attempt.orderId} /> : null}

      {attempt.state === "FAILED" ? (
        <Notice tone="danger" title={messages.payment.failedTitle}>
          <p>{messages.payment.failedBody}</p>
          <p>{messages.payment.failedRecheck}</p>
        </Notice>
      ) : attempt.state === "SUCCEEDED" ? (
        <p role="status" className={styles.sub}>
          Opening your order…
        </p>
      ) : delayed ? (
        <Notice tone="warning" title={messages.payment.unresolvedTitle}>
          <p>{messages.payment.unresolvedBody}</p>
          <p>{messages.payment.notDispatched}</p>
        </Notice>
      ) : (
        <div className={styles.promptBlock}>
          <h2 className={styles.phoneHeading}>
            Check {attempt.payerPhoneMasked}
          </h2>
          <p className={styles.sub}>
            We sent a <strong>{methodName}</strong> payment prompt for{" "}
            <strong className="tabular">
              <Money amount={attempt.amountRwf} />
            </strong>
            . {messages.payment.pendingBody}
          </p>
        </div>
      )}

      <dl className={styles.detailBox}>
        <div className={styles.detailRow}>
          <dt>{messages.checkout.total}</dt>
          <dd className="tabular u-w-700">
            <Money amount={attempt.amountRwf} />
          </dd>
        </div>
        <div className={styles.detailRow}>
          <dt>{messages.checkout.payingPhone}</dt>
          <dd>{methodLine}</dd>
        </div>
        <div className={styles.detailRow}>
          <dt>Order reference</dt>
          <dd className="tabular">
            {format(messages.payment.orderReference, {
              reference: attempt.orderReference,
            })}
          </dd>
        </div>
      </dl>

      {unresolved ? (
        <div className={styles.actionsStack}>
          <p className={styles.warningNote}>{messages.payment.doNotPayAgain}</p>
          <Button
            full
            onClick={() => void check()}
            busy={checking}
            busyLabel={messages.payment.checking}
          >
            I approved the prompt — check status
          </Button>
          <p className={styles.helpRow}>
            <Link href="/help" className={styles.helpLink}>
              {messages.payment.getHelp}
            </Link>
          </p>
        </div>
      ) : null}

      {attempt.state === "FAILED" ? (
        <div className={styles.actionsStack}>
          <ButtonLink href="/checkout" full>
            {messages.payment.reviewAndRetry}
          </ButtonLink>
          <ButtonLink href="/cart" variant="secondary" full>
            {messages.payment.returnToCart}
          </ButtonLink>
        </div>
      ) : null}

      <p className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </p>
    </div>
  );
}
