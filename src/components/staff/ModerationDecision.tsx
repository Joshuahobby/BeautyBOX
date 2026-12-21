"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextAreaField } from "@/components/ui/TextField";
import { api, ApiError, isDefiniteRejection, newIdempotencyKey } from "@/lib/api-client";
import { moderationDoneMessage } from "./labels";
import { announceStaff } from "./StaffAnnouncer";
import staff from "./Staff.module.css";
import styles from "./Vendors.module.css";

type Decision = "APPROVE" | "REJECT" | "SUSPEND";

const LABEL: Record<Decision, string> = { APPROVE: "Approve product", REJECT: "Send back for changes", SUSPEND: "Pause product" };
const BUSY: Record<Decision, string> = { APPROVE: "Approving", REJECT: "Sending back", SUSPEND: "Pausing" };

/**
 * The reviewer's decision on one seller product (Staff → Moderation). Approval needs every check
 * ticked; sending back and pausing need a note, which the seller sees. While an outcome is unknown
 * the entries are locked and the same request is repeated, so a retry cannot apply twice.
 */
export function ModerationDecision({
  productId,
  version,
  criteriaText,
  checks,
  decisions,
}: {
  productId: string;
  version: number;
  criteriaText: string;
  checks: { id: string; label: string }[];
  decisions: Decision[];
}) {
  const router = useRouter();
  const [ticked, setTicked] = useState<Record<string, boolean>>({});
  const [note, setNote] = useState("");
  // The FDA answer is a real choice: nothing is selected until the reviewer says yes or no.
  const [fdaConcern, setFdaConcern] = useState<boolean | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState<Decision | null>(null);
  // The decision whose outcome is unknown (network error, gateway page): only it can be sent again.
  const [uncertain, setUncertain] = useState<Decision | null>(null);
  const intent = useRef<{ key: string; decision: Decision; body: Record<string, unknown> } | null>(null);
  const problem = useRef<HTMLDivElement>(null);

  if (decisions.length === 0) return <p>No decision is available for this product now.</p>;

  function validate(decision: Decision): Record<string, string> {
    const found: Record<string, string> = {};
    if (decision === "APPROVE") {
      for (const check of checks) if (!ticked[check.id]) found[`checks.${check.id}`] = "Confirm this check.";
    } else if (!note.trim()) {
      found.note = "Write a note for the seller.";
    }
    return found;
  }

  async function decide(decision: Decision) {
    if (busy || conflict) return;
    let current = intent.current;
    if (!current || current.decision !== decision) {
      if (uncertain) return;
      const found = validate(decision);
      setErrors(found);
      if (Object.keys(found).length) {
        setError(decision === "APPROVE" ? "Tick every check before approving." : "Tell the seller why.");
        window.setTimeout(() => problem.current?.focus(), 0);
        return;
      }
      current = {
        key: newIdempotencyKey(),
        decision,
        body: {
          expectedVersion: version,
          decision,
          checks: Object.fromEntries(checks.map((c) => [c.id, ticked[c.id] === true])),
          ...(note.trim() ? { note: note.trim() } : {}),
          ...(decision === "SUSPEND" ? { fdaConcern } : {}),
        },
      };
      intent.current = current;
    }
    setBusy(decision);
    setError(null);
    try {
      const result = await api<{ sellerNotified: boolean }>(`/staff/moderation/${productId}/decision`, {
        method: "POST", idempotencyKey: current.key, body: current.body,
      });
      intent.current = null;
      setUncertain(null);
      setFdaConcern(null);
      announceStaff(moderationDoneMessage(decision, result.sellerNotified));
      router.refresh();
      window.setTimeout(() => document.getElementById("main")?.focus(), 50);
    } catch (cause) {
      if (isDefiniteRejection(cause)) {
        intent.current = null;
        setUncertain(null);
      } else {
        setUncertain(decision);
      }
      if (cause instanceof ApiError) {
        setConflict(cause.code === "VERSION_CONFLICT");
        setError(cause.message);
        setErrors(Object.fromEntries(cause.fieldErrors.map((item) => [item.field, item.message])));
      } else {
        setError("We could not confirm the decision. Choose the same decision again to check; nothing is applied twice.");
      }
      window.setTimeout(() => problem.current?.focus(), 0);
    } finally {
      setBusy(null);
    }
  }

  const locked = busy !== null || uncertain !== null;
  return (
    <form className={staff.stack} onSubmit={(event) => event.preventDefault()} noValidate>
      <fieldset className={styles.fieldset} disabled={locked}>
        <legend>Rwanda FDA checks</legend>
        <p>{criteriaText}</p>
        {checks.map((check) => (
          <div key={check.id} className={styles.field}>
            <label className={styles.choice}>
              <input
                type="checkbox"
                checked={ticked[check.id] === true}
                onChange={(event) => setTicked((value) => ({ ...value, [check.id]: event.target.checked }))}
                aria-invalid={errors[`checks.${check.id}`] ? true : undefined}
                aria-describedby={errors[`checks.${check.id}`] ? `check-${check.id}-error` : undefined}
              />
              <span>{check.label}</span>
            </label>
            {errors[`checks.${check.id}`] ? (
              <p id={`check-${check.id}-error`} className="label-text u-danger">{errors[`checks.${check.id}`]}</p>
            ) : null}
          </div>
        ))}
      </fieldset>
      <TextAreaField
        id="moderation-note"
        label="Note for the seller"
        help="The seller sees this note. Needed to send the product back or pause it. Do not include phone numbers or payment details."
        optional={!decisions.some((d) => d !== "APPROVE")}
        rows={3}
        maxLength={500}
        value={note}
        onChange={(event) => setNote(event.target.value)}
        disabled={locked}
        error={errors.note}
      />
      {decisions.includes("SUSPEND") ? (
        <fieldset className={styles.fieldset} disabled={locked} aria-describedby="moderation-fda-help">
          <legend>This pause is for a Rwanda FDA reason</legend>
          <label className={styles.choice}>
            <input type="radio" name="moderation-fda" checked={fdaConcern === true} onChange={() => setFdaConcern(true)} />
            <span>Yes</span>
          </label>
          <label className={styles.choice}>
            <input type="radio" name="moderation-fda" checked={fdaConcern === false} onChange={() => setFdaConcern(false)} />
            <span>No</span>
          </label>
          <p id="moderation-fda-help" className="label-text muted">
            When ticked while pausing, the shop&apos;s &ldquo;Products approved without review&rdquo; setting is turned off. Faster payout stays unchanged.
          </p>
        </fieldset>
      ) : null}
      <div ref={problem} tabIndex={-1}>
        {uncertain ? (
          <Notice tone="warning" title="Outcome not confirmed" role="status">
            <p>Your entries are locked. Choose the same decision again to check whether it was saved. Nothing is applied twice.</p>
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
      </div>
      <div className={styles.actions}>
        {decisions.map((decision) => (
          <Button
            key={decision}
            type="button"
            variant={decision === "APPROVE" ? "primary" : "secondary"}
            busy={busy === decision}
            busyLabel={BUSY[decision]}
            disabled={
              conflict ||
              (busy !== null && busy !== decision) ||
              (uncertain !== null && uncertain !== decision) ||
              // A pause waits for the FDA answer.
              (decision === "SUSPEND" && fdaConcern === null && uncertain !== "SUSPEND")
            }
            onClick={() => void decide(decision)}
          >
            {LABEL[decision]}
          </Button>
        ))}
      </div>
    </form>
  );
}
