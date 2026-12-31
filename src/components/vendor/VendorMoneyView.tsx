"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { api } from "@/lib/api-client";
import type { StatementMonth } from "@/modules/ledger/statements";
import type { VendorMoney } from "@/modules/vendors/money";
import { PAYOUT_METHOD_LABEL, VENDOR_EMPTY } from "./labels";
import { balanceAmount, formatSignedRwf, holdExplanation, ledgerTypeLabel, maturedHelp, MONEY_COPY as copy, PAYOUT_ACCOUNT_COPY, waitsForReturn } from "./money-labels";
import { kigaliDateTime, kigaliTime, orderProblem } from "./order-labels";
import { PayoutAccountPill, PayoutStatePill, StatementOpenPill } from "./OrderStatePill";
import { STATEMENT_COPY, statementMonthLabel } from "@/modules/ledger/statement-wording";
import styles from "./Vendor.module.css";

type StatementMonths = { month: StatementMonth; isOpen: boolean }[];

function Balance({ title, amountRwf, waits, help }: { title: string; amountRwf: number; waits?: string | null; help: string }) {
  const amount = balanceAmount(amountRwf);
  return (
    <div className={styles.balanceCard}>
      <h3 className="label-text u-w-700">{title}</h3>
      <p className={`${styles.balanceAmount} ${amount.negative ? "u-danger" : ""}`}>{amount.text}</p>
      {waits ? <p className="label-text tabular">{waits}</p> : null}
      <p className={`label-text tabular ${styles.lead}`}>{help}</p>
    </div>
  );
}

/**
 * The shop's own money: what BeautyBOX owes it, what is still held, its payout account, its latest
 * balance activity and payouts, and its monthly statements. The server sends the first reading;
 * Refresh reads GET /vendor/money and /vendor/statements for the account this screen was opened
 * for (409 ACCOUNT_CHANGED otherwise). One of them failing does not hold back the other.
 * Nothing about a shopper is shown, and the payout account only as the server masked it. A closed shop's owner
 * reads the same screen under /vendor/closed, so the statements open there (statementsPath). Where the reader is the
 * owner, the page says where the payout account is changed (payoutAccountPath, DR-222).
 */
export function VendorMoneyView({
  sellerId, initial, months, at, statementsPath = "/vendor/statements", closed = false, payoutAccountPath, formerSellerId, title = copy.title, note,
}: {
  sellerId: string; initial: VendorMoney; months: StatementMonths; at: string; statementsPath?: string; closed?: boolean; payoutAccountPath?: string;
  /** An earlier, closed shop of the same sign-in is read in place of the session's shop (DR-223); the page names it in `title`. */
  formerSellerId?: string; title?: string;
  /** Said straight under the title, before the figures: what kind of shop this is when it is not the seller's current one. */
  note?: React.ReactNode;
}) {
  const [money, setMoney] = useState(initial);
  const [statements, setStatements] = useState(months);
  const [loadedAt, setLoadedAt] = useState(at);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [listProblem, setListProblem] = useState<string | null>(null);
  const [stopped, setStopped] = useState(false);
  const sending = useRef(false);

  async function refresh() {
    if (sending.current || stopped) return;
    sending.current = true;
    setBusy(true);
    setProblem(null);
    setListProblem(null);
    const query = `expectedSellerId=${encodeURIComponent(sellerId)}` + (formerSellerId ? `&formerSellerId=${encodeURIComponent(formerSellerId)}` : "");
    const [fresh, list] = await Promise.allSettled([
      api<VendorMoney>(`/vendor/money?${query}`),
      api<{ items: StatementMonths }>(`/vendor/statements?${query}`),
    ]);
    const refused = fresh.status === "rejected" ? orderProblem(fresh.reason) : null;
    const listRefused = list.status === "rejected" ? orderProblem(list.reason) : null;
    // Signed out, or another account: whichever answer says so, nothing on this screen is refreshed any more.
    const stop = [refused, listRefused].find((answer) => answer?.stopped);
    if (stop) {
      setProblem(stop.message);
      setStopped(true);
    } else {
      if (fresh.status === "fulfilled") {
        setMoney(fresh.value);
        setLoadedAt(new Date().toISOString());
      }
      if (list.status === "fulfilled") setStatements(list.value.items);
      setProblem(refused?.message ?? null);
      setListProblem(listRefused?.message ?? null);
    }
    sending.current = false;
    setBusy(false);
  }

  const { balances, payoutDestination: account } = money;
  return (
    <div className={styles.stack}>
      <div className={styles.titleRow}>
        <h1 className="page-title">{title}</h1>
        <Button variant="secondary" disabled={stopped} busy={busy} busyLabel={copy.refreshing} onClick={() => void refresh()}>
          <RefreshCw size={18} aria-hidden="true" /> {copy.refresh}
        </Button>
      </div>
      {note}
      <p role="status" className={`label-text tabular ${styles.lead}`}>{copy.updated(kigaliTime(loadedAt))}</p>

      {problem ? (
        <Notice tone="danger" title={stopped ? copy.stoppedTitle : problem} role="alert"
          actions={stopped ? <Button variant="secondary" onClick={() => window.location.reload()}>{copy.reload}</Button> : undefined}>
          {stopped ? <p>{problem}</p> : null}
        </Notice>
      ) : null}
      {money.payoutHoldActive ? (
        <Notice tone="warning" title={copy.holdTitle}>
          <p>{copy.holdBody}</p>
        </Notice>
      ) : null}
      {money.negativeBalanceSince ? (
        <Notice tone="warning" title={copy.belowZeroTitle}>
          <p>{closed ? copy.belowZeroClosed : copy.belowZero}</p>
        </Notice>
      ) : null}

      <section className={styles.stack} aria-labelledby="money-balances-title">
        <h2 id="money-balances-title" className="section-title">{copy.balances}</h2>
        <div className={styles.balanceGrid}>
          <Balance
            title={copy.matured}
            amountRwf={balances.maturedRwf}
            waits={waitsForReturn(money.heldForReturnsRwf)}
            help={maturedHelp(balances.maturedRwf, money.payoutHoldActive, money.heldForReturnsRwf, closed)}
          />
          <Balance title={copy.pending} amountRwf={balances.pendingRwf} help={holdExplanation(money.holdHours, money.fastPayoutEnabled)} />
          <Balance title={copy.total} amountRwf={balances.totalRwf} help={copy.totalHelp} />
        </div>
      </section>

      <section className={styles.fieldset} aria-labelledby="money-account-title">
        <h2 id="money-account-title" className="section-title">{copy.account}</h2>
        {account ? (
          <>
            <PayoutAccountPill verified={account.verifiedAt !== null} />
            {account.verifiedAt === null ? <p className={`label-text ${styles.lead}`}>{copy.unverifiedHelp}</p> : null}
            <dl className={styles.facts}>
              <div><dt>{copy.accountMethod}</dt><dd>{PAYOUT_METHOD_LABEL[account.method] ?? "Payout account"}</dd></div>
              <div><dt>{copy.accountNumber}</dt><dd className="tabular">{account.destinationMasked}</dd></div>
              <div><dt>{copy.accountHolder}</dt><dd>{account.accountHolderName}</dd></div>
            </dl>
          </>
        ) : (
          <p>{formerSellerId ? copy.noAccountEarlier : copy.noAccount}</p>
        )}
        {payoutAccountPath ? (
          <p>
            <Link href={payoutAccountPath} className={styles.actionLink}>{account ? PAYOUT_ACCOUNT_COPY.change : PAYOUT_ACCOUNT_COPY.add}</Link>
          </p>
        ) : null}
      </section>

      <section className={styles.fieldset} aria-labelledby="money-activity-title">
        <h2 id="money-activity-title" className="section-title">{copy.activity}</h2>
        {money.recentEntries.length === 0 ? (
          <p>{VENDOR_EMPTY.money.body}</p>
        ) : (
          <ul className={styles.lineList}>
            {money.recentEntries.map((entry) => (
              <li key={entry.id} className={styles.lineItem}>
                <div className={styles.lineText}>
                  <strong>{ledgerTypeLabel(entry.type)}</strong>
                  {entry.orderReference ? <span className="label-text tabular">{copy.forOrder(entry.orderReference)}</span> : null}
                  <span className={`label-text tabular ${styles.lead}`}>{kigaliDateTime(entry.createdAt)}</span>
                  {entry.amountRwf > 0 && Date.parse(entry.availableAt) > Date.parse(loadedAt) ? (
                    <span className="label-text tabular">{copy.heldUntil(kigaliDateTime(entry.availableAt))}</span>
                  ) : null}
                  {entry.note ? <span className="label-text">{copy.note(entry.note)}</span> : null}
                </div>
                <span className={`${styles.lineTotal} ${entry.amountRwf < 0 ? "u-danger" : ""}`}>{formatSignedRwf(entry.amountRwf, true)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className={styles.fieldset} aria-labelledby="money-payouts-title">
        <h2 id="money-payouts-title" className="section-title">{copy.payouts}</h2>
        {money.recentPayouts.length === 0 ? (
          <p>{copy.noPayouts}</p>
        ) : (
          <ul className={styles.lineList}>
            {money.recentPayouts.map((payout) => (
              <li key={payout.id} className={styles.lineItem}>
                <div className={styles.lineText}>
                  <PayoutStatePill state={payout.state} />
                  <span className="label-text tabular">{copy.payoutTo(payout.destinationMasked)}</span>
                  <span className={`label-text tabular ${styles.lead}`}>
                    {payout.resolvedAt ? copy.payoutFinished(kigaliDateTime(payout.resolvedAt)) : copy.payoutStarted(kigaliDateTime(payout.createdAt))}
                  </span>
                  {payout.state === "PAID" && payout.providerReference ? (
                    <span className="label-text tabular">{copy.payoutReference(payout.providerReference)}</span>
                  ) : null}
                  {payout.state === "FAILED" && payout.failureNote ? <span className="label-text">{copy.payoutFailure(payout.failureNote)}</span> : null}
                </div>
                <span className={styles.lineTotal}>{formatSignedRwf(payout.amountRwf)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className={styles.fieldset} aria-labelledby="money-statements-title">
        <h2 id="money-statements-title" className="section-title">{STATEMENT_COPY.listTitle}</h2>
        {listProblem ? (
          <Notice tone="danger" title={copy.statementsProblem} role="alert">
            <p>{listProblem}</p>
          </Notice>
        ) : null}
        {statements.length === 0 ? (
          <p>{STATEMENT_COPY.listEmpty}</p>
        ) : (
          <ul className={styles.lineList}>
            {statements.map(({ month, isOpen }) => (
              <li key={month} className={styles.lineItem}>
                <Link href={`${statementsPath}/${month}`} className={styles.actionLink}>{statementMonthLabel(month)}</Link>
                {isOpen ? <StatementOpenPill /> : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
