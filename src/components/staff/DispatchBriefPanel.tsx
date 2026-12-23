"use client";

import { useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { api, ApiError } from "@/lib/api-client";
import type { DispatchBrief } from "@/modules/fulfillment/stops";
import { pickupCodeDisplay, pickupCodeNotice, TRIP_STATE_LABEL } from "./marketplace-labels";
import { announceStaff } from "./StaffAnnouncer";
import { StatusPill } from "./StatusPill";
import styles from "./Staff.module.css";
import local from "./Marketplace.module.css";

// The dispatch brief Operations sends the rider (contract getOrderDispatchBrief, CC-54). It holds
// live rider pickup codes, so it is never part of the page the server renders: it is fetched only
// when a staff member asks for it, kept in this component's memory, and dropped when they hide it,
// leave the page, or the order changes (the parent remounts this component on a new order version).
// Nothing here is logged or stored.

export function DispatchBriefPanel({ orderId, orderReference, choicePending }: { orderId: string; orderReference: string; choicePending: boolean }) {
  const [brief, setBrief] = useState<DispatchBrief | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  // Incremented on every load and on hide, so a slow answer never brings back a hidden brief.
  const run = useRef(0);

  async function load() {
    const mine = ++run.current;
    setBusy(true);
    setError(null);
    setCopy("idle");
    try {
      const loaded = await api<DispatchBrief>(`/staff/orders/${orderId}/dispatch-brief`);
      if (run.current !== mine) return;
      setBrief(loaded);
      announceStaff(`Dispatch brief for order ${orderReference} loaded.`);
    } catch (cause) {
      if (run.current !== mine) return;
      setBrief(null);
      setError(cause instanceof ApiError ? cause.message : "Something went wrong. Please try again.");
    } finally {
      if (run.current === mine) setBusy(false);
    }
  }

  function hide() {
    run.current++;
    setBrief(null);
    setBusy(false);
    setCopy("idle");
    announceStaff("Dispatch brief hidden.");
  }

  async function copyBrief() {
    if (!brief) return;
    try {
      await navigator.clipboard.writeText(brief.text);
      setCopy("copied");
      announceStaff("Rider brief copied.");
    } catch {
      // No clipboard access (an older browser, or permission refused): the text is shown to copy by hand.
      setCopy("failed");
    }
  }

  return (
    <div className={styles.stack}>
      <h3 className={local.subTitle} id="dispatch-brief-title">
        Dispatch brief
      </h3>
      {brief ? null : (
        <p className={local.hint}>Where the rider collects, the rider pickup codes and where to deliver. The codes are fetched only when you load the brief.</p>
      )}
      <div className={local.actions}>
        <Button variant={brief ? "secondary" : "primary"} busy={busy} busyLabel="Loading the brief" onClick={() => void load()}>
          {brief ? "Reload dispatch brief" : "Load dispatch brief"}
        </Button>
        {brief ? (
          <>
            <Button variant="primary" onClick={() => void copyBrief()}>
              Copy rider brief
            </Button>
            <Button variant="quiet" onClick={hide}>
              Hide brief
            </Button>
          </>
        ) : null}
      </div>
      {error ? <Notice tone="danger" title={error} role="alert" /> : null}
      {brief ? (
        <section className={local.brief} aria-labelledby="dispatch-brief-title">
          <Notice tone="warning" title="This brief shows live rider pickup codes">
            <p>Send it only to the rider assigned to the trip. Hide it when you are done.</p>
          </Notice>
          {copy === "copied" ? <Notice tone="success" title="Rider brief copied. Paste it into your message to the rider." role="status" /> : null}
          {copy === "failed" ? (
            <div className={styles.stack}>
              <Notice tone="warning" title="The brief could not be copied for you" role="status">
                <p>Select the text below and copy it yourself.</p>
              </Notice>
              <label className="label-text" htmlFor="dispatch-brief-text">
                Rider brief
              </label>
              <textarea id="dispatch-brief-text" className={local.briefText} readOnly rows={10} value={brief.text} onFocus={(event) => event.currentTarget.select()} />
            </div>
          ) : null}
          {brief.trips.length === 0 ? <p className={local.hint}>Every trip of this order is delivered. There is nothing left to dispatch.</p> : null}
          {brief.trips.map((trip) => (
            <div key={trip.fulfillmentId} className={styles.stack}>
              <div className={local.tripHead}>
                <h4 className={local.subTitle}>Trip {trip.sequence}</h4>
                <StatusPill>{TRIP_STATE_LABEL[trip.state] ?? trip.state}</StatusPill>
                {trip.heldAtHub ? <StatusPill tone="warn">Held at hub</StatusPill> : null}
              </div>
              <p className={local.hint}>Rider: {trip.riderReference ?? "not assigned yet"}</p>
              <ol className={local.briefStops}>
                {trip.stops.map((stop, index) => {
                  const code = stop.pickupCode ? pickupCodeDisplay(stop.pickupCode.spaced) : null;
                  const notice = pickupCodeNotice({ sellerType: stop.sellerType, state: stop.state, pickupCodeLocked: stop.pickupCodeLocked, hasCode: code !== null }, choicePending);
                  return (
                    <li key={stop.stopId} className={local.briefStop}>
                      <p>
                        <strong>
                          Pickup {index + 1}: {stop.shopName}
                        </strong>
                      </p>
                      <p className={local.reference}>Shop order {stop.vendorOrderReference}</p>
                      {stop.pickup ? (
                        <p>
                          {stop.pickup.label}, {stop.pickup.addressText} ·{" "}
                          <a className={local.target} href={stop.pickup.mapUrl} target="_blank" rel="noopener noreferrer">
                            Open in Google Maps<span className="visually-hidden"> (opens in a new tab)</span>
                          </a>
                        </p>
                      ) : (
                        <p className={local.hint}>No pickup address on record. Ask the shop where to collect.</p>
                      )}
                      {code ? (
                        <>
                          <p className="label-text">Rider pickup code</p>
                          <span className={local.code} role="img" aria-label={code.ariaLabel}>
                            {code.spaced}
                          </span>
                          <p className={local.hint}>The rider says this code at the shop counter.</p>
                        </>
                      ) : notice ? (
                        <div className={local.pills}>
                          <StatusPill tone={notice === "Already collected" ? "ok" : notice === "No code needed" ? "plain" : "warn"} icon={notice === "Code locked" ? "locked" : undefined}>
                            {notice}
                          </StatusPill>
                        </div>
                      ) : null}
                      {notice === "Code locked" ? <p className={local.hint}>Too many wrong codes were entered. Confirm this pickup yourself with Confirm pickup override.</p> : null}
                    </li>
                  );
                })}
              </ol>
            </div>
          ))}
          {brief.recipient ? (
            <div className={local.briefStop}>
              <p>
                <strong>Deliver to: {brief.recipient.name}</strong>
              </p>
              <p>
                <a className={local.target} href={`tel:${brief.recipient.phone}`} aria-label={`Call ${brief.recipient.name} on ${brief.recipient.phone}`}>
                  {brief.recipient.phone}
                </a>
              </p>
              {brief.recipient.landmark ? <p>Landmark: {brief.recipient.landmark}</p> : null}
              {brief.recipient.instructions ? <p>Note: {brief.recipient.instructions}</p> : null}
              <p>
                <a className={local.target} href={brief.recipient.mapUrl} target="_blank" rel="noopener noreferrer">
                  Open delivery pin in Google Maps<span className="visually-hidden"> (opens in a new tab)</span>
                </a>
              </p>
            </div>
          ) : (
            <p className={local.hint}>The recipient&apos;s contact details are hidden for your role, so they are not in this brief.</p>
          )}
        </section>
      ) : null}
    </div>
  );
}
