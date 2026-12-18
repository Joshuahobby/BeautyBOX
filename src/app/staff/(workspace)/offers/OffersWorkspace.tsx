"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { sellerPromotionLabel } from "@/components/staff/labels";
import { announceStaff } from "@/components/staff/StaffAnnouncer";
import { api, ApiError, isDefiniteRejection, newIdempotencyKey } from "@/lib/api-client";
import { formatRwf } from "@/modules/shared/money";
import type {
  BulkEndOfferResult,
  OfferCampaignSummary,
  OfferQueueStatus,
  StaffOfferableProduct,
  StaffOfferQueueItem,
} from "@/modules/catalog/offers";
import { EditOfferDialog, EndOfferDialog } from "./OfferDialogs";
import { OfferForm, type OfferPrefill } from "./OfferForm";
import { describeOfferTiming, formatOfferDateTime, isoToKigaliInput, schedulePreset } from "./offer-time";
import styles from "@/components/staff/Staff.module.css";

const STATUS_LABEL: Record<StaffOfferQueueItem["status"], string> = {
  LIVE: "Live now",
  SCHEDULED: "Scheduled",
  ENDED: "Ended",
};

function formatPriceRange(minRwf: number, maxRwf: number): string {
  if (minRwf <= 0) return "No price";
  return minRwf === maxRwf ? formatRwf(minRwf) : `${formatRwf(minRwf)} – ${formatRwf(maxRwf)}`;
}

/**
 * A seller's own offer reads "Shop offer · <shop name>" (founder, M2c Task 6): staff can only end it,
 * so it has no campaign link, Edit, Reuse or Offer again. BeautyBOX offers link to their campaign.
 */
function OfferCampaign({ offer, href }: { offer: StaffOfferQueueItem; href: string }) {
  if (offer.shopName !== null) return <span>{sellerPromotionLabel(offer.shopName)}</span>;
  return (
    <Link href={href} className={styles.campaignLink}>
      {offer.campaign}
    </Link>
  );
}

function ProductMeta({ offer }: { offer: StaffOfferQueueItem }) {
  const parts: string[] = [offer.productBrand];
  if (offer.publishState === "DRAFT") parts.push("Draft");
  else if (offer.publishState === "ARCHIVED") parts.push("Archived");
  else if (!offer.isDemo) {
    parts.push(offer.availableStock === 0 ? "Out of stock" : `${offer.availableStock} in stock`);
  }
  if (offer.isDemo) parts.push("demo product");
  return <span className="label-text muted">{parts.join(" · ")}</span>;
}

export function OffersWorkspace({
  offers,
  products,
  campaigns,
  canEdit,
  activeCampaign,
  currentStatus,
  referenceNowIso,
  emptyText,
  pagination,
}: {
  offers: StaffOfferQueueItem[];
  products: StaffOfferableProduct[];
  campaigns: OfferCampaignSummary[];
  canEdit: boolean;
  activeCampaign: string | null;
  currentStatus: OfferQueueStatus;
  referenceNowIso: string;
  emptyText: string;
  pagination?: ReactNode;
}) {
  const router = useRouter();
  const referenceNow = useMemo(() => new Date(referenceNowIso), [referenceNowIso]);
  const endableOffers = useMemo(() => offers.filter((o) => o.status !== "ENDED"), [offers]);
  const endableIdSet = useMemo(() => new Set(endableOffers.map((o) => o.id)), [endableOffers]);
  const titleById = useMemo(() => new Map(offers.map((o) => [o.id, o.productTitle])), [offers]);

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const visibleSelectedIds = useMemo(
    () => selectedIds.filter((id) => endableIdSet.has(id)),
    [selectedIds, endableIdSet],
  );
  const selectedSet = useMemo(() => new Set(visibleSelectedIds), [visibleSelectedIds]);

  const selectAllRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!selectAllRef.current) return;
    selectAllRef.current.checked = endableOffers.length > 0 && visibleSelectedIds.length === endableOffers.length;
    selectAllRef.current.indeterminate =
      visibleSelectedIds.length > 0 && visibleSelectedIds.length < endableOffers.length;
  }, [endableOffers.length, visibleSelectedIds.length]);

  const [bulkReason, setBulkReason] = useState("");
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkUncertain, setBulkUncertain] = useState(false);
  const [bulkMessage, setBulkMessage] = useState<{ tone: "success" | "warning" | "danger"; text: string } | null>(null);
  const [bulkFailures, setBulkFailures] = useState<{ id: string; title: string; text: string }[]>([]);
  const bulkIntent = useRef<{ key: string; body: { offerIds: string[]; reason: string } } | null>(null);

  const [prefill, setPrefill] = useState<OfferPrefill | null>(null);
  const prefillSeq = useRef(0);

  function triggerPrefill(next: Omit<OfferPrefill, "key">) {
    prefillSeq.current += 1;
    setPrefill({ ...next, key: prefillSeq.current });
    const form = document.getElementById("new-offer-section");
    form?.scrollIntoView({ behavior: "smooth", block: "start" });
    window.setTimeout(() => document.getElementById("offer-campaign")?.focus(), 200);
  }

  function toggleOne(id: string, checked: boolean) {
    setSelectedIds((prev) => (checked ? [...new Set([...prev, id])] : prev.filter((x) => x !== id)));
    bulkIntent.current = null;
    setBulkUncertain(false);
  }

  function toggleAll(checked: boolean) {
    setSelectedIds(checked ? endableOffers.map((o) => o.id) : []);
    bulkIntent.current = null;
    setBulkUncertain(false);
  }

  async function submitBulkEnd(event: React.FormEvent) {
    event.preventDefault();
    if (bulkBusy) return;
    setBulkMessage(null);
    setBulkFailures([]);

    if (!bulkIntent.current) {
      if (visibleSelectedIds.length === 0) {
        setBulkMessage({ tone: "warning", text: "Select at least one scheduled or live offer." });
        return;
      }
      if (!bulkReason.trim()) {
        setBulkMessage({ tone: "warning", text: "Give a reason. It is recorded in the audit trail." });
        document.getElementById("bulk-offer-reason")?.focus();
        return;
      }
    }

    setBulkBusy(true);
    bulkIntent.current ??= {
      key: newIdempotencyKey(),
      body: { offerIds: visibleSelectedIds, reason: bulkReason.trim() },
    };
    const current = bulkIntent.current;
    try {
      const data = await api<{ results: BulkEndOfferResult[] }>("/staff/offers/bulk-end", {
        method: "POST",
        idempotencyKey: current.key,
        body: current.body,
      });
      bulkIntent.current = null;
      setBulkUncertain(false);
      const okCount = data.results.filter((r) => r.ok).length;
      const failed = data.results.filter((r): r is Extract<BulkEndOfferResult, { ok: false }> => !r.ok);
      const noun = (n: number) => `${n} ${n === 1 ? "offer" : "offers"}`;
      const summary =
        failed.length === 0
          ? `${noun(okCount)} ended.`
          : okCount > 0
            ? `${noun(okCount)} ended. ${noun(failed.length)} not changed:`
            : `No offers ended. ${noun(failed.length)} not changed:`;
      setBulkMessage({ tone: failed.length === 0 ? "success" : "warning", text: summary });
      setBulkFailures(failed.map((r) => ({ id: r.offerId, title: titleById.get(r.offerId) ?? "Offer", text: r.message })));
      setSelectedIds(failed.map((r) => r.offerId));
      if (okCount > 0) {
        setBulkReason("");
        router.refresh();
      }
      announceStaff(summary);
    } catch (e) {
      const definitive = isDefiniteRejection(e);
      setBulkUncertain(!definitive);
      if (definitive) bulkIntent.current = null;
      const err = e instanceof ApiError ? e : null;
      setBulkMessage({
        tone: definitive ? "danger" : "warning",
        text: err?.message ?? "We could not confirm whether the offers ended. Choose “Check outcome” to retry with the same offers and reason.",
      });
    } finally {
      setBulkBusy(false);
    }
  }

  const activeCampaignSummary = useMemo(
    () => (activeCampaign ? campaigns.find((c) => c.name === activeCampaign) ?? null : null),
    [activeCampaign, campaigns],
  );

  const campaignHref = (name: string) => {
    const params = new URLSearchParams({ campaign: name });
    if (currentStatus === "ENDED" || currentStatus === "ALL") params.set("status", currentStatus);
    return `/staff/offers?${params.toString()}`;
  };

  return (
    <div className={styles.stack}>
      {canEdit && (endableOffers.length > 0 || bulkUncertain || bulkMessage || activeCampaignSummary) ? (
        <div className={styles.stack}>
          {activeCampaignSummary ? (
            <div className={styles.campaignBanner}>
              <div>
                <strong>{activeCampaignSummary.name}</strong>
                <span className="label-text muted">
                  {" · "}
                  {activeCampaignSummary.currentCount} current · {activeCampaignSummary.totalCount} total
                </span>
              </div>
              <Button
                variant="secondary"
                className={styles.compactBtn}
                onClick={() => {
                  const fresh = schedulePreset("now-7d");
                  const isCurrent = activeCampaignSummary.status !== "ENDED";
                  triggerPrefill({
                    campaign: activeCampaignSummary.name,
                    percentOff: activeCampaignSummary.percentOff,
                    startsAt: isCurrent ? isoToKigaliInput(activeCampaignSummary.startsAt) : fresh.startsAt,
                    endsAt: isCurrent ? isoToKigaliInput(activeCampaignSummary.endsAt) : fresh.endsAt,
                  });
                }}
              >
                Add products to {activeCampaignSummary.name}
              </Button>
            </div>
          ) : null}

          {bulkMessage ? (
            <Notice tone={bulkMessage.tone} title={bulkMessage.text} role={bulkMessage.tone === "danger" ? "alert" : "status"}>
              {bulkFailures.length > 0 ? (
                <ul className="u-m-0 u-indent">
                  {bulkFailures.map((f) => (
                    <li key={f.id}>
                      <strong>{f.title}</strong>: {f.text}
                    </li>
                  ))}
                </ul>
              ) : null}
            </Notice>
          ) : null}

          {endableOffers.length > 0 || bulkUncertain ? (
            <form onSubmit={submitBulkEnd} aria-label="End selected offers">
              <fieldset className={styles.bulkBar} disabled={bulkBusy}>
                <legend className="visually-hidden">End selected offers</legend>
                <span className={styles.bulkCount} aria-live="polite">
                  {visibleSelectedIds.length} of {endableOffers.length} selected on this page
                </span>
                <div className={styles.filterField}>
                  <label htmlFor="bulk-offer-reason" className="label-text">
                    Reason (recorded in the audit trail)
                  </label>
                  <input
                    id="bulk-offer-reason"
                    value={bulkReason}
                    disabled={bulkUncertain}
                    maxLength={500}
                    onChange={(e) => setBulkReason(e.target.value)}
                    className={styles.filterInput}
                    autoComplete="off"
                  />
                </div>
                <div className={styles.filterActions}>
                  <Button type="submit" variant="secondary" busy={bulkBusy} busyLabel="Ending">
                    {bulkUncertain ? "Check outcome" : "End selected"}
                  </Button>
                </div>
              </fieldset>
            </form>
          ) : null}
        </div>
      ) : null}

      <ul className={styles.mobileOfferList} aria-label="Offer cards">
        {offers.length === 0 ? (
          <li>{emptyText}</li>
        ) : (
          offers.map((o) => {
            const timing = describeOfferTiming(o, referenceNow);
            const endable = o.status !== "ENDED";
            const reduces = o.activeVariantCount > 0 && o.offerMinRwf < o.regularMinRwf;
            return (
              <li key={o.id}>
                <div className={styles.mobileOfferHead}>
                  {canEdit && endable ? (
                    <label className={styles.checkTarget}>
                      <input
                        type="checkbox"
                        disabled={bulkBusy || bulkUncertain}
                        checked={selectedSet.has(o.id)}
                        aria-label={`Select ${o.productTitle}`}
                        onChange={(e) => toggleOne(o.id, e.target.checked)}
                      />
                    </label>
                  ) : null}
                  {o.photoUrl ? (
                    <img
                      src={o.photoUrl}
                      alt=""
                      width={44}
                      height={44}
                      loading="lazy"
                      decoding="async"
                      className={styles.photoThumb}
                    />
                  ) : (
                    <span className={styles.photoPlaceholder} aria-hidden="true" />
                  )}
                  <div className={styles.mobileOfferTitle}>
                    <Link href={`/staff/catalog/${o.productId}`}>
                      <strong>{o.productTitle}</strong>
                    </Link>
                    <ProductMeta offer={o} />
                  </div>
                  <span className={`${styles.statusPill} ${o.status === "LIVE" ? styles.statusLive : ""}`}>
                    {o.endedEarly ? "Ended early" : STATUS_LABEL[o.status]}
                  </span>
                </div>

                {o.reviewFlags.length > 0 ? (
                  <div className={styles.promoBadges}>
                    {o.reviewFlags.map((f) => (
                      <span
                        key={f.code}
                        className={`${styles.offerBadge} ${f.tone === "danger" ? styles.offerBadgeDanger : styles.offerBadgeWarn}`}
                      >
                        {f.label}
                      </span>
                    ))}
                  </div>
                ) : null}

                <dl className={styles.mobileOfferMeta}>
                  <div>
                    <dt>Campaign</dt>
                    <dd>
                      <OfferCampaign offer={o} href={campaignHref(o.campaign)} />
                    </dd>
                  </div>
                  <div>
                    <dt>Discount &amp; price</dt>
                    <dd>
                      <strong>-{o.percentOff}%</strong>
                      {o.activeVariantCount > 0 ? (
                        <>
                          {" · "}
                          {reduces ? (
                            <>
                              <strong>{formatPriceRange(o.offerMinRwf, o.offerMaxRwf)}</strong>{" "}
                              <s className="muted">{formatPriceRange(o.regularMinRwf, o.regularMaxRwf)}</s>
                            </>
                          ) : (
                            <span>{formatPriceRange(o.regularMinRwf, o.regularMaxRwf)}</span>
                          )}
                        </>
                      ) : null}
                    </dd>
                  </div>
                  <div>
                    <dt>Starts</dt>
                    <dd>{formatOfferDateTime(o.startsAt, referenceNow)}</dd>
                  </div>
                  <div>
                    <dt>Ends</dt>
                    <dd>{formatOfferDateTime(o.endsAt, referenceNow)}</dd>
                  </div>
                </dl>

                <p className={`label-text ${timing.urgent ? "u-warning u-w-600" : "muted"}`}>{timing.text}</p>

                {canEdit && o.shopName !== null ? (
                  endable ? <div className={styles.row}><EndOfferDialog offer={o} /></div> : null
                ) : canEdit ? (
                  <div className={styles.row}>
                    {endable ? (
                      <>
                        <EditOfferDialog offer={o} />
                        <EndOfferDialog offer={o} />
                        <Button
                          variant="quiet"
                          className={styles.compactBtn}
                          onClick={() =>
                            triggerPrefill({
                              campaign: o.campaign,
                              percentOff: o.percentOff,
                              startsAt: isoToKigaliInput(o.startsAt),
                              endsAt: isoToKigaliInput(o.endsAt),
                            })
                          }
                        >
                          Reuse
                        </Button>
                      </>
                    ) : (
                      <Button
                        variant="secondary"
                        className={styles.compactBtn}
                        onClick={() => {
                          const fresh = schedulePreset("now-7d");
                          triggerPrefill({
                            campaign: o.campaign,
                            percentOff: o.percentOff,
                            startsAt: fresh.startsAt,
                            endsAt: fresh.endsAt,
                            productIds: [o.productId],
                          });
                        }}
                      >
                        Offer again
                      </Button>
                    )}
                  </div>
                ) : null}
              </li>
            );
          })
        )}
      </ul>

      <div className={`${styles.tableRegion} ${styles.offerTable}`} role="region" aria-label="Offers" tabIndex={0}>
        <table className={styles.table}>
          <thead>
            <tr>
              {canEdit ? (
                <th scope="col" className={styles.colSelect}>
                  {endableOffers.length > 0 ? (
                    <label className={styles.checkTarget}>
                      <input
                        disabled={bulkBusy || bulkUncertain}
                        ref={selectAllRef}
                        type="checkbox"
                        aria-label="Select all offers on this page"
                        onChange={(e) => toggleAll(e.target.checked)}
                      />
                    </label>
                  ) : null}
                </th>
              ) : null}
              <th scope="col">Product</th>
              <th scope="col">Campaign</th>
              <th scope="col" className={styles.num}>
                Discount &amp; price
              </th>
              <th scope="col">Window (Kigali)</th>
              <th scope="col">Status</th>
              {canEdit ? <th scope="col">Actions</th> : null}
            </tr>
          </thead>
          <tbody>
            {offers.length === 0 ? (
              <tr>
                <td colSpan={canEdit ? 7 : 6}>{emptyText}</td>
              </tr>
            ) : (
              offers.map((o) => {
                const timing = describeOfferTiming(o, referenceNow);
                const endable = o.status !== "ENDED";
                const reduces = o.activeVariantCount > 0 && o.offerMinRwf < o.regularMinRwf;
                return (
                  <tr key={o.id}>
                    {canEdit ? (
                      <td>
                        {endable ? (
                          <label className={styles.checkTarget}>
                            <input
                              type="checkbox"
                              disabled={bulkBusy || bulkUncertain}
                              checked={selectedSet.has(o.id)}
                              aria-label={`Select ${o.productTitle}`}
                              onChange={(e) => toggleOne(o.id, e.target.checked)}
                            />
                          </label>
                        ) : null}
                      </td>
                    ) : null}
                    <td>
                      <div className={styles.productCell}>
                        {o.photoUrl ? (
                          <img
                            src={o.photoUrl}
                            alt=""
                            width={44}
                            height={44}
                            loading="lazy"
                            decoding="async"
                            className={styles.photoThumb}
                          />
                        ) : (
                          <span className={styles.photoPlaceholder} aria-hidden="true" />
                        )}
                        <div>
                          <Link href={`/staff/catalog/${o.productId}`}>{o.productTitle}</Link>
                          <div>
                            <ProductMeta offer={o} />
                          </div>
                        </div>
                      </div>
                    </td>
                    <td>
                      <OfferCampaign offer={o} href={campaignHref(o.campaign)} />
                    </td>
                    <td className={styles.num}>
                      <div className={styles.offerPriceCell}>
                        <span
                          className={`${styles.offerBadge} ${
                            o.percentOff >= 50
                              ? styles.offerBadgeDanger
                              : o.percentOff > 20
                                ? styles.offerBadgeWarn
                                : ""
                          }`}
                        >
                          -{o.percentOff}%
                        </span>
                        {o.activeVariantCount === 0 ? (
                          <span className="label-text muted">No active variant</span>
                        ) : reduces ? (
                          <>
                            <strong>{formatPriceRange(o.offerMinRwf, o.offerMaxRwf)}</strong>
                            <s className="label-text muted">{formatPriceRange(o.regularMinRwf, o.regularMaxRwf)}</s>
                          </>
                        ) : (
                          <>
                            <span>{formatPriceRange(o.regularMinRwf, o.regularMaxRwf)}</span>
                            <span className="label-text u-warning">No drop after rounding</span>
                          </>
                        )}
                      </div>
                    </td>
                    <td>
                      <div className={styles.offerWindowCell}>
                        <span>
                          {formatOfferDateTime(o.startsAt, referenceNow)} →{" "}
                          {formatOfferDateTime(o.endsAt, referenceNow)}
                        </span>
                        <span className={`label-text ${timing.urgent ? "u-warning u-w-600" : "muted"}`}>
                          {timing.text}
                        </span>
                      </div>
                    </td>
                    <td>
                      <div className={styles.offerStatusCell}>
                        <span className={`${styles.statusPill} ${o.status === "LIVE" ? styles.statusLive : ""}`}>
                          {o.endedEarly ? "Ended early" : STATUS_LABEL[o.status]}
                        </span>
                        {o.reviewFlags.map((f) => (
                          <span
                            key={f.code}
                            className={`${styles.offerBadge} ${
                              f.tone === "danger" ? styles.offerBadgeDanger : styles.offerBadgeWarn
                            }`}
                          >
                            {f.label}
                          </span>
                        ))}
                      </div>
                    </td>
                    {canEdit ? (
                      <td>
                        <div className={styles.rowActions}>
                          {o.shopName !== null ? (
                            endable ? <EndOfferDialog offer={o} /> : null
                          ) : endable ? (
                            <>
                              <EditOfferDialog offer={o} />
                              <EndOfferDialog offer={o} />
                              <Button
                                variant="quiet"
                                className={styles.compactBtn}
                                aria-label={`Reuse campaign: ${o.campaign}`}
                                onClick={() =>
                                  triggerPrefill({
                                    campaign: o.campaign,
                                    percentOff: o.percentOff,
                                    startsAt: isoToKigaliInput(o.startsAt),
                                    endsAt: isoToKigaliInput(o.endsAt),
                                  })
                                }
                              >
                                Reuse
                              </Button>
                            </>
                          ) : (
                            <Button
                              variant="secondary"
                              className={styles.compactBtn}
                              aria-label={`Offer again: ${o.productTitle}`}
                              onClick={() => {
                                const fresh = schedulePreset("now-7d");
                                triggerPrefill({
                                  campaign: o.campaign,
                                  percentOff: o.percentOff,
                                  startsAt: fresh.startsAt,
                                  endsAt: fresh.endsAt,
                                  productIds: [o.productId],
                                });
                              }}
                            >
                              Offer again
                            </Button>
                          )}
                        </div>
                      </td>
                    ) : null}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {pagination}

      {canEdit ? (
        <OfferForm
          key={prefill ? `prefill-${prefill.key}` : "initial"}
          products={products}
          campaigns={campaigns}
          prefill={prefill}
        />
      ) : null}
    </div>
  );
}
