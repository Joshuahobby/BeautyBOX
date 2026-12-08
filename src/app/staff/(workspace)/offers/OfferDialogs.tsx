"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Dialog } from "radix-ui";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextField } from "@/components/ui/TextField";
import { announceStaff } from "@/components/staff/StaffAnnouncer";
import { api, ApiError, isDefiniteRejection, newIdempotencyKey } from "@/lib/api-client";
import { offerUnitPrice } from "@/lib/offer-price";
import { formatRwf } from "@/modules/shared/money";
import type { StaffOfferQueueItem } from "@/modules/catalog/offers";
import { describeWindowSpan, isoToKigaliInput, kigaliInputToIso } from "./offer-time";
import styles from "@/components/staff/Staff.module.css";

function formatPriceRange(minRwf: number, maxRwf: number): string {
  if (minRwf <= 0) return "No active price";
  return minRwf === maxRwf ? formatRwf(minRwf) : `${formatRwf(minRwf)} – ${formatRwf(maxRwf)}`;
}

/** Modal confirmation to end a scheduled or live offer immediately with idempotency recovery. */
export function EndOfferDialog({ offer }: { offer: StaffOfferQueueItem }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const intent = useRef<{ key: string; body: { expectedVersion: number; reason: string } } | null>(null);

  function handleOpenChange(next: boolean) {
    if (busy) return;
    setOpen(next);
    if (next && !uncertain) {
      setReason("");
      setFieldError(null);
      setError(null);
      setConflict(false);
      intent.current = null;
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || conflict) return;
    const trimmed = reason.trim();
    if (!intent.current && !trimmed) {
      setFieldError("Give a reason. It is recorded in the audit trail.");
      document.getElementById(`end-reason-${offer.id}`)?.focus();
      return;
    }
    setBusy(true);
    setFieldError(null);
    setError(null);
    setConflict(false);
    intent.current ??= {
      key: newIdempotencyKey(),
      body: { expectedVersion: offer.version, reason: trimmed },
    };
    const current = intent.current;
    try {
      await api(`/staff/offers/${offer.id}/end`, {
        method: "POST",
        idempotencyKey: current.key,
        body: current.body,
      });
      intent.current = null;
      setUncertain(false);
      setOpen(false);
      router.refresh();
      announceStaff(`Ended ${offer.productTitle} offer (${offer.campaign}).`);
      window.setTimeout(() => document.getElementById("main")?.focus(), 50);
    } catch (e) {
      const definitive = isDefiniteRejection(e);
      setUncertain(!definitive);
      if (definitive) intent.current = null;
      if (e instanceof ApiError) {
        setConflict(e.code === "VERSION_CONFLICT");
        setError(e.message);
        const reasonErr = e.fieldErrors.find((f) => f.field === "reason");
        if (reasonErr) setFieldError(reasonErr.message);
      } else {
        setError("The offer could not be ended. Try again.");
      }
    } finally {
      setBusy(false);
    }
  }

  const describedBy = `end-offer-desc-${offer.id}`;
  const priceLine =
    offer.regularMinRwf > 0
      ? `${offer.percentOff}% off · ${formatPriceRange(offer.regularMinRwf, offer.regularMaxRwf)} → ${formatPriceRange(offer.offerMinRwf, offer.offerMaxRwf)}`
      : `${offer.percentOff}% off`;

  return (
    <Dialog.Root open={open} onOpenChange={handleOpenChange}>
      <Dialog.Trigger asChild>
        <Button variant="secondary" className={styles.compactBtn} aria-label={`End now: ${offer.productTitle}`}>
          End now
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className={styles.dialogOverlay} />
        <Dialog.Content className={styles.dialog} aria-describedby={describedBy}>
          <Dialog.Title className="section-title">End offer now</Dialog.Title>
          <div id={describedBy} className={styles.stack}>
            <p>
              <strong>{offer.productTitle}</strong> · {offer.productBrand}
            </p>
            <p className="label-text muted">
              {offer.campaign} · {priceLine}
            </p>
            <p className="label-text muted">
              The regular price returns in the shop immediately. Orders already paid keep the price they paid.
            </p>
          </div>
          <form className={styles.formGrid} onSubmit={submit} noValidate>
            <TextField
              id={`end-reason-${offer.id}`}
              label={`Reason for ending ${offer.productTitle}`}
              help="Recorded in the audit trail."
              value={reason}
              maxLength={500}
              disabled={busy || uncertain || conflict}
              error={fieldError}
              onChange={(e) => {
                setReason(e.target.value);
                if (fieldError) setFieldError(null);
              }}
            />
            {uncertain ? (
              <Notice tone="warning" title="Outcome not confirmed" role="status">
                <p>Your reason is locked. Check the outcome with the same request before making another change.</p>
              </Notice>
            ) : null}
            {error ? (
              <Notice
                tone="danger"
                title={error}
                role="alert"
                actions={
                  conflict ? (
                    <Button
                      variant="secondary"
                      onClick={() => {
                        intent.current = null;
                        setUncertain(false);
                        setConflict(false);
                        setError(null);
                        setOpen(false);
                        router.refresh();
                      }}
                    >
                      Reload offers
                    </Button>
                  ) : null
                }
              />
            ) : null}
            <div className={styles.row}>
              <Dialog.Close asChild>
                <Button variant="secondary" disabled={busy}>
                  {uncertain ? "Close" : "Keep it"}
                </Button>
              </Dialog.Close>
              <Button type="submit" busy={busy} busyLabel="Ending" disabled={conflict}>
                {uncertain ? "Check outcome" : "End offer"}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Modal editor for a scheduled or live offer's campaign, percentage, or Kigali window (CC-36). */
export function EditOfferDialog({ offer }: { offer: StaffOfferQueueItem }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [campaign, setCampaign] = useState(offer.campaign);
  const [percent, setPercent] = useState(String(offer.percentOff));
  const [startsAt, setStartsAt] = useState(isoToKigaliInput(offer.startsAt));
  const [endsAt, setEndsAt] = useState(isoToKigaliInput(offer.endsAt));
  const [reason, setReason] = useState("");
  const [confirmedSteep, setConfirmedSteep] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const intent = useRef<{
    key: string;
    body: {
      expectedVersion: number;
      campaign: string;
      percentOff: number;
      startsAt: string;
      endsAt: string;
      reason: string;
    };
  } | null>(null);

  function handleOpenChange(next: boolean) {
    if (busy) return;
    setOpen(next);
    if (next && !uncertain) {
      setCampaign(offer.campaign);
      setPercent(String(offer.percentOff));
      setStartsAt(isoToKigaliInput(offer.startsAt));
      setEndsAt(isoToKigaliInput(offer.endsAt));
      setReason("");
      setConfirmedSteep(false);
      setFieldErrors({});
      setError(null);
      setConflict(false);
      intent.current = null;
    }
  }

  const parsedPercent = Number(percent);
  const validPercent = Number.isInteger(parsedPercent) && parsedPercent >= 1 && parsedPercent <= 90;
  const previewMin = validPercent && offer.regularMinRwf > 0 ? offerUnitPrice(offer.regularMinRwf, parsedPercent) : offer.regularMinRwf;
  const previewMax = validPercent && offer.regularMaxRwf > 0 ? offerUnitPrice(offer.regularMaxRwf, parsedPercent) : offer.regularMaxRwf;
  const span = describeWindowSpan(startsAt, endsAt);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || conflict) return;

    if (!intent.current) {
      const nextErrors: Record<string, string> = {};
      if (!campaign.trim()) nextErrors.campaign = "Enter a campaign name.";
      if (!validPercent) nextErrors.percentOff = "Enter a whole percentage between 1 and 90.";
      if (!startsAt) nextErrors.startsAt = "Choose a start date and time.";
      if (!endsAt) nextErrors.endsAt = "Choose an end date and time.";
      if (span && !span.valid) nextErrors.endsAt = span.text;
      if (validPercent && parsedPercent >= 50 && !confirmedSteep) {
        nextErrors.steep = `Confirm the -${parsedPercent}% discount prices first.`;
      }
      if (!reason.trim()) nextErrors.reason = "Give a reason. It is recorded in the audit trail.";
      setFieldErrors(nextErrors);
      const first = Object.keys(nextErrors)[0];
      if (first) {
        document.getElementById(`edit-${first}-${offer.id}`)?.focus();
        return;
      }
    }

    setBusy(true);
    setError(null);
    setConflict(false);
    intent.current ??= {
      key: newIdempotencyKey(),
      body: {
        expectedVersion: offer.version,
        campaign: campaign.trim(),
        percentOff: parsedPercent,
        startsAt: kigaliInputToIso(startsAt),
        endsAt: kigaliInputToIso(endsAt),
        reason: reason.trim(),
      },
    };
    const current = intent.current;
    try {
      await api(`/staff/offers/${offer.id}`, {
        method: "PATCH",
        idempotencyKey: current.key,
        body: current.body,
      });
      intent.current = null;
      setUncertain(false);
      setOpen(false);
      router.refresh();
      announceStaff(`Updated ${offer.productTitle} offer.`);
    } catch (e) {
      const definitive = isDefiniteRejection(e);
      setUncertain(!definitive);
      if (definitive) intent.current = null;
      if (e instanceof ApiError) {
        setConflict(e.code === "VERSION_CONFLICT");
        setError(e.message);
        if (e.fieldErrors.length > 0) {
          setFieldErrors(Object.fromEntries(e.fieldErrors.map((f) => [f.field, f.message])));
        }
      } else {
        setError("The offer could not be updated. Try again.");
      }
    } finally {
      setBusy(false);
    }
  }

  const describedBy = `edit-offer-desc-${offer.id}`;
  const disabled = busy || uncertain || conflict;

  return (
    <Dialog.Root open={open} onOpenChange={handleOpenChange}>
      <Dialog.Trigger asChild>
        <Button variant="secondary" className={styles.compactBtn} aria-label={`Edit offer: ${offer.productTitle}`}>
          Edit
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className={styles.dialogOverlay} />
        <Dialog.Content className={styles.dialog} aria-describedby={describedBy}>
          <Dialog.Title className="section-title">Edit offer</Dialog.Title>
          <div id={describedBy} className={styles.stack}>
            <p>
              <strong>{offer.productTitle}</strong> · {offer.productBrand}
            </p>
            {offer.regularMinRwf > 0 ? (
              <p className="label-text muted">
                Regular {formatPriceRange(offer.regularMinRwf, offer.regularMaxRwf)}
                {validPercent ? ` → New offer price ${formatPriceRange(previewMin, previewMax)}` : ""}
              </p>
            ) : null}
          </div>
          <form className={styles.formGrid} onSubmit={submit} noValidate>
            <TextField
              id={`edit-campaign-${offer.id}`}
              label="Campaign"
              value={campaign}
              maxLength={80}
              disabled={disabled}
              error={fieldErrors.campaign ?? null}
              onChange={(e) => {
                setCampaign(e.target.value);
                setFieldErrors((prev) => ({ ...prev, campaign: "" }));
              }}
            />
            <div className={styles.stack}>
              <TextField
                id={`edit-percentOff-${offer.id}`}
                label="Percentage off"
                help="1 to 90, rounded to the nearest RWF 100."
                type="number"
                min={1}
                max={90}
                inputMode="numeric"
                value={percent}
                disabled={disabled}
                error={fieldErrors.percentOff ?? null}
                onChange={(e) => {
                  setPercent(e.target.value);
                  setConfirmedSteep(false);
                  setFieldErrors((prev) => ({ ...prev, percentOff: "", steep: "" }));
                }}
              />
              <div className={styles.presetRow} role="group" aria-label="Common discount percentages">
                {[10, 15, 20].map((pct) => (
                  <button
                    key={pct}
                    type="button"
                    disabled={disabled}
                    className={`${styles.presetButton} ${parsedPercent === pct ? styles.presetActive : ""}`}
                    onClick={() => {
                      setPercent(String(pct));
                      setConfirmedSteep(false);
                      setFieldErrors((prev) => ({ ...prev, percentOff: "", steep: "" }));
                    }}
                  >
                    {pct}%
                  </button>
                ))}
              </div>
            </div>
            {validPercent && parsedPercent > 20 && parsedPercent < 50 ? (
              <Notice tone="warning" title="Above the standard 20% cap">
                <p>Stock lots do not record unit cost yet (DR-074). Check the preview RWF price against supplier cost.</p>
              </Notice>
            ) : null}
            {validPercent && parsedPercent >= 50 ? (
              <Notice tone="danger" title={`Steep discount (-${parsedPercent}% off)`}>
                <p>
                  Shoppers will pay only {100 - parsedPercent}% of the regular price (
                  {formatPriceRange(previewMin, previewMax)}).
                </p>
                <label className={styles.confirmCheck}>
                  <input
                    id={`edit-steep-${offer.id}`}
                    type="checkbox"
                    checked={confirmedSteep}
                    disabled={disabled}
                    onChange={(e) => {
                      setConfirmedSteep(e.target.checked);
                      setFieldErrors((prev) => ({ ...prev, steep: "" }));
                    }}
                  />
                  <span>I checked the offer price and confirm -{parsedPercent}% off</span>
                </label>
                {fieldErrors.steep ? (
                  <p role="alert" className="u-danger label-text">
                    {fieldErrors.steep}
                  </p>
                ) : null}
              </Notice>
            ) : null}
            <div className={styles.offerScheduleGrid}>
              <TextField
                id={`edit-startsAt-${offer.id}`}
                label="Starts (Kigali time)"
                type="datetime-local"
                value={startsAt}
                disabled={disabled}
                error={fieldErrors.startsAt ?? null}
                onChange={(e) => {
                  setStartsAt(e.target.value);
                  setFieldErrors((prev) => ({ ...prev, startsAt: "" }));
                }}
              />
              <TextField
                id={`edit-endsAt-${offer.id}`}
                label="Ends (Kigali time)"
                type="datetime-local"
                value={endsAt}
                disabled={disabled}
                error={fieldErrors.endsAt ?? null}
                onChange={(e) => {
                  setEndsAt(e.target.value);
                  setFieldErrors((prev) => ({ ...prev, endsAt: "" }));
                }}
              />
            </div>
            {span && span.valid ? <p className="label-text muted">Window: {span.text}</p> : null}
            <TextField
              id={`edit-reason-${offer.id}`}
              label="Reason for change"
              help="Recorded in the audit trail."
              value={reason}
              maxLength={500}
              disabled={disabled}
              error={fieldErrors.reason ?? null}
              onChange={(e) => {
                setReason(e.target.value);
                setFieldErrors((prev) => ({ ...prev, reason: "" }));
              }}
            />
            {uncertain ? (
              <Notice tone="warning" title="Outcome not confirmed" role="status">
                <p>Your edit is locked. Check the outcome with the same request before making another change.</p>
              </Notice>
            ) : null}
            {error ? (
              <Notice
                tone="danger"
                title={error}
                role="alert"
                actions={
                  conflict ? (
                    <Button
                      variant="secondary"
                      onClick={() => {
                        intent.current = null;
                        setUncertain(false);
                        setConflict(false);
                        setError(null);
                        setOpen(false);
                        router.refresh();
                      }}
                    >
                      Reload offers
                    </Button>
                  ) : null
                }
              />
            ) : null}
            <div className={styles.row}>
              <Dialog.Close asChild>
                <Button variant="secondary" disabled={busy}>
                  {uncertain ? "Close" : "Cancel"}
                </Button>
              </Dialog.Close>
              <Button type="submit" busy={busy} busyLabel="Saving" disabled={conflict}>
                {uncertain ? "Check outcome" : "Save changes"}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
