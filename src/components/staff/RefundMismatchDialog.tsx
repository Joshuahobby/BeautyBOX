"use client";

import { formatRwf } from "@/modules/shared/money";
import { ActionDialog } from "./ActionDialog";
import { mismatchAmountError, mismatchAmountRequired, mismatchOptions, type MismatchResolution } from "./marketplace-labels";

// Staff -> Orders -> Refunds: settle a refund the provider completed for an amount other than the
// one approved (POST /staff/refunds/{refundId}/mismatch, refunds.approve). It applies to every
// order, Phase 1 orders included. The page offers it only when isMismatchResolvable() says so.

export type RefundMismatchDialogProps = {
  orderReference: string;
  refund: { id: string; version: number; amountRwf: number; providerAmountRwf: number | null };
};

export function RefundMismatchDialog({ orderReference, refund }: RefundMismatchDialogProps) {
  const reported = refund.providerAmountRwf;
  const amountRequired = mismatchAmountRequired(refund);
  return (
    <ActionDialog
      alert
      triggerLabel="Resolve mismatch"
      triggerAriaLabel={`Resolve the amount mismatch on the refund of ${formatRwf(refund.amountRwf)}`}
      title={`Resolve the refund mismatch on order ${orderReference}`}
      summary={[
        `Order ${orderReference} · approved ${formatRwf(refund.amountRwf)} · provider reported ${reported === null ? "no amount" : formatRwf(reported)}`,
        "Reconcile this refund with the provider first. This records what the customer was really paid back and clears the mismatch. It moves no money and cannot be undone.",
      ]}
      warning="Do not include phone numbers, ID numbers or account numbers."
      endpoint={`/staff/refunds/${refund.id}/mismatch`}
      staticBody={{ expectedVersion: refund.version }}
      fields={[
        { name: "resolution", label: "How to settle it", kind: "select", options: mismatchOptions(refund) },
        {
          name: "resolvedAmountRwf",
          label: "Amount the customer was paid back (RWF)",
          kind: "amount",
          min: 0,
          optional: !amountRequired,
          help: amountRequired ? "The provider reported no amount: enter what its statement shows." : `Leave blank to use the provider's amount, ${formatRwf(reported!)}.`,
        },
        { name: "reference", label: "Provider or statement reference", help: "At most 120 characters." },
        { name: "reason", label: "Reason", kind: "textarea" },
      ]}
      checkBody={(body): Record<string, string> => {
        const message = mismatchAmountError(refund, body.resolution as MismatchResolution, typeof body.resolvedAmountRwf === "number" ? body.resolvedAmountRwf : undefined);
        return message ? { resolvedAmountRwf: message } : {};
      }}
      confirmLabel="Resolve mismatch"
      successMessage={`Refund mismatch on order ${orderReference} resolved.`}
    />
  );
}
