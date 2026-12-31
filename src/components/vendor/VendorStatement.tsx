"use client";

import { Download, Printer } from "lucide-react";
import { Button } from "@/components/ui/Button";
import type { SellerStatement } from "@/modules/ledger/statements";
import { formatSignedRwf, MONEY_COPY } from "./money-labels";
import { kigaliDateTime } from "./order-labels";
import { StatementOpenPill } from "./OrderStatePill";
import { STATEMENT_COPY as copy, statementLineLabel, statementSummary } from "@/modules/ledger/statement-wording";
import styles from "./Vendor.module.css";
import local from "./VendorStatement.module.css";

/**
 * One month of the shop's statement: the totals from the opening to the closing balance, then what
 * moved it. It prints on A4 as it is (the print dialog can save it as a PDF), without the workspace
 * frame. Nothing about a shopper is shown. The download asks for the shop this screen was opened for
 * (409 ACCOUNT_CHANGED if another account has signed in since).
 */
export function VendorStatement({ sellerId, statement, formerSellerId }: { sellerId: string; statement: SellerStatement; formerSellerId?: string }) {
  // An earlier, closed shop of the same sign-in (DR-223): the file is asked for that shop.
  const former = formerSellerId ? `&formerSellerId=${encodeURIComponent(formerSellerId)}` : "";
  const summary = statementSummary(statement);
  return (
    <div className={`${styles.stack} ${local.statement}`}>
      <div className={styles.titleRow}>
        <h1 className="page-title">{copy.title(statement.month)}</h1>
        <Button variant="secondary" className={local.screenOnly} onClick={() => window.print()}>
          <Printer size={18} aria-hidden="true" /> {copy.print}
        </Button>
      </div>
      <p className="u-w-700">{statement.shopName}</p>
      {statement.isOpen ? <p><StatementOpenPill /></p> : null}
      <p className={`label-text ${styles.lead}`}>{copy.notInvoice}</p>
      <p className={local.screenOnly}>
        <a className={`${styles.actionLink} ${local.download}`} href={`/api/v1/vendor/statements/${statement.month}/csv?expectedSellerId=${encodeURIComponent(sellerId)}${former}`} download>
          <Download size={18} aria-hidden="true" /> {copy.download}
        </a>
      </p>

      <section className={`${styles.fieldset} ${local.keep}`} aria-labelledby="statement-summary-title">
        <h2 id="statement-summary-title" className="section-title">{copy.summary}</h2>
        <dl className={styles.amounts}>
          {summary.map(({ label, amountRwf }, index) => (
            <div key={label} className={index === summary.length - 1 ? "u-w-700" : undefined}>
              <dt>{label}</dt>
              <dd className={amountRwf < 0 ? "u-danger" : undefined}>{formatSignedRwf(amountRwf)}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className={styles.fieldset} aria-labelledby="statement-activity-title">
        <h2 id="statement-activity-title" className="section-title">{copy.activity}</h2>
        {statement.lines.length === 0 ? (
          <p>{copy.noLines}</p>
        ) : (
          <ul className={styles.lineList}>
            {statement.lines.map((line, index) => (
              // A statement's lines never reorder, and two can share a moment and a type.
              <li key={index} className={`${styles.lineItem} ${local.keep}`}>
                <div className={styles.lineText}>
                  <strong>{statementLineLabel(line.type)}</strong>
                  {line.orderReference ? <span className="label-text tabular">{MONEY_COPY.forOrder(line.orderReference)}</span> : null}
                  <span className={`label-text tabular ${styles.lead}`}>{kigaliDateTime(line.at)}</span>
                  {line.note ? <span className="label-text">{MONEY_COPY.note(line.note)}</span> : null}
                </div>
                <span className={`${styles.lineTotal} ${line.amountRwf < 0 ? "u-danger" : ""}`}>{formatSignedRwf(line.amountRwf, true)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
