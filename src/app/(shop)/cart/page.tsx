import type { Metadata } from "next";
import { assertSaleFlowOpen, operatingContext } from "@/modules/settings/settings";
import { DomainError } from "@/modules/shared/errors";
import { CartView } from "./CartView";

export const metadata: Metadata = { title: "Cart" };
export const dynamic = "force-dynamic";

async function getSaleFlowClosedReason(): Promise<string | null> {
  try {
    const ctx = await operatingContext();
    assertSaleFlowOpen(ctx);
    return null;
  } catch (e) {
    return e instanceof DomainError ? e.message : null;
  }
}

export default async function CartPage() {
  const saleFlowClosedReason = await getSaleFlowClosedReason();
  return (
    <div className="container page">
      <CartView saleFlowClosedReason={saleFlowClosedReason} />
    </div>
  );
}
