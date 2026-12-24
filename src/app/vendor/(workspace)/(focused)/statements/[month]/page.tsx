import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { NoVendorAccess } from "@/components/vendor/NoVendorAccess";
import { STATEMENT_COPY } from "@/modules/ledger/statement-wording";
import { VendorBackBar } from "@/components/vendor/VendorBackBar";
import { VendorStatement } from "@/components/vendor/VendorStatement";
import styles from "@/components/vendor/Vendor.module.css";
import { getStatement, isStatementMonth, type SellerStatement, type StatementMonth } from "@/modules/ledger/statements";
import { isDomainError } from "@/modules/shared/errors";
import { vendorWorkspaceAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

/** A printed or saved statement takes its file name from the title. Read from the address alone. */
export async function generateMetadata({ params }: { params: Promise<{ month: string }> }): Promise<Metadata> {
  const { month } = await params;
  return isStatementMonth(month) ? { title: STATEMENT_COPY.title(month) } : {};
}

// One month of the shop's own statement, on a focused screen: a back bar in place of the five tabs.
export default async function VendorStatementPage({ params }: { params: Promise<{ month: string }> }) {
  const access = await vendorWorkspaceAccess();
  if (access.kind !== "OK") return <NoVendorAccess />;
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
      <VendorBackBar href="/vendor/money" label={STATEMENT_COPY.back} />
      <VendorStatement sellerId={access.vendor.sellerId} statement={statement} />
    </div>
  );
}
