"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Dialog } from "radix-ui";
import { Button } from "@/components/ui/Button";
import { TextField } from "@/components/ui/TextField";
import { Notice } from "@/components/ui/Notice";
import {
  api,
  ApiError,
  isDefiniteRejection,
  newIdempotencyKey,
} from "@/lib/api-client";
import { announceStaff } from "@/components/staff/StaffAnnouncer";
import type { StaffBundleView } from "@/modules/catalog/bundles";
import styles from "@/components/staff/Staff.module.css";

export function BundleEndDialog({ bundle }: { bundle: StaffBundleView }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const intent = useRef<{
    key: string;
    body: { expectedVersion: number; reason: string };
  } | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || conflict) return;
    if (!reason.trim()) {
      setError("Give a reason for ending this bundle.");
      return;
    }
    intent.current ??= {
      key: newIdempotencyKey(),
      body: { expectedVersion: bundle.version, reason: reason.trim() },
    };
    setBusy(true);
    setError(null);
    try {
      await api(`/staff/bundles/${bundle.id}/end`, {
        method: "POST",
        idempotencyKey: intent.current.key,
        body: intent.current.body,
      });
      intent.current = null;
      setUncertain(false);
      setOpen(false);
      router.refresh();
      announceStaff(`Ended ${bundle.name}.`);
    } catch (e) {
      const definitive = isDefiniteRejection(e);
      setUncertain(!definitive);
      if (definitive) intent.current = null;
      setConflict(
        e instanceof ApiError &&
          (e.code === "VERSION_CONFLICT" || e.code === "ACTION_NOT_ALLOWED"),
      );
      setError(
        e instanceof ApiError
          ? e.message
          : "The bundle could not be ended. Try again.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        setOpen(next);
        if (next && !uncertain) {
          setError(null);
          setConflict(false);
          setReason("");
        }
      }}
    >
      <Dialog.Trigger asChild>
        <Button variant="secondary" aria-label={`End now: ${bundle.name}`}>
          End now
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className={styles.dialogOverlay} />
        <Dialog.Content className={styles.dialog}>
          <Dialog.Title className="section-title">End bundle now</Dialog.Title>
          <Dialog.Description>
            End {bundle.name} for all shoppers. Orders already paid keep their
            bundle saving.
          </Dialog.Description>
          <form className={styles.stack} onSubmit={submit}>
            <TextField
              label={`Reason for ending ${bundle.name}`}
              value={reason}
              maxLength={500}
              disabled={busy || uncertain || conflict}
              onChange={(e) => setReason(e.target.value)}
            />
            {uncertain ? (
              <Notice tone="warning" title="Outcome not confirmed">
                Choose Check outcome to retry with the same reason.
              </Notice>
            ) : null}
            {error ? <Notice tone="danger" title={error} role="alert" /> : null}
            <div className={styles.row}>
              {conflict ? (
                <Button
                  onClick={() => {
                    setOpen(false);
                    router.refresh();
                  }}
                >
                  Reload bundles
                </Button>
              ) : (
                <Button type="submit" busy={busy} busyLabel="Ending">
                  {uncertain ? "Check outcome" : "End bundle"}
                </Button>
              )}
              <Dialog.Close asChild>
                <Button variant="secondary" disabled={busy}>
                  {uncertain ? "Close" : "Keep it"}
                </Button>
              </Dialog.Close>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
