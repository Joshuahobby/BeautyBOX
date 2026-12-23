import { notFound } from "next/navigation";
import { z } from "zod";
import { NoVendorAccess } from "@/components/vendor/NoVendorAccess";
import { ORDER_COPY } from "@/components/vendor/order-labels";
import { VendorBackBar } from "@/components/vendor/VendorBackBar";
import { VendorOrderDetailClient } from "@/components/vendor/VendorOrderDetailClient";
import styles from "@/components/vendor/Vendor.module.css";
import { getVendorOrder, type VendorOrderDetail } from "@/modules/orders/vendor-views";
import { now } from "@/modules/shared/clock";
import { isDomainError } from "@/modules/shared/errors";
import { vendorWorkspaceAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

// One of the shop's orders, on a focused screen: a back bar in place of the five tabs.
export default async function VendorOrderPage({ params }: { params: Promise<{ vendorOrderId: string }> }) {
  const access = await vendorWorkspaceAccess();
  if (access.kind !== "OK") return <NoVendorAccess />;
  const { vendorOrderId } = await params;
  if (!z.uuid().safeParse(vendorOrderId).success) notFound();
  let order: VendorOrderDetail;
  try {
    order = await getVendorOrder(access.vendor, vendorOrderId);
  } catch (error) {
    // Another shop's order is indistinguishable from a missing one.
    if (isDomainError(error) && error.code === "NOT_FOUND") notFound();
    throw error;
  }
  return (
    <div className={styles.stack}>
      <VendorBackBar href="/vendor/orders" label={ORDER_COPY.back} />
      <VendorOrderDetailClient sellerId={access.vendor.sellerId} initial={order} at={now().toISOString()} />
    </div>
  );
}
