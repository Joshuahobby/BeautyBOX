import "server-only";
import { z } from "zod";
import { Prisma, type LedgerEntryType } from "@/generated/prisma/client";
import { db, transaction, type Tx } from "@/server/db";
import { now } from "@/modules/shared/clock";
import { notFound } from "@/modules/shared/errors";
import { toSignedRwf } from "@/modules/shared/money";
import { signedSum, type SignedRwf } from "@/modules/shared/money-split";

// A shop's monthly statement (Phase 2 M4a, DR-202), computed on request from the append-only
// seller ledger by the Kigali calendar month of each entry's created_at. It is not a tax invoice.
//
// A closed month closes on the sum of the entries written before its end. Only the running month
// closes on the shop's balance today.
//
// The shop, the opening balance and the month's entries are read at one moment (one snapshot), so
// money that moves while a statement opens is in all of it or in none of it.
//
// Zero leak, as on the Money screen: a line carries the shop's own slice reference and the ledger
// note, never the shopper's order, recipient or address, and no payout destination is read here.

/** A Kigali calendar month, such as "2026-12". */
export type StatementMonth = `${number}-${string}`;

/** An earning is shown as two lines, the sale and BeautyBOX's fee, which add up to it. */
export type StatementLineType = "SALE" | "FEE" | Exclude<LedgerEntryType, "EARNING">;

export type StatementLine = {
  at: string;
  type: StatementLineType;
  /** The shop's own order reference, when the line belongs to one. */
  orderReference: string | null;
  note: string | null;
  /** Whole RWF. Money taken from the shop's balance is negative. */
  amountRwf: number;
};

/** Every total is signed: openingRwf plus all of them is closingRwf. */
export type SellerStatement = {
  shopName: string;
  month: StatementMonth;
  isOpen: boolean;
  openingRwf: number;
  salesRwf: number;
  feesRwf: number;
  returnsRwf: number;
  collectionFeesRwf: number;
  deliveryRefundsRwf: number;
  adjustmentsRwf: number;
  payoutsRwf: number;
  closingRwf: number;
  lines: StatementLine[];
};

type TotalKey =
  | "salesRwf" | "feesRwf" | "returnsRwf" | "collectionFeesRwf" | "deliveryRefundsRwf" | "adjustmentsRwf" | "payoutsRwf";

/** Which total each kind of line belongs to. A new ledger type does not compile until it has one. */
const TOTAL_OF: Record<StatementLineType, TotalKey> = {
  SALE: "salesRwf",
  FEE: "feesRwf",
  RETURN_CLAWBACK: "returnsRwf",
  RETURN_COLLECTION_FEE: "collectionFeesRwf",
  RETURN_DELIVERY_REFUND: "deliveryRefundsRwf",
  MANUAL_ADJUSTMENT: "adjustmentsRwf",
  PAYOUT_DEBIT: "payoutsRwf",
  PAYOUT_REVERSAL: "payoutsRwf",
};

const MONTH = /^[1-9]\d{3}-(0[1-9]|1[0-2])$/;
/** Kigali is UTC+2 all year. */
const KIGALI_OFFSET_MS = 2 * 3_600_000;

/** A moment on the Kigali clock as "2026-12-31 23:59", which a spreadsheet can sort. */
export const kigaliStamp = (at: Date) => new Date(at.getTime() + KIGALI_OFFSET_MS).toISOString().slice(0, 16).replace("T", " ");

const kigaliMonthOf = (at: Date) => kigaliStamp(at).slice(0, 7) as StatementMonth;

/** Whether the text names a Kigali month that has started. It does not say whether a shop has a statement for it. */
export function isStatementMonth(value: string): value is StatementMonth {
  return MONTH.test(value) && value <= kigaliMonthOf(now());
}

/** The moments a Kigali calendar month covers: from its first instant up to, not including, the next month's. 404 for a month that does not exist. */
export function kigaliMonthRange(month: StatementMonth): { from: Date; to: Date } {
  if (!MONTH.test(month)) throw notFound();
  const year = Number(month.slice(0, 4));
  const index = Number(month.slice(5)) - 1;
  const start = (monthIndex: number) => new Date(Date.UTC(year, monthIndex, 1) - KIGALI_OFFSET_MS);
  return { from: start(index), to: start(index + 1) };
}

/** The shop the statement is for. BeautyBOX's own shop has no ledger, so it has no statement. */
async function statementShop(tx: Tx, sellerId: string): Promise<{ name: string; slug: string | null }> {
  if (!z.uuid().safeParse(sellerId).success) throw notFound();
  const seller = await tx.seller.findUnique({ where: { id: sellerId }, select: { type: true, name: true, slug: true } });
  if (!seller || seller.type !== "THIRD_PARTY") throw notFound();
  return { name: seller.name, slug: seller.slug };
}

async function firstMonth(tx: Tx, sellerId: string): Promise<StatementMonth | null> {
  const { _min } = await tx.vendorLedgerEntry.aggregate({ where: { sellerId }, _min: { createdAt: true } });
  return _min.createdAt ? kigaliMonthOf(_min.createdAt) : null;
}

/** Every month from the shop's first ledger entry to the running one, newest first. */
export async function listStatementMonths(sellerId: string): Promise<{ month: StatementMonth; isOpen: boolean }[]> {
  const first = await firstMonth(db(), sellerId);
  if (!first) return [];
  const current = kigaliMonthOf(now());
  const months: { month: StatementMonth; isOpen: boolean }[] = [];
  for (let month = current; month >= first; month = kigaliMonthOf(new Date(kigaliMonthRange(month).from.getTime() - 1))) {
    months.push({ month, isOpen: month === current });
  }
  return months;
}

/** Everything a statement is made of, read in one snapshot. */
const readStatement = (sellerId: string, month: StatementMonth) =>
  transaction(async (tx) => {
    const shop = await statementShop(tx, sellerId);
    const first = await firstMonth(tx, sellerId);
    if (!first || month < first) throw notFound();
    const { from, to } = kigaliMonthRange(month);
    const before = await tx.vendorLedgerEntry.aggregate({ where: { sellerId, createdAt: { lt: from } }, _sum: { amountRwf: true } });
    const entries = await tx.vendorLedgerEntry.findMany({
      where: { sellerId, createdAt: { gte: from, lt: to } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      // The shop's own slice for its reference and fee only: never the shopper's order.
      select: { type: true, amountRwf: true, createdAt: true, note: true, vendorOrder: { select: { reference: true, commissionRwf: true } } },
    });
    return { shop, before, entries };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

/** One month of the shop's ledger. 404 for a month that has not started or lies before the first entry. */
export const getStatement = async (sellerId: string, month: StatementMonth): Promise<SellerStatement> =>
  (await getStatementFile(sellerId, month)).statement;

/** The same statement with the shop's slug, which names the file and is not part of the statement. */
export async function getStatementFile(sellerId: string, month: StatementMonth): Promise<{ statement: SellerStatement; slug: string | null }> {
  if (!isStatementMonth(month)) throw notFound();
  const current = kigaliMonthOf(now());
  const { shop, before, entries } = await readStatement(sellerId, month);

  const opening: SignedRwf = before._sum.amountRwf ?? 0n;
  const totals: Record<TotalKey, SignedRwf> = {
    salesRwf: 0n, feesRwf: 0n, returnsRwf: 0n, collectionFeesRwf: 0n, deliveryRefundsRwf: 0n, adjustmentsRwf: 0n, payoutsRwf: 0n,
  };
  const lines: StatementLine[] = [];
  for (const entry of entries) {
    const line = (type: StatementLineType, amountRwf: SignedRwf) => {
      totals[TOTAL_OF[type]] += amountRwf;
      lines.push({
        at: entry.createdAt.toISOString(), type,
        orderReference: entry.vendorOrder?.reference ?? null, note: entry.note, amountRwf: toSignedRwf(amountRwf),
      });
    };
    if (entry.type === "EARNING") {
      // The ledger holds the net amount; the slice holds the fee BeautyBOX kept from the sale.
      const fee = entry.vendorOrder?.commissionRwf ?? 0n;
      line("SALE", entry.amountRwf + fee);
      if (fee !== 0n) line("FEE", -fee);
    } else {
      line(entry.type, entry.amountRwf);
    }
  }

  const statement: SellerStatement = {
    shopName: shop.name,
    month,
    isOpen: month === current,
    openingRwf: toSignedRwf(opening),
    salesRwf: toSignedRwf(totals.salesRwf),
    feesRwf: toSignedRwf(totals.feesRwf),
    returnsRwf: toSignedRwf(totals.returnsRwf),
    collectionFeesRwf: toSignedRwf(totals.collectionFeesRwf),
    deliveryRefundsRwf: toSignedRwf(totals.deliveryRefundsRwf),
    adjustmentsRwf: toSignedRwf(totals.adjustmentsRwf),
    payoutsRwf: toSignedRwf(totals.payoutsRwf),
    closingRwf: toSignedRwf(opening + signedSum(entries.map((entry) => entry.amountRwf))),
    lines,
  };
  return { statement, slug: shop.slug };
}
