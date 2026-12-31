import { notFound } from "next/navigation";
import { Notice } from "@/components/ui/Notice";
import { NEW_SHOP_COPY } from "@/components/vendor/labels";
import { PAYOUT_ACCOUNT_COPY } from "@/components/vendor/money-labels";
import styles from "@/components/vendor/Vendor.module.css";
import { VendorBackBar } from "@/components/vendor/VendorBackBar";
import { VendorMoneyView } from "@/components/vendor/VendorMoneyView";
import { listStatementMonths } from "@/modules/ledger/statements";
import { now } from "@/modules/shared/clock";
import { isDomainError } from "@/modules/shared/errors";
import { getVendorMoney } from "@/modules/vendors/money";
import { earlierShopOf } from "@/modules/vendors/new-shop";
import { vendorEarlierShopAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

// The money and statements of a closed shop the signed-in seller had before the current one (DR-223; the Seller
// Agreement, 11.3, says the statements stay available). Only a shop this same sign-in owned: any other id is a
// missing page. Read only.
export default async function EarlierShopPage({ params }: { params: Promise<{ sellerId: string }> }) {
  const access = await vendorEarlierShopAccess();
  if (access.kind !== "OK") return null;
  const { sellerId } = await params;
  const shop = await earlierShopOf(access.vendor, sellerId).catch((error: unknown) => {
    if (isDomainError(error) && error.code === "NOT_FOUND") notFound();
    throw error;
  });
  const [initial, months] = await Promise.all([getVendorMoney(shop), listStatementMonths(shop.sellerId)]);
  // Back to the page a seller in this state has the link on: the closed shop's page, Shop settings, or the application.
  const status = access.vendor.sellerStatus;
  const back = status === "CLOSED" ? { href: "/vendor/closed", label: PAYOUT_ACCOUNT_COPY.backToClosed }
    : status === "APPROVED" ? { href: "/vendor/settings", label: PAYOUT_ACCOUNT_COPY.backToSettings }
    : { href: "/sell", label: NEW_SHOP_COPY.backToApplication };
  return (
    <div className={styles.stack}>
      <VendorBackBar href={back.href} label={back.label} />
      <VendorMoneyView
        sellerId={access.vendor.sellerId} formerSellerId={shop.sellerId} title={NEW_SHOP_COPY.earlierTitle(shop.name)}
        note={<Notice title={NEW_SHOP_COPY.earlierNoteTitle}><p>{NEW_SHOP_COPY.earlierNoteBody}</p></Notice>}
        initial={initial} months={months} at={now().toISOString()} statementsPath={`/vendor/earlier-shop/${shop.sellerId}/statements`} closed
      />
    </div>
  );
}
