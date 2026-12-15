"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Dialog } from "radix-ui";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextAreaField, TextField } from "@/components/ui/TextField";
import { api, ApiError, isDefiniteRejection, newIdempotencyKey } from "@/lib/api-client";
import { DOC_STATUS_LABEL, DOC_STATUS_TONE, DOC_TYPE_LABEL } from "@/components/vendor/labels";
import { announceStaff } from "./StaffAnnouncer";
import staff from "./Staff.module.css";
import styles from "./Vendors.module.css";

type KycDocument = {
  docId: string;
  docType: string;
  status: string;
  artifactPages: number;
  rejectionReason: string | null;
};

const BADGE = { ok: styles.badgeOk, warn: styles.badgeWarn, danger: styles.badgeDanger, plain: styles.badge } as const;

/**
 * Identity and business documents, one page at a time. A page is fetched only after the reviewer asks
 * for it, because every page opened is written to the audit trail.
 */
export function VendorKycDocuments({ sellerId, documents }: { sellerId: string; documents: KycDocument[] }) {
  const [shown, setShown] = useState<Record<string, number | null>>({});
  // A page that would not load, and how many times the reviewer asked again.
  const [failed, setFailed] = useState<Record<string, boolean>>({});
  const [attempts, setAttempts] = useState<Record<string, number>>({});
  if (documents.length === 0) return <p>No documents are ready to review yet.</p>;
  return (
    <ul className={styles.docList}>
      {documents.map((doc) => {
        const open = shown[doc.docId] ?? null;
        const pages = Array.from({ length: doc.artifactPages }, (_, index) => index + 1);
        return (
          <li key={doc.docId} className={styles.doc}>
            <div className={styles.docHead}>
              <strong>{DOC_TYPE_LABEL[doc.docType] ?? "Document"}</strong>
              <span className={BADGE[DOC_STATUS_TONE[doc.status] ?? "plain"]}>{DOC_STATUS_LABEL[doc.status] ?? doc.status}</span>
            </div>
            {doc.rejectionReason ? <p>Reason it was not accepted: {doc.rejectionReason}</p> : null}
            <p className="label-text">Opening a page is recorded in the audit trail.</p>
            <div className={styles.pages} role="group" aria-label={`Pages of ${DOC_TYPE_LABEL[doc.docType] ?? "document"}`}>
              {pages.map((page) => (
                <Button
                  key={page}
                  variant={open === page ? "primary" : "secondary"}
                  className={styles.pageButton}
                  aria-pressed={open === page}
                  onClick={() => setShown((current) => ({ ...current, [doc.docId]: open === page ? null : page }))}
                >
                  {open === page ? `Hide page ${page}` : `Show page ${page}`}
                </Button>
              ))}
            </div>
            {open && failed[`${doc.docId}:${open}`] ? (
              <Notice
                tone="danger"
                role="alert"
                title={`Page ${open} could not be loaded`}
                actions={
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setFailed((current) => ({ ...current, [`${doc.docId}:${open}`]: false }));
                      setAttempts((current) => ({ ...current, [`${doc.docId}:${open}`]: (current[`${doc.docId}:${open}`] ?? 0) + 1 }));
                    }}
                  >
                    Try again
                  </Button>
                }
              >
                <p>The page may have failed its safety check or the connection dropped. Try again; if it keeps failing, tell an administrator.</p>
              </Notice>
            ) : open ? (
              // A reviewed page is a private, authenticated image from the staff API, so next/image does not apply.
              <img
                key={`${doc.docId}:${open}:${attempts[`${doc.docId}:${open}`] ?? 0}`}
                className={styles.pageImage}
                src={`/api/v1/staff/vendors/${sellerId}/kyc/${doc.docId}?page=${open}`}
                alt={`${DOC_TYPE_LABEL[doc.docType] ?? "Document"}, page ${open} of ${doc.artifactPages}`}
                decoding="async"
                onError={() => setFailed((current) => ({ ...current, [`${doc.docId}:${open}`]: true }))}
              />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/** Admin only: this shop's commission rate and whether its products go live without a review. */
export function VendorCommercialDialog({
  sellerId,
  version,
  commissionBpsOverride,
  trustedAutoPublish,
}: {
  sellerId: string;
  version: number;
  commissionBpsOverride: number | null;
  trustedAutoPublish: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState(commissionBpsOverride !== null);
  const [percent, setPercent] = useState(commissionBpsOverride === null ? "" : String(commissionBpsOverride / 100));
  const [trusted, setTrusted] = useState(trustedAutoPublish);
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  // True while the last attempt's outcome is unknown (network error, gateway page): the entries are
  // locked and the same request is repeated, so a retry cannot apply a changed or doubled update.
  const [uncertain, setUncertain] = useState(false);
  // Kept while the last answer is unknown so a retry cannot apply the change twice.
  const intent = useRef<{ key: string; body: Record<string, unknown> } | null>(null);

  /** Starts from what is saved now, so a refresh that changed the shop never leaves old entries behind. */
  function loadSaved() {
    setCustom(commissionBpsOverride !== null);
    setPercent(commissionBpsOverride === null ? "" : String(commissionBpsOverride / 100));
    setTrusted(trustedAutoPublish);
    setReason("");
    setErrors({});
    setError(null);
    setConflict(false);
    intent.current = null;
  }

  function changeOpen(next: boolean) {
    if (busy) return;
    // While an outcome is unconfirmed the locked entries are kept, whatever the saved values are.
    if (next && !uncertain) loadSaved();
    setOpen(next);
  }

  function buildBody(): Record<string, unknown> | null {
    const found: Record<string, string> = {};
    let commission: number | null = null;
    if (custom) {
      const value = Number(percent);
      if (!percent.trim() || !Number.isFinite(value) || value < 0 || value > 50) found.commissionBpsOverride = "Enter a rate from 0 to 50 percent.";
      else commission = Math.round(value * 100);
    }
    if (reason.trim().length < 3) found.reason = "Say why you are changing this.";
    setErrors(found);
    if (Object.keys(found).length) return null;
    return { expectedVersion: version, reason: reason.trim(), commissionBpsOverride: commission, trustedAutoPublish: trusted };
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || conflict) return;
    const body = intent.current?.body ?? buildBody();
    if (!body) return;
    intent.current ??= { key: newIdempotencyKey(), body };
    setBusy(true);
    setError(null);
    try {
      await api(`/staff/vendors/${sellerId}`, { method: "PATCH", body: intent.current.body, idempotencyKey: intent.current.key });
      intent.current = null;
      setUncertain(false);
      setOpen(false);
      router.refresh();
      announceStaff("Commercial settings saved.");
      window.setTimeout(() => document.getElementById("main")?.focus(), 50);
    } catch (cause) {
      if (isDefiniteRejection(cause)) {
        intent.current = null;
        setUncertain(false);
      } else {
        setUncertain(true);
      }
      if (cause instanceof ApiError) {
        setConflict(cause.code === "VERSION_CONFLICT");
        setError(cause.message);
        setErrors(Object.fromEntries(cause.fieldErrors.map((item) => [item.field, item.message])));
      } else {
        setError("Something went wrong. Please try again.");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={changeOpen}>
      <Dialog.Trigger asChild>
        <Button variant="secondary">Change commercial settings</Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className={staff.dialogOverlay} />
        <Dialog.Content className={staff.dialog} aria-describedby="vendor-commercial-summary">
          <Dialog.Title className="section-title">Commercial settings</Dialog.Title>
          <p id="vendor-commercial-summary">Applies to future sales only. Orders already placed keep the rate they had.</p>
          {uncertain ? (
            <Notice tone="warning" title="Outcome not confirmed" role="status">
              <p>Your entries are locked. Choose Save settings again to check whether the change was saved. Nothing is applied twice.</p>
            </Notice>
          ) : null}
          {error ? (
            <Notice
              tone="danger"
              title={error}
              role="alert"
              actions={conflict ? <Button variant="secondary" onClick={() => window.location.reload()}>Load the latest version</Button> : null}
            />
          ) : null}
          <form className={staff.stack} onSubmit={submit} noValidate>
            <fieldset className={styles.fieldset}>
              <legend>Commission rate</legend>
              <label className={styles.choice}>
                <input type="radio" name="commission" checked={!custom} onChange={() => setCustom(false)} disabled={busy || uncertain} />
                <span>Use the standard rate</span>
              </label>
              <label className={styles.choice}>
                <input type="radio" name="commission" checked={custom} onChange={() => setCustom(true)} disabled={busy || uncertain} />
                <span>Set a rate for this shop</span>
              </label>
              {custom ? (
                <TextField
                  id="vendor-commission"
                  label="Commission, percent of each sale"
                  inputMode="decimal"
                  value={percent}
                  onChange={(event) => setPercent(event.target.value)}
                  disabled={busy || uncertain}
                  error={errors.commissionBpsOverride}
                  help="From 0 to 50. For example 12.5."
                />
              ) : null}
            </fieldset>
            <label className={styles.choice}>
              <input type="checkbox" checked={trusted} onChange={(event) => setTrusted(event.target.checked)} disabled={busy || uncertain} />
              <span>Trusted shop: new products go live without a BeautyBOX review</span>
            </label>
            <TextAreaField id="vendor-commercial-reason" label="Reason" rows={3} value={reason} onChange={(event) => setReason(event.target.value)} disabled={busy || uncertain} error={errors.reason} />
            <div className={styles.dialogActions}>
              <Button variant="secondary" onClick={() => changeOpen(false)} disabled={busy}>
                Cancel
              </Button>
              <Button type="submit" busy={busy} busyLabel="Saving" disabled={conflict}>
                Save settings
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
