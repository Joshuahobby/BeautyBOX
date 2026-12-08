"use client";

import Link from "next/link";
import { useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { X } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextField } from "@/components/ui/TextField";
import { announceStaff } from "@/components/staff/StaffAnnouncer";
import {
  api,
  ApiError,
  isDefiniteRejection,
  newIdempotencyKey,
} from "@/lib/api-client";
import type { StaffOfferableProduct } from "@/modules/catalog/offers";
import type {
  BundleInput,
  UpdateBundleInput,
  StaffBundleView,
} from "@/modules/catalog/bundles";
import {
  isoToKigaliInput,
  kigaliInputToIso,
  schedulePreset,
} from "../offers/offer-time";
import { bundlePreview, priceRange } from "./bundle-preview";
import styles from "@/components/staff/Staff.module.css";
import local from "./Bundles.module.css";

type Props = {
  products: StaffOfferableProduct[];
  initial?: StaffBundleView;
  editing?: boolean;
  referenceNow: string;
};

export function BundleForm({
  products,
  initial,
  editing = false,
  referenceNow,
}: Props) {
  const router = useRouter();
  const [name, setName] = useState(initial?.name ?? "");
  const [percent, setPercent] = useState(String(initial?.percentOff ?? 10));
  const [startsAt, setStartsAt] = useState(
    isoToKigaliInput(editing && initial ? initial.startsAt : referenceNow),
  );
  const [endsAt, setEndsAt] = useState(
    editing && initial?.endsAt ? isoToKigaliInput(initial.endsAt) : "",
  );
  const [selected, setSelected] = useState<string[]>(
    initial?.products.map((p) => p.id) ?? [],
  );
  const [filter, setFilter] = useState("");
  const [view, setView] = useState("all");
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [message, setMessage] = useState<{
    tone: "success" | "danger";
    text: string;
    details?: string[];
  } | null>(null);
  const intent = useRef<{
    key: string;
    body: BundleInput | UpdateBundleInput;
  } | null>(null);
  const discount = Number(percent);
  const preview = bundlePreview(
    selected,
    products,
    discount >= 1 && discount <= 90 ? discount : 10,
    new Date(
      Math.max(
        Date.parse(kigaliInputToIso(startsAt)) || 0,
        Date.parse(referenceNow),
      ),
    ).toISOString(),
  );
  const shown = useMemo(() => {
    const q = filter.trim().toLocaleLowerCase();
    return products.filter((p) => {
      const matches = [p.title, p.brand, ...p.skus]
        .join(" ")
        .toLocaleLowerCase()
        .includes(q);
      return (
        matches &&
        (view === "all" ||
          (view === "chosen" ? selected.includes(p.id) : p.published))
      );
    });
  }, [filter, products, view, selected]);
  const byId = new Map(products.map((p) => [p.id, p]));
  const origins = new Set(
    selected.map((id) => byId.get(id)?.isDemo).filter((v) => v !== undefined),
  );
  const mixedOrigins = origins.size > 1;
  const locked = busy || uncertain || conflict;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || conflict) return;
    setMessage(null);
    if (!intent.current) {
      const details: string[] = [];
      if (!name.trim()) details.push("Give the bundle a name.");
      if (!Number.isInteger(discount) || discount < 1 || discount > 90)
        details.push("Enter a whole percentage from 1 to 90.");
      if (selected.length < 2 || selected.length > 6)
        details.push("Choose 2 to 6 products.");
      if (mixedOrigins)
        details.push(
          "Choose either real products or demo products for this bundle.",
        );
      if (selected.some((id) => !byId.has(id)))
        details.push(
          "This set contains an archived product. Create a different selection using its template.",
        );
      const start = Date.parse(kigaliInputToIso(startsAt));
      const end = endsAt ? Date.parse(kigaliInputToIso(endsAt)) : null;
      if (!Number.isFinite(start))
        details.push("Choose a valid start in Kigali time.");
      if (
        end !== null &&
        (!Number.isFinite(end) || end <= start || end <= Date.now())
      )
        details.push("Choose an end after the start and in the future.");
      if (discount >= 50 && !confirmed)
        details.push("Confirm the steep discount before saving this bundle.");
      if (editing && !reason.trim())
        details.push("Give a reason for the change.");
      if (details.length) {
        setMessage({
          tone: "danger",
          text: "Check the bundle details.",
          details,
        });
        return;
      }
      const unchangedStart =
        editing && initial && startsAt === isoToKigaliInput(initial.startsAt);
      const unchangedEnd =
        editing &&
        initial?.endsAt &&
        endsAt === isoToKigaliInput(initial.endsAt);
      intent.current = {
        key: newIdempotencyKey(),
        body: {
          name: name.trim(),
          percentOff: discount,
          startsAt: unchangedStart
            ? initial.startsAt
            : kigaliInputToIso(startsAt),
          endsAt: unchangedEnd
            ? initial.endsAt
            : endsAt
              ? kigaliInputToIso(endsAt)
              : null,
          ...(editing && initial
            ? { expectedVersion: initial.version, reason: reason.trim() }
            : { productIds: selected }),
        },
      };
    }
    setBusy(true);
    try {
      await api(
        editing && initial ? "/staff/bundles/" + initial.id : "/staff/bundles",
        {
          method: editing ? "PATCH" : "POST",
          idempotencyKey: intent.current.key,
          body: intent.current.body,
        },
      );
      intent.current = null;
      setUncertain(false);
      announceStaff(editing ? "Bundle updated." : "Bundle created.");
      if (editing) {
        router.push("/staff/bundles");
      } else {
        setMessage({ tone: "success", text: "Bundle created." });
        setSelected([]);
        setConfirmed(false);
      }
      router.refresh();
    } catch (e) {
      const definitive = isDefiniteRejection(e);
      setUncertain(!definitive);
      if (definitive) intent.current = null;
      setConflict(
        e instanceof ApiError &&
          (e.code === "VERSION_CONFLICT" || e.code === "ACTION_NOT_ALLOWED"),
      );
      setMessage({
        tone: "danger",
        text:
          e instanceof ApiError
            ? e.message
            : "The bundle could not be saved. Try again.",
        details:
          e instanceof ApiError
            ? e.fieldErrors.map((f) => f.message)
            : undefined,
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section id="new-bundle-section" className={styles.card}>
      <form
        onSubmit={submit}
        aria-labelledby="bundle-form-title"
        noValidate
        className={styles.stack}
      >
        <h2 id="bundle-form-title" className="section-title">
          {editing ? "Edit bundle" : "New bundle"}
        </h2>
        <fieldset disabled={locked} className={local.formFields}>
          <legend className="visually-hidden">Bundle details</legend>
          <div className={styles.offerFormGrid}>
            <div className={styles.stack}>
              <TextField
                id="bundle-name"
                label="Bundle name"
                help="Shown to shoppers."
                value={name}
                maxLength={80}
                onChange={(e) => setName(e.target.value)}
              />
              <TextField
                label="Percentage off"
                type="number"
                min={1}
                max={90}
                inputMode="numeric"
                value={percent}
                help="Off each product's regular price, rounded to the nearest RWF 100."
                onChange={(e) => {
                  setPercent(e.target.value);
                  setConfirmed(false);
                }}
              />
              <div
                className={styles.presetRow}
                role="group"
                aria-label="Discount presets"
              >
                {[10, 15, 20].map((n) => (
                  <button
                    key={n}
                    type="button"
                    className={styles.presetButton}
                    aria-pressed={percent === String(n)}
                    onClick={() => {
                      setPercent(String(n));
                      setConfirmed(false);
                    }}
                  >
                    {n}%
                  </button>
                ))}
              </div>
              {discount > 20 ? (
                <Notice tone="warning" title="Check margins above 20%">
                  Confirm the cost and the RWF prices before saving.
                </Notice>
              ) : null}
              {discount >= 50 ? (
                <label className={styles.confirmCheck}>
                  <input
                    type="checkbox"
                    checked={confirmed}
                    onChange={(e) => setConfirmed(e.target.checked)}
                  />
                  I checked the prices and confirm {percent}% off
                </label>
              ) : null}
              <div className={styles.offerScheduleGrid}>
                <TextField
                  label="Starts (Kigali time)"
                  type="datetime-local"
                  value={startsAt}
                  onChange={(e) => setStartsAt(e.target.value)}
                />
                <TextField
                  label="Ends (Kigali time)"
                  type="datetime-local"
                  optional
                  help="Leave empty for no scheduled end."
                  value={endsAt}
                  onChange={(e) => setEndsAt(e.target.value)}
                />
              </div>
              <div
                className={styles.presetRow}
                role="group"
                aria-label="Schedule presets"
              >
                <button
                  type="button"
                  className={styles.presetButton}
                  onClick={() => {
                    const next = schedulePreset("now-7d");
                    setStartsAt(next.startsAt);
                    setEndsAt(next.endsAt);
                  }}
                >
                  Start now · 7 days
                </button>
                <button
                  type="button"
                  className={styles.presetButton}
                  onClick={() => {
                    setStartsAt(isoToKigaliInput(new Date()));
                    setEndsAt("");
                  }}
                >
                  Start now · no end
                </button>
              </div>
            </div>
            <aside
              className={local.preview}
              aria-label="Bundle price preview"
              aria-live="polite"
            >
              <h3 className="section-title">One complete set</h3>
              <p className="label-text muted">One of each chosen product</p>
              {preview.complete ? (
                <>
                  <p className={local.regular}>
                    Regular {priceRange(preview.regularMin, preview.regularMax)}
                  </p>
                  <p className={local.setPrice}>
                    {priceRange(preview.setMin, preview.setMax)}
                  </p>
                  <p className="label-text muted">
                    Estimate at the start or now if already live. The price
                    depends on the options selected.
                  </p>
                  <p>{preview.availableSets} complete sets in stock now</p>
                  {preview.hasBetterOffer ? (
                    <p className="label-text">
                      Includes a better product offer.
                    </p>
                  ) : null}
                </>
              ) : (
                <p className="muted">
                  Choose at least two priced products to preview the set.
                </p>
              )}
              {preview.flags.length ? (
                <ul className={local.flagList}>
                  {preview.flags.map((flag) => (
                    <li key={flag}>{flag}</li>
                  ))}
                </ul>
              ) : null}
            </aside>
          </div>
          {editing ? (
            <p className="label-text">
              This saved set contains{" "}
              {initial?.products.map((p) => p.title).join(", ")}.{" "}
              <Link
                href={
                  "/staff/bundles?reuse=" + initial?.id + "#new-bundle-section"
                }
              >
                Create a different selection
              </Link>
            </p>
          ) : null}
          {!editing ? (
            <fieldset className={styles.fieldsetPanel}>
              <legend className={styles.pickerLegend}>
                Products ({selected.length} chosen)
              </legend>
              <div className={styles.stack}>
                <p className="label-text muted">
                  Choose 2 to 6 different products. Shoppers choose their own
                  shade or option.
                </p>
                {selected.length ? (
                  <div className={styles.selectedChips}>
                    {selected.map((id) => (
                      <button
                        key={id}
                        type="button"
                        className={styles.selectedChip}
                        onClick={() =>
                          setSelected((ids) => ids.filter((v) => v !== id))
                        }
                      >
                        {byId.get(id)?.title ??
                          initial?.products.find((p) => p.id === id)?.title ??
                          "Unavailable product"}
                        <X size={14} aria-hidden="true" />
                        <span className="visually-hidden">
                          Remove from bundle
                        </span>
                      </button>
                    ))}
                  </div>
                ) : null}
                {mixedOrigins ? (
                  <Notice
                    tone="warning"
                    title="Real and demo products cannot be mixed."
                  />
                ) : null}
                <div className={styles.productPickerToolbar}>
                  <div className={styles.pickerSearchWrap}>
                    <TextField
                      label="Find a product"
                      type="search"
                      optional
                      help="Search by product, brand or SKU."
                      value={filter}
                      onChange={(e) => setFilter(e.target.value)}
                    />
                  </div>
                  <label className={styles.filterField}>
                    Show products
                    <select
                      value={view}
                      onChange={(e) => setView(e.target.value)}
                      className={styles.selectCompact}
                    >
                      <option value="all">All products</option>
                      <option value="published">In the shop</option>
                      <option value="chosen">Chosen products</option>
                    </select>
                  </label>
                </div>
                <div
                  className={styles.productPickerRegion}
                  role="region"
                  aria-label="Products for the bundle"
                  tabIndex={0}
                >
                  <ul className={styles.productPickerList}>
                    {shown.map((p) => (
                      <li key={p.id}>
                        <label className={styles.productPickerRow}>
                          <input
                            type="checkbox"
                            aria-label={
                              p.title +
                              " · " +
                              p.brand +
                              " · " +
                              p.skus.join(", ")
                            }
                            checked={selected.includes(p.id)}
                            disabled={
                              !selected.includes(p.id) && selected.length >= 6
                            }
                            onChange={(e) =>
                              setSelected((ids) =>
                                e.target.checked
                                  ? [...ids, p.id]
                                  : ids.filter((id) => id !== p.id),
                              )
                            }
                          />
                          <span className={styles.productPickerBody}>
                            <span className={styles.productPickerTitle}>
                              {p.title}
                            </span>
                            <span className={styles.productPickerSub}>
                              {p.brand} · {p.skus.join(", ")}
                              {p.isDemo ? " · demo" : ""}
                              {p.published ? "" : " · draft"}
                            </span>
                          </span>
                          <span className={styles.productPickerPrice}>
                            {priceRange(p.minPriceRwf, p.maxPriceRwf)}
                            <small>{p.availableStock} in stock</small>
                          </span>
                        </label>
                      </li>
                    ))}
                  </ul>
                  {!shown.length ? (
                    <p className={styles.pickerEmpty}>
                      No products match. Try another name, brand or SKU.
                    </p>
                  ) : null}
                </div>
                {selected.length === 6 ? (
                  <p className="label-text" role="status">
                    Six products chosen. Remove one to choose another.
                  </p>
                ) : null}
              </div>
            </fieldset>
          ) : null}
          {editing ? (
            <TextField
              label="Reason for change"
              help="Recorded in the audit trail."
              value={reason}
              maxLength={500}
              onChange={(e) => setReason(e.target.value)}
            />
          ) : null}
        </fieldset>
        {message ? (
          <Notice
            tone={message.tone}
            title={message.text}
            role={message.tone === "danger" ? "alert" : "status"}
          >
            {message.details?.length ? (
              <ul>
                {message.details.map((d) => (
                  <li key={d}>{d}</li>
                ))}
              </ul>
            ) : null}
          </Notice>
        ) : null}
        {uncertain ? (
          <Notice tone="warning" title="Outcome not confirmed">
            Your details are locked. Choose Check outcome to retry the same
            request.
          </Notice>
        ) : null}
        <div className={styles.row}>
          {conflict ? (
            <Button onClick={() => window.location.reload()}>
              Reload bundle
            </Button>
          ) : (
            <Button type="submit" busy={busy} busyLabel="Saving bundle">
              {uncertain
                ? "Check outcome"
                : editing
                  ? "Save changes"
                  : "Create bundle"}
            </Button>
          )}
          {editing || initial ? (
            <Link href="/staff/bundles">Back to bundles</Link>
          ) : null}
        </div>
      </form>
    </section>
  );
}
