"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextField } from "@/components/ui/TextField";
import { api, ApiError, newIdempotencyKey } from "@/lib/api-client";
import styles from "@/components/staff/Staff.module.css";

/** "2026-12-13T00:00" typed in Kigali time (UTC+2 all year) as an ISO instant. */
const kigaliIso = (local: string) => (local ? `${local}:00+02:00` : "");

/** Create a bundle: 2 to 6 products, one percentage, from a start and optionally to an end. */
export function BundleForm({ products }: { products: { id: string; label: string }[] }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [percent, setPercent] = useState("10");
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "success" | "danger"; text: string; details?: string[] } | null>(null);
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? products.filter((p) => p.label.toLowerCase().includes(q)) : products;
  }, [filter, products]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setMessage(null);
    if (selected.length < 2 || selected.length > 6) {
      setMessage({ tone: "danger", text: "Choose 2 to 6 products." });
      return;
    }
    setBusy(true);
    try {
      await api("/staff/bundles", {
        method: "POST",
        idempotencyKey: newIdempotencyKey(),
        body: {
          name: name.trim(),
          percentOff: Number(percent),
          productIds: selected,
          startsAt: kigaliIso(startsAt),
          endsAt: endsAt ? kigaliIso(endsAt) : null,
        },
      });
      setMessage({ tone: "success", text: "Bundle created." });
      setSelected([]);
      router.refresh();
    } catch (e) {
      if (e instanceof ApiError) {
        setMessage({ tone: "danger", text: e.message, details: e.fieldErrors?.map((f) => f.message) });
      } else {
        setMessage({ tone: "danger", text: "The bundle could not be saved. Try again." });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className={styles.card} onSubmit={submit} aria-labelledby="new-bundle">
      <div className={styles.stack}>
        <h2 id="new-bundle" className="section-title">
          New bundle
        </h2>
        <TextField
          label="Bundle name"
          help="Shown to shoppers, for example “Glow Routine”."
          value={name}
          maxLength={80}
          onChange={(e) => setName(e.target.value)}
        />
        <TextField
          label="Percentage off"
          help="1 to 90, off each product's regular price, rounded to the nearest RWF 100."
          type="number"
          min={1}
          max={90}
          inputMode="numeric"
          value={percent}
          onChange={(e) => setPercent(e.target.value)}
        />
        <div className={styles.row}>
          <TextField
            label="Starts (Kigali time)"
            help="When the saving begins."
            type="datetime-local"
            value={startsAt}
            onChange={(e) => setStartsAt(e.target.value)}
          />
          <TextField
            label="Ends (Kigali time)"
            help="Leave empty for no end."
            type="datetime-local"
            optional
            value={endsAt}
            onChange={(e) => setEndsAt(e.target.value)}
          />
        </div>
        <fieldset className={styles.stack}>
          <legend>Products ({selected.length} chosen)</legend>
          <TextField
            label="Find a product"
            type="search"
            optional
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <div className={styles.tableRegion} role="region" aria-label="Products for the bundle" tabIndex={0}>
            <ul className={styles.checkList}>
              {shown.map((p) => (
                <li key={p.id}>
                  <label>
                    <input
                      type="checkbox"
                      checked={selected.includes(p.id)}
                      onChange={(e) =>
                        setSelected((s) => (e.target.checked ? [...s, p.id] : s.filter((x) => x !== p.id)))
                      }
                    />{" "}
                    {p.label}
                  </label>
                </li>
              ))}
            </ul>
          </div>
        </fieldset>
        {message ? (
          <Notice tone={message.tone} title={message.text}>
            {message.details?.length ? (
              <ul>
                {message.details.map((d) => (
                  <li key={d}>{d}</li>
                ))}
              </ul>
            ) : null}
          </Notice>
        ) : null}
        <Button type="submit" busy={busy} busyLabel="Saving the bundle">
          Create bundle
        </Button>
      </div>
    </form>
  );
}

/** Ends a bundle now, with a reason for the audit trail. */
export function EndBundleButton({ bundleId, version, title }: { bundleId: string; version: number; title: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!open) {
    return (
      <Button variant="secondary" onClick={() => setOpen(true)} aria-label={`End now: ${title}`}>
        End now
      </Button>
    );
  }
  return (
    <form
      className={styles.stack}
      onSubmit={async (event) => {
        event.preventDefault();
        setBusy(true);
        setError(null);
        try {
          await api(`/staff/bundles/${bundleId}/end`, {
            method: "POST",
            idempotencyKey: newIdempotencyKey(),
            body: { expectedVersion: version, reason: reason.trim() },
          });
          router.refresh();
        } catch (e) {
          setError(e instanceof ApiError ? e.message : "The bundle could not be ended. Try again.");
          setBusy(false);
        }
      }}
    >
      <TextField
        label={`Reason for ending ${title}`}
        value={reason}
        maxLength={500}
        onChange={(e) => setReason(e.target.value)}
        error={error}
      />
      <div className={styles.row}>
        <Button type="submit" busy={busy} busyLabel="Ending">
          End bundle
        </Button>
        <Button variant="secondary" onClick={() => setOpen(false)}>
          Keep it
        </Button>
      </div>
    </form>
  );
}
