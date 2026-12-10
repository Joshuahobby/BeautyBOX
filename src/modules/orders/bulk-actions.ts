// Bulk actions on the staff order queue. Eligibility here is a hint for the screen:
// every order is still checked by its own command endpoint, which has the final say.

export type BulkAction =
  | "START_PREPARATION"
  | "ASSIGN_RIDER"
  | "HAND_OVER"
  | "CONFIRM_DELIVERY"
  | "RECORD_FAILED_ATTEMPT"
  | "HOLD"
  | "REQUEST_PAYMENT"
  | "EDIT_RECIPIENT"
  | "REISSUE_ACCESS"
  | "OVERRIDE_DELIVERY_FEE"
  | "REQUEST_REFUND"
  | "APPROVE_REFUND"
  | "REJECT_REFUND"
  | "CHECK_REFUND"
  | "CHECK_PAYMENT"
  | "REFUND_RECORDS_MATCH"
  | "REFUND_PAID_BY_PROVIDER"
  | "CANCEL"
  | "DELETE_ORDER"
  | "RESTORE_ORDER";

export type BulkPermission =
  | "fulfillment"
  | "cancel"
  | "delivery"
  | "delete"
  | "payment"
  | "access"
  | "refund"
  | "approve"
  | "reconcile";

export type BulkPermissions = Record<BulkPermission, boolean>;

export type BulkActionDef = {
  value: BulkAction;
  label: string;
  group: string;
  capability: BulkPermission;
};

/** In the order the work moves: fulfilment, customer and payment, refunds, then closing. */
export const BULK_ACTIONS: readonly BulkActionDef[] = [
  {
    value: "START_PREPARATION",
    label: "Start or resume preparation",
    group: "Fulfilment",
    capability: "fulfillment",
  },
  {
    value: "ASSIGN_RIDER",
    label: "Assign rider",
    group: "Fulfilment",
    capability: "fulfillment",
  },
  {
    value: "HAND_OVER",
    label: "Record handover",
    group: "Fulfilment",
    capability: "fulfillment",
  },
  {
    value: "CONFIRM_DELIVERY",
    label: "Confirm delivery",
    group: "Fulfilment",
    capability: "fulfillment",
  },
  {
    value: "RECORD_FAILED_ATTEMPT",
    label: "Record failed delivery",
    group: "Fulfilment",
    capability: "fulfillment",
  },
  {
    value: "HOLD",
    label: "Put on hold",
    group: "Fulfilment",
    capability: "fulfillment",
  },
  {
    value: "REQUEST_PAYMENT",
    label: "Request customer payments",
    group: "Customer and payment",
    capability: "payment",
  },
  {
    value: "EDIT_RECIPIENT",
    label: "Correct recipient details",
    group: "Customer and payment",
    capability: "fulfillment",
  },
  {
    value: "REISSUE_ACCESS",
    label: "Reissue private order links",
    group: "Customer and payment",
    capability: "access",
  },
  {
    value: "OVERRIDE_DELIVERY_FEE",
    label: "Override delivery fee",
    group: "Customer and payment",
    capability: "delivery",
  },
  {
    value: "REQUEST_REFUND",
    label: "Request refunds",
    group: "Refunds and finance",
    capability: "refund",
  },
  {
    value: "APPROVE_REFUND",
    label: "Approve refund requests",
    group: "Refunds and finance",
    capability: "approve",
  },
  {
    value: "REJECT_REFUND",
    label: "Reject refund requests",
    group: "Refunds and finance",
    capability: "approve",
  },
  {
    value: "CHECK_REFUND",
    label: "Check refund status",
    group: "Refunds and finance",
    capability: "reconcile",
  },
  {
    value: "CHECK_PAYMENT",
    label: "Check payment status",
    group: "Refunds and finance",
    capability: "reconcile",
  },
  {
    value: "REFUND_RECORDS_MATCH",
    label: "Resolve refund: records match",
    group: "Refunds and finance",
    capability: "approve",
  },
  {
    value: "REFUND_PAID_BY_PROVIDER",
    label: "Resolve refund: paid by provider",
    group: "Refunds and finance",
    capability: "approve",
  },
  {
    value: "CANCEL",
    label: "Cancel orders",
    group: "Close",
    capability: "cancel",
  },
  {
    value: "DELETE_ORDER",
    label: "Remove closed orders",
    group: "Close",
    capability: "delete",
  },
  {
    value: "RESTORE_ORDER",
    label: "Restore removed orders",
    group: "Close",
    capability: "delete",
  },
];

/** Removed orders can only be restored; everything else applies to the live queue. */
export function allowedBulkActions(
  permissions: BulkPermissions,
  archived: boolean,
): BulkActionDef[] {
  return BULK_ACTIONS.filter(
    (a) =>
      permissions[a.capability] &&
      (archived ? a.value === "RESTORE_ORDER" : a.value !== "RESTORE_ORDER"),
  );
}

export const FINANCE_ACTIONS = new Set<BulkAction>([
  "APPROVE_REFUND",
  "REJECT_REFUND",
  "CHECK_REFUND",
  "CHECK_PAYMENT",
  "REFUND_RECORDS_MATCH",
  "REFUND_PAID_BY_PROVIDER",
]);

export type BulkEligibilityItem = {
  state: string;
  deliveryState: string | null;
  payment: unknown;
  receipts: readonly unknown[];
  financeRefunds: readonly { state: string; flag: string | null }[];
  financeAttempts: readonly { state: string; flag: string | null }[];
};

const OPEN_BEFORE_HANDOVER = [
  "AWAITING_PAYMENT",
  "PAID",
  "PREPARING",
  "ON_HOLD",
];

/** Payment attempts a provider check can act on. */
export function paymentChoices<T extends BulkEligibilityItem>(
  item: T,
): T["financeAttempts"] {
  return item.financeAttempts.filter(
    (a) => ["CREATED", "PENDING"].includes(a.state) || a.flag,
  ) as T["financeAttempts"];
}

/** Refunds a finance action can act on. */
export function refundChoices<T extends BulkEligibilityItem>(
  action: BulkAction,
  item: T,
): T["financeRefunds"] {
  return item.financeRefunds.filter((r) =>
    action === "APPROVE_REFUND" || action === "REJECT_REFUND"
      ? r.state === "REQUESTED"
      : action === "CHECK_REFUND"
        ? ["SUBMITTED", "PENDING"].includes(r.state)
        : r.flag === "NEEDS_REVIEW" &&
          (action !== "REFUND_PAID_BY_PROVIDER" || r.state === "FAILED"),
  ) as T["financeRefunds"];
}

/** Why this order cannot take the action, or null when the server may accept it. */
export function bulkIneligibleReason(
  action: BulkAction,
  item: BulkEligibilityItem,
): string | null {
  const s = item.state;
  switch (action) {
    case "START_PREPARATION":
      return s === "PAID" || s === "ON_HOLD"
        ? null
        : "Only paid or on-hold orders can start preparation.";
    case "ASSIGN_RIDER":
      return s === "PREPARING" || s === "DISPATCHED"
        ? null
        : "Assign a rider once the order is in preparation.";
    case "HAND_OVER":
      if (s !== "PREPARING" && s !== "DISPATCHED")
        return "Only an order in preparation can be handed over.";
      return item.deliveryState === "ASSIGNED"
        ? null
        : "Assign a rider before recording handover.";
    case "CONFIRM_DELIVERY":
    case "RECORD_FAILED_ATTEMPT":
      return s === "DISPATCHED" ? null : "Only dispatched orders.";
    case "HOLD":
      return s === "PAID" || s === "PREPARING"
        ? null
        : "Only paid orders or orders in preparation can be put on hold.";
    case "REQUEST_PAYMENT":
      if (s !== "AWAITING_PAYMENT") return "Only orders awaiting payment.";
      return item.payment ? null : "Needs a new delivery quote first.";
    case "EDIT_RECIPIENT":
      return OPEN_BEFORE_HANDOVER.includes(s)
        ? null
        : "Recipient details cannot change after handover or cancellation.";
    case "OVERRIDE_DELIVERY_FEE":
      return s === "AWAITING_PAYMENT" ? null : "Only orders awaiting payment.";
    case "CANCEL":
      return OPEN_BEFORE_HANDOVER.includes(s)
        ? null
        : "Only orders that have not been handed over.";
    case "DELETE_ORDER":
      return s === "DELIVERED" || s === "CANCELLED"
        ? null
        : "Only delivered or cancelled orders can be removed.";
    case "REQUEST_REFUND":
      return item.receipts.length
        ? null
        : "No payment with a refundable balance.";
    case "REISSUE_ACCESS":
    case "RESTORE_ORDER":
      return null;
    case "CHECK_PAYMENT":
      return paymentChoices(item).length
        ? null
        : "No payment attempt to check.";
    default:
      return refundChoices(action, item).length
        ? null
        : "No eligible refund record.";
  }
}
