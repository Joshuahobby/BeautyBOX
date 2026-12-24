import type { SellerStatement, StatementLineType, StatementMonth } from "./statements";

// Wording of the ledger and the monthly statement (Phase 2 M4a, DR-202), shared by the seller's
// screens and the CSV a seller or Finance downloads. Plain module with no server code, checked in
// tests/unit/phase2-m3b2-vendor-ui.test.ts. Wording for the founder to adjust here.

/** What moved the shop's balance, in words a seller recognises. */
export const LEDGER_TYPE_LABEL: Record<string, string> = {
  EARNING: "Order earning",
  RETURN_CLAWBACK: "Return adjustment",
  RETURN_COLLECTION_FEE: "Return collection fee",
  RETURN_DELIVERY_REFUND: "Delivery fee refunded for a return",
  PAYOUT_DEBIT: "Payout reserved",
  PAYOUT_REVERSAL: "Payout returned to balance",
  MANUAL_ADJUSTMENT: "Adjustment",
};

export const ledgerTypeLabel = (type: string) => LEDGER_TYPE_LABEL[type] ?? "Balance update";

const monthFormat = new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });

/** "December 2026". */
export const statementMonthLabel = (month: StatementMonth) => monthFormat.format(new Date(`${month}-01T00:00:00Z`));

export const STATEMENT_COPY = {
  listTitle: "Monthly statements",
  listEmpty: "Your first statement appears after the first activity on your balance.",
  title: (month: StatementMonth) => `Statement for ${statementMonthLabel(month)}`,
  open: "So far this month",
  notInvoice: "This is a record of your BeautyBOX sales and payouts. It is not a tax invoice.",
  summary: "Summary",
  activity: "Activity",
  noLines: "Nothing moved your balance in this month.",
  print: "Print or save as PDF",
  download: "Download spreadsheet (CSV)",
  back: "Back to Money",
} as const;

export const statementLineLabel = (type: StatementLineType) =>
  type === "SALE" ? "Sale" : type === "FEE" ? "BeautyBOX fee" : ledgerTypeLabel(type);

/** The statement's totals in reading order: the opening balance, what moved it, the closing balance. */
export function statementSummary(statement: SellerStatement): { label: string; amountRwf: number }[] {
  return [
    { label: "Opening balance", amountRwf: statement.openingRwf },
    { label: "Sales", amountRwf: statement.salesRwf },
    { label: "BeautyBOX fees", amountRwf: statement.feesRwf },
    { label: "Returns (after BeautyBOX fee)", amountRwf: statement.returnsRwf },
    { label: "Return collection fees", amountRwf: statement.collectionFeesRwf },
    { label: "Delivery fees refunded", amountRwf: statement.deliveryRefundsRwf },
    { label: "Adjustments", amountRwf: statement.adjustmentsRwf },
    { label: "Payouts", amountRwf: statement.payoutsRwf },
    { label: "Closing balance", amountRwf: statement.closingRwf },
  ];
}
