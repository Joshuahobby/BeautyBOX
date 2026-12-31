"use client";

import { closeBasisOptions } from "@/lib/close-basis";
import { formatRwf } from "@/modules/shared/money";
import { ActionDialog } from "./ActionDialog";

// Staff -> a shop -> "Close this shop": closes the shop for good (POST /staff/vendors/{sellerId}/close,
// vendors.close, DR-216). Closing is final, so this is an alert dialog that names the shop and the money, and the
// word CLOSE has to be typed in capital letters. The page offers it only when the server says nothing stands in
// the way (StaffVendorClose.canClose); the server checks again when the request arrives.

export type CloseShopDialogProps = {
  sellerId: string;
  shopName: string;
  /** The shop's version, sent back with the request. */
  version: number;
  /** What BeautyBOX holds for the shop, in whole RWF; below zero when the shop owes BeautyBOX. */
  balanceRwf: number;
  /** The 14 days' notice has run, so "14 days' notice was given" may be chosen. */
  periodOver: boolean;
};

export function CloseShopDialog({ sellerId, shopName, version, balanceRwf, periodOver }: CloseShopDialogProps) {
  return (
    <ActionDialog
      alert
      triggerLabel="Close shop for good"
      title={`Close ${shopName} for good`}
      summary={[
        "This cannot be undone. The shop and its products are hidden from shoppers at once and the shop is never opened again.",
        balanceRwf < 0
          ? `The shop owes BeautyBOX ${formatRwf(-balanceRwf)}. Closing does not clear it.`
          : `BeautyBOX owes the shop ${formatRwf(balanceRwf)}. Paying it needs a payout account that Finance has checked. The owner can still add or change it after the shop is closed.`,
        "The owners and the contact address are e-mailed. The reason you write is kept in the shop's history and is not in the e-mail.",
      ]}
      endpoint={`/staff/vendors/${sellerId}/close`}
      staticBody={{ expectedVersion: version }}
      fields={[
        { name: "basis", label: "Why BeautyBOX is closing it", kind: "select", options: closeBasisOptions(periodOver) },
        { name: "reason", label: "What happened", kind: "textarea", help: "Recorded in the shop's history. Do not type phone or ID numbers." },
        { name: "confirm", label: "Type CLOSE to confirm", kind: "text" },
      ]}
      checkBody={(body): Record<string, string> => (body.confirm === "CLOSE" ? {} : { confirm: "Type CLOSE in capital letters to confirm." })}
      confirmLabel="Close shop"
      successMessage={`${shopName} is closed.`}
    />
  );
}
