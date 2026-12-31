import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { NEW_SHOP_COPY } from "@/components/vendor/labels";
import styles from "@/components/vendor/Vendor.module.css";
import { VendorBackBar } from "@/components/vendor/VendorBackBar";
import { VendorStatement } from "@/components/vendor/VendorStatement";
import { STATEMENT_COPY } from "@/modules/ledger/statement-wording";
import { getStatement, isStatementMonth, type StatementMonth } from "@/modules/ledger/statements";
import { isDomainError } from "@/modules/shared/errors";
import { earlierShopOf } from "@/modules/vendors/new-shop";
import { vendorEarlierShopAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

/** A printed or saved statement takes its file name from the title. Read from the address alone. */
export async function generateMetadata({ params }: { params: Promise<{ month: string }> }): Promise<Metadata> {
  const { month } = await params;
  return isStatementMonth(month) ? { title: STATEMENT_COPY.title(month) } : {};
}

// One month of the statement of an earlier, closed shop of the signed-in seller (DR-223). A shop that is not theirs,
// a month that has not started and a month before the shop's first entry are all a missing page.
export default async function EarlierShopStatementPage({ params }: { params: Promise<{ sellerId: string; month: string }> }) {
  const access = await vendorEarlierShopAccess();
  if (access.kind !== "OK") return null;
  const { sellerId, month } = await params;
  const read = async () => {
    const shop = await earlierShopOf(access.vendor, sellerId);
    return { shop, statement: await getStatement(shop.sellerId, month as StatementMonth) };
  };
  const { shop, statement } = await read().catch((error: unknown) => {
    if (isDomainError(error) && error.code === "NOT_FOUND") notFound();
    throw error;
  });
  return (
    <div className={styles.stack}>
      <VendorBackBar href={`/vendor/earlier-shop/${shop.sellerId}`} label={NEW_SHOP_COPY.backToEarlier} />
      <VendorStatement sellerId={access.vendor.sellerId} formerSellerId={shop.sellerId} statement={statement} />
    </div>
  );
}
