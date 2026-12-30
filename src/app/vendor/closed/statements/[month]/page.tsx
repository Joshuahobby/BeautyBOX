import type { Metadata } from "next";
import { notFound } from "next/navigation";
import styles from "@/components/vendor/Vendor.module.css";
import { VendorBackBar } from "@/components/vendor/VendorBackBar";
import { VendorStatement } from "@/components/vendor/VendorStatement";
import { STATEMENT_COPY } from "@/modules/ledger/statement-wording";
import { getStatement, isStatementMonth, type SellerStatement, type StatementMonth } from "@/modules/ledger/statements";
import { isDomainError } from "@/modules/shared/errors";
import { vendorClosedAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

/** A printed or saved statement takes its file name from the title. Read from the address alone. */
export async function generateMetadata({ params }: { params: Promise<{ month: string }> }): Promise<Metadata> {
  const { month } = await params;
  return isStatementMonth(month) ? { title: STATEMENT_COPY.title(month) } : {};
}

// One month of a closed shop's statement (DR-215): the same statement as before, opened from the closed-shop page.
export default async function ClosedShopStatementPage({ params }: { params: Promise<{ month: string }> }) {
  const access = await vendorClosedAccess();
  if (access.kind !== "OK" || access.vendor.sellerStatus !== "CLOSED") return null;
  const { month } = await params;
  let statement: SellerStatement;
  try {
    statement = await getStatement(access.vendor.sellerId, month as StatementMonth);
  } catch (error) {
    // A month that has not started, or is before the shop's first entry, is a missing page.
    if (isDomainError(error) && error.code === "NOT_FOUND") notFound();
    throw error;
  }
  return (
    <div className={styles.stack}>
      <VendorBackBar href="/vendor/closed" label="Back to your closed shop" />
      <VendorStatement sellerId={access.vendor.sellerId} statement={statement} />
    </div>
  );
}
