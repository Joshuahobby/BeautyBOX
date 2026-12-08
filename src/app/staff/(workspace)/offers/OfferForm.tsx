"use client";

import { useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { X } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextField } from "@/components/ui/TextField";
import { announceStaff } from "@/components/staff/StaffAnnouncer";
import { api, ApiError, isDefiniteRejection, newIdempotencyKey } from "@/lib/api-client";
import { offerUnitPrice } from "@/lib/offer-price";
import { formatRwf } from "@/modules/shared/money";
import type { OfferCampaignSummary, StaffOfferableProduct } from "@/modules/catalog/offers";
import {
  describeWindowSpan,
  isoToKigaliInput,
  kigaliInputToIso,
  schedulePreset,
  windowsOverlap,
  type SchedulePresetKind,
} from "./offer-time";
import styles from "@/components/staff/Staff.module.css";

export type OfferPrefill = {
  key: number;
  campaign: string;
  percentOff: number;
  startsAt: string;
  endsAt: string;
  productIds?: string[];
};

type PickerMode = "all" | "published" | "free" | "selected";

function formatRange(minRwf: number, maxRwf: number): string {
  if (minRwf <= 0) return "No price";
  return minRwf === maxRwf ? formatRwf(minRwf) : `${formatRwf(minRwf)} – ${formatRwf(maxRwf)}`;
}

/** Create offers: one percentage for every selected product over one Kigali time period. */
export function OfferForm({
  products,
  campaigns,
  prefill,
}: {
  products: StaffOfferableProduct[];
  campaigns: OfferCampaignSummary[];
  prefill?: OfferPrefill | null;
}) {
  const router = useRouter();
  const [campaign, setCampaign] = useState(prefill?.campaign ?? "");
  const [percent, setPercent] = useState(prefill ? String(prefill.percentOff) : "10");
  const [startsAt, setStartsAt] = useState(prefill?.startsAt ?? "");
  const [endsAt, setEndsAt] = useState(prefill?.endsAt ?? "");
  const [filter, setFilter] = useState("");
  const [pickerMode, setPickerMode] = useState<PickerMode>("all");
  const [selected, setSelected] = useState<string[]>(prefill?.productIds ?? []);
  const [confirmedSteep, setConfirmedSteep] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [message, setMessage] = useState<{ tone: "success" | "danger" | "warning"; text: string; details?: string[] } | null>(
    null,
  );
  const intent = useRef<{
    key: string;
    body: { productIds: string[]; campaign: string; percentOff: number; startsAt: string; endsAt: string };
  } | null>(null);

  const parsedPercent = Number(percent);
  const validPercent = Number.isInteger(parsedPercent) && parsedPercent >= 1 && parsedPercent <= 90;
  const startIso = useMemo(() => kigaliInputToIso(startsAt), [startsAt]);
  const endIso = useMemo(() => kigaliInputToIso(endsAt), [endsAt]);
  const span = useMemo(() => describeWindowSpan(startsAt, endsAt), [startsAt, endsAt]);

  const overlapByProduct = useMemo(() => {
    const map = new Map<string, StaffOfferableProduct["activeOffers"][number]>();
    if (!startIso || !endIso || !span?.valid) return map;
    for (const p of products) {
      const match = p.activeOffers.find((o) => windowsOverlap(startIso, endIso, o.startsAt, o.endsAt));
      if (match) map.set(p.id, match);
    }
    return map;
  }, [products, startIso, endIso, span]);

  const productMap = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const publishedCount = useMemo(() => products.filter((p) => p.published).length, [products]);
  const freeCount = useMemo(() => products.filter((p) => !overlapByProduct.has(p.id)).length, [products, overlapByProduct]);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const qUpper = filter.trim().toUpperCase();
    return products.filter((p) => {
      if (pickerMode === "published" && !p.published) return false;
      if (pickerMode === "free" && overlapByProduct.has(p.id)) return false;
      if (pickerMode === "selected" && !selectedSet.has(p.id)) return false;
      if (!q) return true;
      return (
        p.title.toLowerCase().includes(q) ||
        p.brand.toLowerCase().includes(q) ||
        p.categoryTitle.toLowerCase().includes(q) ||
        p.skus.some((s) => s.includes(qUpper))
      );
    });
  }, [filter, pickerMode, products, overlapByProduct, selectedSet]);

  const activeCampaignChips = useMemo(() => campaigns.filter((c) => c.status !== "ENDED").slice(0, 6), [campaigns]);

  function applySchedulePreset(kind: SchedulePresetKind) {
    const next = schedulePreset(kind);
    setStartsAt(next.startsAt);
    setEndsAt(next.endsAt);
    setFieldErrors((prev) => ({ ...prev, startsAt: "", endsAt: "" }));
    intent.current = null;
  }

  function applyCampaignPreset(c: OfferCampaignSummary) {
    setCampaign(c.name);
    setPercent(String(c.percentOff));
    setStartsAt(isoToKigaliInput(c.startsAt));
    setEndsAt(isoToKigaliInput(c.endsAt));
    setConfirmedSteep(false);
    setFieldErrors({});
    intent.current = null;
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setMessage(null);

    if (!intent.current) {
      const nextErrors: Record<string, string> = {};
      if (!campaign.trim()) nextErrors.campaign = "Enter a campaign name.";
      if (!validPercent) nextErrors.percentOff = "Enter a whole percentage between 1 and 90.";
      if (!startsAt) nextErrors.startsAt = "Choose a start date and time.";
      if (!endsAt) nextErrors.endsAt = "Choose an end date and time.";
      if (span && !span.valid) nextErrors.endsAt = span.text;
      if (validPercent && parsedPercent >= 50 && !confirmedSteep) {
        nextErrors.steep = "Confirm the steep discount before creating these offers.";
      }
      setFieldErrors(nextErrors);

      if (!selected.length) {
        setMessage({ tone: "danger", text: "Choose at least one product." });
        return;
      }
      const firstField = Object.keys(nextErrors)[0];
      if (firstField) {
        document.getElementById(`offer-${firstField}`)?.focus();
        return;
      }
    }

    setBusy(true);
    intent.current ??= {
      key: newIdempotencyKey(),
      body: {
        productIds: selected,
        campaign: campaign.trim(),
        percentOff: parsedPercent,
        startsAt: startIso,
        endsAt: endIso,
      },
    };
    const current = intent.current;
    try {
      const result = await api<{ items: unknown[] }>("/staff/offers", {
        method: "POST",
        idempotencyKey: current.key,
        body: current.body,
      });
      intent.current = null;
      setUncertain(false);
      const count = result.items.length;
      const successText = `${count} offer${count === 1 ? "" : "s"} created.`;
      setMessage({ tone: "success", text: successText });
      setSelected([]);
      setConfirmedSteep(false);
      router.refresh();
      announceStaff(successText);
    } catch (e) {
      const definitive = isDefiniteRejection(e);
      setUncertain(!definitive);
      if (definitive) intent.current = null;
      if (e instanceof ApiError) {
        setMessage({ tone: definitive ? "danger" : "warning", text: e.message, details: e.fieldErrors?.map((f) => f.message) });
        if (e.fieldErrors.length > 0) {
          const mapped: Record<string, string> = {};
          for (const f of e.fieldErrors) {
            if (!mapped[f.field]) mapped[f.field] = f.message;
          }
          setFieldErrors((prev) => ({ ...prev, ...mapped }));
        }
      } else {
        setMessage({ tone: "warning", text: "The offers could not be confirmed. Check the table and try again." });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form id="new-offer-section" className={styles.card} onSubmit={submit} aria-labelledby="new-offer" noValidate>
      <div className={styles.stack}>
        <div className={styles.queueHeader}>
          <div>
            <h2 id="new-offer" className="section-title">
              New offer
            </h2>
            <p className="label-text muted">
              Set a campaign name, discount, and Kigali schedule, then pick one or more products below.
            </p>
          </div>
        </div>

        <div className={styles.offerFormGrid}>
          <div className={styles.stack}>
            <TextField
              id="offer-campaign"
              label="Campaign"
              help="Shown with the offer, for example “Christmas Beauty Gifts”."
              list="offer-campaigns-list"
              value={campaign}
              maxLength={80}
              disabled={busy || uncertain}
              error={fieldErrors.campaign || null}
              onChange={(e) => {
                setCampaign(e.target.value);
                setFieldErrors((prev) => ({ ...prev, campaign: "" }));
              }}
            />
            <datalist id="offer-campaigns-list">
              {campaigns.map((c) => (
                <option key={c.name} value={c.name} />
              ))}
            </datalist>
            {activeCampaignChips.length > 0 ? (
              <div className={styles.presetRow} role="group" aria-label="Active deal shortcuts">
                <span className="label-text muted">Reuse campaign:</span>
                {activeCampaignChips.map((c) => (
                  <button
                    key={c.name}
                    type="button"
                    disabled={busy || uncertain}
                    className={`${styles.presetButton} ${campaign === c.name ? styles.presetActive : ""}`}
                    onClick={() => applyCampaignPreset(c)}
                  >
                    {c.name} ({c.percentOff}%)
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          <div className={styles.stack}>
            <TextField
              id="offer-percentOff"
              label="Percentage off"
              help="1 to 90. The offer price is rounded to the nearest RWF 100."
              type="number"
              min={1}
              max={90}
              inputMode="numeric"
              value={percent}
              disabled={busy || uncertain}
              error={fieldErrors.percentOff || null}
              onChange={(e) => {
                setPercent(e.target.value);
                setConfirmedSteep(false);
                setFieldErrors((prev) => ({ ...prev, percentOff: "", steep: "" }));
              }}
            />
            <div className={styles.presetRow} role="group" aria-label="Quick discount presets">
              {[10, 15, 20].map((pct) => (
                <button
                  key={pct}
                  type="button"
                  disabled={busy || uncertain}
                  className={`${styles.presetButton} ${parsedPercent === pct ? styles.presetActive : ""}`}
                  onClick={() => {
                    setPercent(String(pct));
                    setConfirmedSteep(false);
                    setFieldErrors((prev) => ({ ...prev, percentOff: "", steep: "" }));
                  }}
                >
                  {pct}% off
                </button>
              ))}
            </div>
          </div>
        </div>

        {validPercent && parsedPercent > 20 && parsedPercent < 50 ? (
          <Notice tone="warning" title="Above the standard 20% cap">
            <p>
              Stock lots do not record unit cost yet (DR-074). Check the preview prices in the product list below before
              saving.
            </p>
          </Notice>
        ) : null}

        {validPercent && parsedPercent >= 50 ? (
          <Notice tone="danger" title={`Steep discount (-${parsedPercent}% off)`} role="alert">
            <p>
              Customers will pay only {100 - parsedPercent}% of the regular price at checkout. Review the offer prices
              below before creating {selected.length === 1 ? "this offer" : "these offers"}.
            </p>
            <label className={styles.confirmCheck}>
              <input
                id="offer-steep"
                type="checkbox"
                checked={confirmedSteep}
                disabled={busy || uncertain}
                onChange={(e) => {
                  setConfirmedSteep(e.target.checked);
                  setFieldErrors((prev) => ({ ...prev, steep: "" }));
                }}
              />
              <span>I checked the offer prices and confirm -{parsedPercent}% off</span>
            </label>
            {fieldErrors.steep ? (
              <p className="u-danger label-text" role="alert">
                {fieldErrors.steep}
              </p>
            ) : null}
          </Notice>
        ) : null}

        <div className={styles.stack}>
          <div className={styles.offerScheduleGrid}>
            <TextField
              id="offer-startsAt"
              label="Starts (Kigali time)"
              type="datetime-local"
              value={startsAt}
              disabled={busy || uncertain}
              error={fieldErrors.startsAt || null}
              onChange={(e) => {
                setStartsAt(e.target.value);
                setFieldErrors((prev) => ({ ...prev, startsAt: "" }));
              }}
            />
            <TextField
              id="offer-endsAt"
              label="Ends (Kigali time)"
              type="datetime-local"
              value={endsAt}
              disabled={busy || uncertain}
              error={fieldErrors.endsAt || null}
              onChange={(e) => {
                setEndsAt(e.target.value);
                setFieldErrors((prev) => ({ ...prev, endsAt: "" }));
              }}
            />
          </div>
          <div className={styles.presetRow} role="group" aria-label="Schedule presets">
            <span className="label-text muted">Quick schedule:</span>
            {(
              [
                ["now-24h", "Start now · 24 hours"],
                ["now-3d", "Start now · 3 days"],
                ["now-7d", "Start now · 7 days"],
                ["tomorrow-24h", "Tomorrow 00:00 · 24 hours"],
              ] as const
            ).map(([kind, label]) => (
              <button
                key={kind}
                type="button"
                disabled={busy || uncertain}
                className={styles.presetButton}
                onClick={() => applySchedulePreset(kind)}
              >
                {label}
              </button>
            ))}
            {span && span.valid ? <span className="label-text muted">Window: {span.text}</span> : null}
          </div>
        </div>

        <fieldset className={`${styles.fieldsetPanel} ${styles.stack}`}>
          <legend className={styles.pickerLegend}>Products ({selected.length} chosen)</legend>

          {selected.length > 0 ? (
            <div className={styles.selectedChips} aria-label="Chosen products">
              {selected.slice(0, 12).map((id) => {
                const item = productMap.get(id);
                if (!item) return null;
                return (
                  <button
                    key={id}
                    type="button"
                    disabled={busy || uncertain}
                    className={styles.selectedChip}
                    aria-label={`Remove ${item.title}`}
                    onClick={() => setSelected((prev) => prev.filter((x) => x !== id))}
                  >
                    <span>{item.title}</span>
                    <X size={14} aria-hidden="true" />
                  </button>
                );
              })}
              {selected.length > 12 ? (
                <span className="label-text muted">+{selected.length - 12} more chosen</span>
              ) : null}
            </div>
          ) : null}

          <div className={styles.productPickerToolbar}>
            <div className={styles.pickerSearchWrap}>
              <TextField
                id="offer-product-search"
                label="Find a product"
                type="search"
                optional
                value={filter}
                disabled={busy || uncertain}
                onChange={(e) => setFilter(e.target.value)}
              />
            </div>
            <div className={styles.presetRow} role="group" aria-label="Filter products">
              {(
                [
                  ["all", `All (${products.length})`],
                  ["published", `In the shop (${publishedCount})`],
                  ["free", `Free in window (${freeCount})`],
                  ["selected", `Chosen (${selected.length})`],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  className={`${styles.presetButton} ${pickerMode === mode ? styles.presetActive : ""}`}
                  onClick={() => setPickerMode(mode)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className={styles.presetRow}>
              <button
                type="button"
                disabled={busy || uncertain || shown.length === 0}
                className={styles.presetButton}
                onClick={() => {
                  const eligible = shown.filter((p) => !overlapByProduct.has(p.id)).map((p) => p.id);
                  setSelected((prev) => [...new Set([...prev, ...eligible])].slice(0, 100));
                }}
              >
                Select shown
              </button>
              {selected.length > 0 ? (
                <button
                  type="button"
                  disabled={busy || uncertain}
                  className={styles.presetButton}
                  onClick={() => setSelected([])}
                >
                  Clear chosen
                </button>
              ) : null}
            </div>
          </div>

          <div className={styles.productPickerRegion} role="region" aria-label="Products to put on offer" tabIndex={0}>
            {shown.length === 0 ? (
              <p className={styles.pickerEmpty}>No products match this filter.</p>
            ) : (
              <ul className={styles.productPickerList}>
                {shown.map((p) => {
                  const isChecked = selectedSet.has(p.id);
                  const overlap = overlapByProduct.get(p.id) ?? null;
                  const offerMin = validPercent ? offerUnitPrice(p.minPriceRwf, parsedPercent) : p.minPriceRwf;
                  const offerMax = validPercent ? offerUnitPrice(p.maxPriceRwf, parsedPercent) : p.maxPriceRwf;
                  const reduces = validPercent && p.minPriceRwf > 0 && offerMin < p.minPriceRwf;
                  return (
                    <li key={p.id}>
                      <label className={`${styles.productPickerRow} ${isChecked ? styles.productPickerSelected : ""}`}>
                        <input
                          type="checkbox"
                          checked={isChecked}
                          disabled={busy || uncertain}
                          onChange={(e) =>
                            setSelected((s) => (e.target.checked ? [...s, p.id] : s.filter((x) => x !== p.id)))
                          }
                        />
                        {p.photoUrl ? (
                          <img
                            src={p.photoUrl}
                            alt=""
                            width={36}
                            height={36}
                            loading="lazy"
                            decoding="async"
                            className={styles.photoThumb}
                          />
                        ) : (
                          <span className={styles.photoThumbEmpty} aria-hidden="true" />
                        )}
                        <span className={styles.productPickerBody}>
                          <span className={styles.productPickerTitle}>{p.title}</span>
                          <span className={styles.productPickerSub}>
                            {" · "}
                            {p.brand}
                            {" · "}
                            {p.categoryTitle}
                            {!p.published
                              ? " · draft"
                              : p.availableStock === 0 && !p.isDemo
                                ? " · out of stock"
                                : !p.isDemo
                                  ? ` · ${p.availableStock} in stock`
                                  : ""}
                            {p.isDemo ? " · demo" : ""}
                          </span>
                          {overlap ? (
                            <span className={`${styles.offerBadge} ${styles.offerBadgeWarn}`}>
                              Overlaps: {overlap.campaign}
                            </span>
                          ) : p.activeOffers.length > 0 ? (
                            <span className={styles.offerBadge}>
                              Current: {p.activeOffers[0]!.campaign} ({p.activeOffers[0]!.percentOff}%)
                            </span>
                          ) : null}
                        </span>
                        <span className={styles.productPickerPrice}>
                          {reduces ? (
                            <>
                              <strong>{formatRange(offerMin, offerMax)}</strong>
                              <s className="muted">{formatRange(p.minPriceRwf, p.maxPriceRwf)}</s>
                            </>
                          ) : (
                            <span>{formatRange(p.minPriceRwf, p.maxPriceRwf)}</span>
                          )}
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </fieldset>

        {uncertain ? (
          <Notice tone="warning" title="Outcome not confirmed" role="status">
            <p>Your selection is locked. Check the offers table above and submit again with the same key if needed.</p>
          </Notice>
        ) : null}

        {message ? (
          <Notice tone={message.tone} title={message.text} role={message.tone === "danger" ? "alert" : "status"}>
            {message.details?.length ? (
              <ul className="u-m-0 u-indent">
                {message.details.map((d) => (
                  <li key={d}>{d}</li>
                ))}
              </ul>
            ) : null}
          </Notice>
        ) : null}

        <div className={styles.saveBar}>
          <Button type="submit" busy={busy} busyLabel="Saving offers">
            {uncertain ? "Check offer creation" : "Create offers"}
          </Button>
          {selected.length > 0 ? (
            <span className="label-text muted">
              {selected.length} {selected.length === 1 ? "product" : "products"} ready
              {validPercent ? ` at -${parsedPercent}%` : ""}
            </span>
          ) : null}
        </div>
      </div>
    </form>
  );
}
