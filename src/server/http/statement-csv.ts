import "server-only";
import { NextResponse } from "next/server";
import { csvDocument } from "@/lib/csv";
import { getStatement, kigaliStamp, statementShop, type StatementMonth } from "@/modules/ledger/statements";
import { STATEMENT_COPY, statementLineLabel, statementMonthLabel, statementSummary } from "@/modules/ledger/statement-wording";

// The monthly statement as a spreadsheet file. The seller's and the staff route answer with the same
// bytes; only who may ask differs. 404 rules are getStatement's.

export async function statementCsvResponse(sellerId: string, month: string, requestId: string): Promise<NextResponse> {
  const statement = await getStatement(sellerId, month as StatementMonth);
  const { slug } = await statementShop(sellerId);
  const body = csvDocument([
    ["BeautyBOX seller statement"],
    ["Shop", statement.shopName],
    ["Month", statementMonthLabel(statement.month)],
    ...(statement.isOpen ? [["Status", STATEMENT_COPY.open]] : []),
    [STATEMENT_COPY.notInvoice],
    [],
    [STATEMENT_COPY.summary, "Amount (RWF)"],
    ...statementSummary(statement).map((total) => [total.label, total.amountRwf]),
    [],
    ["Date (Kigali)", "Description", "Order", "Note", "Amount (RWF)"],
    ...statement.lines.map((line) => [
      kigaliStamp(new Date(line.at)), statementLineLabel(line.type), line.orderReference ?? "", line.note ?? "", line.amountRwf,
    ]),
  ]);
  const file = `beautybox-statement-${slug?.replace(/[^a-z0-9-]/gi, "") || "shop"}-${statement.month}.csv`;
  return new NextResponse(body, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${file}"`,
      "Cache-Control": "private, no-store, max-age=0",
      "X-Content-Type-Options": "nosniff",
      "X-Request-Id": requestId,
    },
  });
}
