"use client";

import Link from "next/link";
import { PAYOUT_METHOD_LABEL } from "@/components/vendor/labels";
import { formatKigaliDateTime } from "@/messages";
import type { PayoutEligibleSeller, StaffPayoutItem } from "@/modules/payouts/read";
import { formatRwf } from "@/modules/shared/money";
import { ActionDialog } from "./ActionDialog";
import {
  heldLine,
  PAYOUT_STATE_LABEL,
  PAYOUT_STATE_SHORT,
  PAYOUT_STATE_TONE,
  payoutApprovalMode,
  payableNow,
  payoutOutcomeOptions,
  reserveBlocker,
  SECOND_REVIEWER_HINT,
  type PayoutFilterState,
} from "./marketplace-labels";
import { describePayoutError, payoutRequest } from "./payout-request";
import { StatusPill } from "./StatusPill";
import styles from "./Staff.module.css";
import local from "./Marketplace.module.css";

// Staff -> Finance -> seller payouts (Phase 2 M3b-2, spec §7.3, contract CC-54): what each approved
// marketplace shop is owed, and the payout queue. A payout is reserved as a draft, approved by a
// second person, sent by Finance outside this app and then recorded here. Every refusal carries a
// payout code, shown in plain English (marketplace-labels.ts). Destinations are masked throughout.

export type FinancePayoutsPanelProps = {
  sellers: PayoutEligibleSeller[];
  payouts: StaffPayoutItem[];
  /** The state the queue is filtered to; null for every state. */
  stateFilter: PayoutFilterState | null;
  /** One link per filter, "All" first, built by the page so the other queues keep their place. */
  filters: { state: PayoutFilterState | null; href: string }[];
  /** The next page of the queue, when there is one. */
  moreHref: string | null;
  currentStaffId: string;
  isAdmin: boolean;
  /** payouts.execute: reserve, approve, cancel and record outcomes. Without it the panel is read-only. */
  canExecute: boolean;
};

const NO_IDENTIFIERS = "Do not include phone numbers, ID numbers or account numbers.";

/** A balance may be below zero (the shop owes BeautyBOX): formatRwf takes no negative amount. */
const signedRwf = (amount: number) => (amount < 0 ? `−${formatRwf(-amount)}` : formatRwf(amount));

const destinationOf = (seller: PayoutEligibleSeller) =>
  seller.payoutDestinationMasked ? `${PAYOUT_METHOD_LABEL[seller.payoutMethod ?? ""] ?? "Payout"} ${seller.payoutDestinationMasked}` : null;

function SellerChecks({ seller }: { seller: PayoutEligibleSeller }) {
  return (
    <div className={local.pills}>
      {seller.payoutDestinationMasked ? (
        seller.payoutDestinationVerifiedAt ? (
          <StatusPill tone="ok">Verified</StatusPill>
        ) : (
          <StatusPill tone="warn">Not verified</StatusPill>
        )
      ) : null}
      {seller.shopClosed ? <StatusPill>Shop closed</StatusPill> : null}
      {seller.payoutHoldActive ? <StatusPill tone="warn">Payouts on hold</StatusPill> : null}
      {seller.hasOutstandingPayout ? <StatusPill>Payout in progress</StatusPill> : null}
      {seller.maturedRwf < 0 ? <StatusPill tone="danger">Owes BeautyBOX</StatusPill> : null}
    </div>
  );
}

function ReservePayout({ seller }: { seller: PayoutEligibleSeller }) {
  const blocker = reserveBlocker(seller);
  if (blocker) return <p className={local.hint}>{blocker}</p>;
  const held = heldLine(seller);
  const payable = formatRwf(payableNow(seller));
  return (
    <ActionDialog
      triggerLabel="Reserve payout"
      triggerAriaLabel={`Reserve payout for ${seller.sellerName}`}
      title={`Reserve a payout for ${seller.sellerName}`}
      summary={[
        `${seller.sellerName} · ready to pay ${formatRwf(seller.maturedRwf)}`,
        ...(held ? [held] : []),
        `It will be paid to ${destinationOf(seller)}.`,
        "This sets the money aside as a draft payout. Nothing is sent yet: a second reviewer approves it first.",
      ]}
      endpoint="/staff/payouts"
      staticBody={{ sellerId: seller.sellerId }}
      fields={[{ name: "amountRwf", label: "Amount (RWF)", kind: "amount", optional: true, help: held ? `Leave blank to pay all that can be paid now, ${payable}.` : `Leave blank to pay the full ready balance, ${payable}.` }]}
      confirmLabel="Reserve payout"
      successMessage={`Payout for ${seller.sellerName} reserved as a draft.`}
      request={payoutRequest}
      describeError={describePayoutError}
    />
  );
}

function PayoutActions({ payout, currentStaffId, isAdmin }: { payout: StaffPayoutItem; currentStaffId: string; isAdmin: boolean }) {
  const line = `${payout.sellerName} · ${formatRwf(payout.amountRwf)} · to ${payout.destinationMasked}`;
  const named = `${formatRwf(payout.amountRwf)} to ${payout.sellerName}`;
  if (payout.state === "DRAFT") {
    const mode = payoutApprovalMode({ createdByStaffId: payout.createdByStaffId, currentStaffId, isAdmin });
    return (
      <div className={styles.stack}>
        <div className={local.actions}>
          {mode === "SECOND_REVIEWER_NEEDED" ? null : (
            <ActionDialog
              alert
              triggerLabel="Approve payout"
              triggerVariant="primary"
              triggerAriaLabel={`Approve payout of ${named}`}
              title={`Approve the payout of ${named}`}
              summary={[
                line,
                "Once approved, this payout is ready to be paid. Send the transfer, then record the outcome here.",
                ...(mode === "SOLO_ADMIN_NOTE" ? ["You reserved this payout yourself. An administrator may approve alone only when no second reviewer is available, and must say why."] : []),
              ]}
              endpoint={`/staff/payouts/${payout.id}/approve`}
              staticBody={{ expectedVersion: payout.version }}
              fields={mode === "SOLO_ADMIN_NOTE" ? [{ name: "soloApprovalNote", label: "Why you are approving your own payout", kind: "textarea", help: NO_IDENTIFIERS }] : []}
              confirmLabel="Approve payout"
              successMessage={`Payout of ${named} approved.`}
              request={payoutRequest}
              describeError={describePayoutError}
            />
          )}
          <ActionDialog
            triggerLabel="Cancel draft"
            triggerAriaLabel={`Cancel draft payout of ${named}`}
            title={`Cancel the draft payout of ${named}`}
            summary={[line, `Nothing was sent. The ${formatRwf(payout.amountRwf)} goes back to the shop's ready balance.`]}
            endpoint={`/staff/payouts/${payout.id}/resolve`}
            staticBody={{ expectedVersion: payout.version, outcome: "CANCELLED" }}
            fields={[{ name: "note", label: "Why it is cancelled", kind: "textarea", help: NO_IDENTIFIERS }]}
            confirmLabel="Cancel draft"
            successMessage={`Draft payout of ${named} cancelled.`}
            request={payoutRequest}
            describeError={describePayoutError}
          />
        </div>
        {mode === "SECOND_REVIEWER_NEEDED" ? <p className={local.hint}>{SECOND_REVIEWER_HINT}</p> : null}
      </div>
    );
  }
  const outcomes = payoutOutcomeOptions(payout.state);
  if (outcomes.length === 0) return null;
  return (
    <div className={local.actions}>
      <ActionDialog
        alert
        triggerLabel="Record outcome"
        triggerVariant={payout.state === "PROCESSING" ? "primary" : "secondary"}
        triggerAriaLabel={`Record outcome of the payout of ${named}`}
        title={`Record the outcome of the payout of ${named}`}
        summary={[
          line,
          "Record what happened to this transfer. Paid and Failed are final and cannot be changed afterwards. Failed returns the money to the shop's ready balance.",
        ]}
        endpoint={`/staff/payouts/${payout.id}/resolve`}
        staticBody={{ expectedVersion: payout.version }}
        fields={[
          { name: "outcome", label: "What happened", kind: "select", options: outcomes },
          { name: "providerReference", label: "Transfer reference", optional: true, help: "Needed when the payout was paid: the reference from the bank or mobile money statement." },
          { name: "note", label: "Note", kind: "textarea", help: NO_IDENTIFIERS },
        ]}
        checkBody={(body): Record<string, string> => (body.outcome === "PAID" && !body.providerReference ? { providerReference: "Enter the transfer reference before marking this payout as paid." } : {})}
        confirmLabel="Record outcome"
        successMessage={`Outcome recorded for the payout of ${named}.`}
        request={payoutRequest}
        describeError={describePayoutError}
      />
    </div>
  );
}

function PayoutStatus({ payout }: { payout: StaffPayoutItem }) {
  return (
    <div className={styles.stack}>
      <div className={local.pills}>
        <StatusPill tone={PAYOUT_STATE_TONE[payout.state] ?? "plain"}>{PAYOUT_STATE_LABEL[payout.state] ?? payout.state}</StatusPill>
      </div>
      {payout.failureNote ? <span className="label-text muted">{payout.failureNote}</span> : null}
    </div>
  );
}

export function FinancePayoutsPanel({ sellers, payouts, stateFilter, filters, moreHref, currentStaffId, isAdmin, canExecute }: FinancePayoutsPanelProps) {
  return (
    <>
      <section className={styles.stack} aria-labelledby="balances-title">
        <h2 id="balances-title" className="section-title">
          Seller balances ({sellers.length})
        </h2>
        <p className="muted">
          Approved marketplace shops and what each is owed. Money becomes ready to pay once its hold after delivery ends. Shops that are suspended or closed are not listed here, even when they still have a balance: open such a shop from Seller shops to see it.
        </p>
        {sellers.length >= 100 ? <p className={local.hint}>Showing the first 100 shops, largest ready balance first.</p> : null}
        {sellers.length === 0 ? (
          <p className="muted">No approved marketplace shop yet.</p>
        ) : (
          <>
            <ul className={local.cards} aria-labelledby="balances-title">
              {sellers.map((seller) => (
                <li key={seller.sellerId}>
                  <p className={local.cardTitle}>
                    <Link className={local.target} href={`/staff/vendors/${seller.sellerId}`}>
                      {seller.sellerName}
                    </Link>
                  </p>
                  <SellerChecks seller={seller} />
                  <dl className={local.cardFacts}>
                    <div>
                      <dt>Ready to pay</dt>
                      <dd className={local.money}>{signedRwf(seller.maturedRwf)}</dd>
                    </div>
                    {seller.heldForReturnsRwf > 0 ? (
                      <>
                        <div>
                          <dt>Held for return requests</dt>
                          <dd className={local.money}>{formatRwf(seller.heldForReturnsRwf)}</dd>
                        </div>
                        <div>
                          <dt>Can be paid now</dt>
                          <dd className={local.money}>{formatRwf(payableNow(seller))}</dd>
                        </div>
                      </>
                    ) : null}
                    <div>
                      <dt>Still on hold</dt>
                      <dd className={local.money}>{signedRwf(seller.pendingRwf)}</dd>
                    </div>
                    <div>
                      <dt>Payout account</dt>
                      <dd className="tabular">{destinationOf(seller) ?? "Not set"}</dd>
                    </div>
                  </dl>
                  {canExecute ? (
                    <div className={local.actions}>
                      <ReservePayout seller={seller} />
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
            <div className={`${styles.tableRegion} ${local.tableOnly}`} role="region" aria-label="Seller balances" tabIndex={0}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th scope="col">Shop</th>
                    <th scope="col" className={styles.num}>
                      Ready to pay
                    </th>
                    <th scope="col" className={styles.num}>
                      Still on hold
                    </th>
                    <th scope="col">Payout account</th>
                    <th scope="col">Checks</th>
                    {canExecute ? (
                      <th scope="col">
                        <span className="visually-hidden">Actions</span>
                      </th>
                    ) : null}
                  </tr>
                </thead>
                <tbody>
                  {sellers.map((seller) => (
                    <tr key={seller.sellerId}>
                      <td>
                        <Link className={local.target} href={`/staff/vendors/${seller.sellerId}`}>
                          {seller.sellerName}
                        </Link>
                      </td>
                      <td className={styles.num}>
                        {signedRwf(seller.maturedRwf)}
                        {seller.heldForReturnsRwf > 0 ? (
                          <>
                            <br />
                            <span className="label-text muted">Held for return requests {formatRwf(seller.heldForReturnsRwf)}</span>
                            <br />
                            <span className="label-text muted">Can be paid now {formatRwf(payableNow(seller))}</span>
                          </>
                        ) : null}
                      </td>
                      <td className={styles.num}>{signedRwf(seller.pendingRwf)}</td>
                      <td className="tabular">{destinationOf(seller) ?? "Not set"}</td>
                      <td>
                        <SellerChecks seller={seller} />
                      </td>
                      {canExecute ? (
                        <td>
                          <ReservePayout seller={seller} />
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>

      <section className={styles.stack} aria-labelledby="payouts-title">
        <h2 id="payouts-title" className="section-title">
          Seller payouts queue
        </h2>
        <nav aria-label="Payout status filter">
          <ul className={local.filters}>
            {filters.map((filter) => (
              <li key={filter.state ?? "ALL"}>
                <Link href={filter.href} aria-current={filter.state === stateFilter ? "true" : undefined}>
                  {filter.state ? PAYOUT_STATE_SHORT[filter.state] : "All"}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        {payouts.length === 0 ? (
          <p className="muted">{stateFilter ? `No payouts with the status ${PAYOUT_STATE_SHORT[stateFilter]!.toLowerCase()}.` : "No payouts yet."}</p>
        ) : (
          <>
            <ul className={local.cards} aria-labelledby="payouts-title">
              {payouts.map((payout) => (
                <li key={payout.id}>
                  <p className={local.cardTitle}>
                    <Link className={local.target} href={`/staff/vendors/${payout.sellerId}`}>
                      {payout.sellerName}
                    </Link>
                  </p>
                  <PayoutStatus payout={payout} />
                  <dl className={local.cardFacts}>
                    <div>
                      <dt>Amount</dt>
                      <dd className={local.money}>{formatRwf(payout.amountRwf)}</dd>
                    </div>
                    <div>
                      <dt>Payout account</dt>
                      <dd className="tabular">{payout.destinationMasked}</dd>
                    </div>
                    <div>
                      <dt>Reserved</dt>
                      <dd>{formatKigaliDateTime(payout.createdAt)}</dd>
                    </div>
                    <div>
                      <dt>Finished</dt>
                      <dd>{payout.resolvedAt ? formatKigaliDateTime(payout.resolvedAt) : "—"}</dd>
                    </div>
                    <div>
                      <dt>Transfer reference</dt>
                      <dd className={local.reference}>{payout.providerReference ?? "—"}</dd>
                    </div>
                  </dl>
                  {canExecute ? <PayoutActions payout={payout} currentStaffId={currentStaffId} isAdmin={isAdmin} /> : null}
                </li>
              ))}
            </ul>
            <div className={`${styles.tableRegion} ${local.tableOnly}`} role="region" aria-label="Seller payouts queue" tabIndex={0}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th scope="col">Shop</th>
                    <th scope="col" className={styles.num}>
                      Amount
                    </th>
                    <th scope="col">Status</th>
                    <th scope="col">Payout account</th>
                    <th scope="col">Reserved</th>
                    <th scope="col">Finished</th>
                    <th scope="col">Transfer reference</th>
                    {canExecute ? (
                      <th scope="col">
                        <span className="visually-hidden">Actions</span>
                      </th>
                    ) : null}
                  </tr>
                </thead>
                <tbody>
                  {payouts.map((payout) => (
                    <tr key={payout.id}>
                      <td>
                        <Link className={local.target} href={`/staff/vendors/${payout.sellerId}`}>
                          {payout.sellerName}
                        </Link>
                      </td>
                      <td className={styles.num}>{formatRwf(payout.amountRwf)}</td>
                      <td>
                        <PayoutStatus payout={payout} />
                      </td>
                      <td className="tabular">{payout.destinationMasked}</td>
                      <td>{formatKigaliDateTime(payout.createdAt)}</td>
                      <td>{payout.resolvedAt ? formatKigaliDateTime(payout.resolvedAt) : "—"}</td>
                      <td className={local.reference}>{payout.providerReference ?? "—"}</td>
                      {canExecute ? (
                        <td>
                          <PayoutActions payout={payout} currentStaffId={currentStaffId} isAdmin={isAdmin} />
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
        {moreHref ? (
          <Link className={local.target} href={moreHref}>
            More payouts
          </Link>
        ) : null}
      </section>
    </>
  );
}
