"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { AlertDialog } from "radix-ui";
import { ContactShop } from "@/components/account/AccountError";
import { ProgressPill } from "@/components/shop/ShopBits";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { api, ApiError, isDefiniteRejection, newIdempotencyKey } from "@/lib/api-client";
import { formatKigaliDateTime } from "@/messages";
import type { RefundNews, ReturnOptions, ReturnRequestView } from "@/modules/returns/requests";
import { estimateText, reasonText, requestPill, requestText, RETURN_COPY as copy, type AskNotice } from "./return-copy";
import { ReturnRequestDialog } from "./ReturnRequestDialog";
import order from "./order.module.css";
import styles from "./Returns.module.css";

const isOpen = (request: ReturnRequestView) => request.state === "REQUESTED" || request.state === "APPROVED";

/** Called just before the page is read again, with what was done, if anything was. */
type Reread = (done: string | null) => void;

/** Until a part of it has been recorded (requests.ts), after a question. */
function CancelRequest({ request, onReread }: { request: ReturnRequestView; onReread: Reread }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const key = useRef<string | null>(null);
  // Refused, or no answer came: the request may not be what this page shows, and is read again when the question closes.
  const stale = useRef(false);

  async function cancel() {
    if (busy) return;
    setBusy(true);
    setError(null);
    key.current ??= newIdempotencyKey();
    try {
      await api(`/orders/${request.orderId}/return-requests/${request.id}/cancel`, { method: "POST", idempotencyKey: key.current });
      setOpen(false);
      onReread(copy.cancelled);
      router.refresh();
    } catch (e) {
      if (isDefiniteRejection(e)) key.current = null;
      stale.current = true;
      setError(e instanceof ApiError ? e.message : "Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  function changeOpen(next: boolean) {
    if (busy) return;
    setOpen(next);
    setError(null);
    if (stale.current) {
      onReread(null);
      router.refresh();
    }
    stale.current = false;
  }

  return (
    <AlertDialog.Root open={open} onOpenChange={changeOpen}>
      <div>
        <AlertDialog.Trigger asChild>
          <Button variant="secondary">Cancel request</Button>
        </AlertDialog.Trigger>
      </div>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className={order.dialogOverlay} />
        <AlertDialog.Content className={order.dialog}>
          <AlertDialog.Title className="section-title">Cancel this return request?</AlertDialog.Title>
          <AlertDialog.Description>You keep the items, and we do not collect them.</AlertDialog.Description>
          {error ? <Notice tone="danger" title={error} role="alert" /> : null}
          <div className={order.actions}>
            <AlertDialog.Cancel asChild>
              <Button variant="secondary" disabled={busy}>Keep the request</Button>
            </AlertDialog.Cancel>
            <Button busy={busy} onClick={() => void cancel()}>Cancel request</Button>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

function Request({ request, refund, onReread }: { request: ReturnRequestView; refund?: RefundNews; onReread: Reread }) {
  const text = requestText(request.state, refund);
  const estimate = request.estimate && estimateText(request.estimate);
  return (
    <li className={order.trip}>
      <div className={order.tripHead} data-request>
        <h3 className={order.tripTitle}>{reasonText(request.reason)}</h3>
        <ProgressPill status={requestPill(request)} />
      </div>
      <ul className={styles.items}>
        {request.lines.map((line) => (
          <li key={line.orderLineId}>
            {line.quantity} × {[line.title, ...Object.values(line.attributes)].join(", ")}
            {line.recordedQuantity > 0 ? <span className={styles.meta}> · {line.recordedQuantity} received</span> : null}
          </li>
        ))}
      </ul>
      {request.details ? <p className={styles.words}>{request.details}</p> : null}
      {text ? <p className={styles.words}>{text}</p> : null}
      {request.staffMessage ? (
        <div className={styles.message}>
          <strong className={styles.meta}>Message from BeautyBOX</strong>
          <p className={styles.words}>{request.staffMessage}</p>
        </div>
      ) : null}
      {estimate ? (
        <div>
          <p className={styles.estimate + " tabular"}>{estimate}</p>
          <p className={styles.intro}>{copy.confirmLater}</p>
        </div>
      ) : null}
      <p className={order.tripTime + " tabular"}>Asked {formatKigaliDateTime(request.createdAt)}</p>
      {isOpen(request) && request.lines.every((line) => line.recordedQuantity === 0) ? <CancelRequest request={request} onReread={onReread} /> : null}
    </li>
  );
}

/**
 * The order's returns, for whoever can open the order (Phase 2 M4b, DR-203). The page sends it only while return
 * requests are on, or when this order has had a request.
 */
export function ReturnRequests({ options, notice, refunds, reference }: { options: ReturnOptions; notice: AskNotice; refunds: Record<string, RefundNews>; reference: string }) {
  const heading = useRef<HTMLHeadingElement>(null);
  // The question window stays while it is open, also when the page behind it finds nothing left to ask for.
  const [asking, setAsking] = useState(false);
  // The page is being read again, which may take away the button that has the focus. Only then is it said what was done.
  const rereading = useRef<{ done: string | null } | null>(null);
  const closedForGood = useRef(false);
  const [said, setSaid] = useState<{ text: string; turn: number }>({ text: "", turn: 0 });
  const canAsk = notice === "ASK";

  const reread: Reread = (done) => { rereading.current = { done }; };

  useEffect(() => {
    if (!rereading.current) return;
    const { done } = rereading.current;
    rereading.current = null;
    if (done) setSaid(({ turn }) => ({ text: done, turn: turn + 1 }));
    if (!document.activeElement || document.activeElement === document.body) heading.current?.focus();
  }, [options]);

  useEffect(() => {
    if (closedForGood.current) heading.current?.focus();
    closedForGood.current = false;
  }, [asking]);

  function askingChanged(open: boolean) {
    // Its button is already gone from the page, so the window cannot give the focus back.
    closedForGood.current = !open && !canAsk;
    setAsking(open);
  }
  const askBy = options.askBy ? formatKigaliDateTime(options.askBy) : "";
  return (
    <section className={order.cardSection} aria-labelledby="returns-title">
      <h2 id="returns-title" ref={heading} tabIndex={-1} className={order.cardHeading}>{copy.title}</h2>
      <div role="status" className="visually-hidden">
        <span key={said.turn}>{said.text}</span>
      </div>
      {canAsk ? (
        <p className={styles.intro}>{copy.until(askBy)}</p>
      ) : notice === "LATE" ? (
        <p className={styles.intro}>
          {copy.late(askBy)} {copy.lateHelp}{" "}
          <Link href="/help" className={order.inlineHelpLink}>Open Help</Link>
        </p>
      ) : notice === "LIMIT" ? (
        <div>
          <p className={styles.intro}>{copy.limit(options.requests.length)}</p>
          <ContactShop about={`Hello BeautyBOX Kigali, I need help with a return for order ${reference}.`} />
        </div>
      ) : notice === "NOTHING_LEFT" ? (
        <p className={styles.intro}>{copy.nothingLeft}</p>
      ) : null}
      {canAsk || asking ? (
        <div>
          <ReturnRequestDialog options={options} canAsk={canAsk} onOpenChange={askingChanged} onReread={reread} />
        </div>
      ) : null}
      {options.requests.length > 0 ? (
        <ul className={order.trips} aria-label="Your return requests">
          {options.requests.map((request) => <Request key={request.id} request={request} refund={refunds[request.id]} onReread={reread} />)}
        </ul>
      ) : null}
    </section>
  );
}
