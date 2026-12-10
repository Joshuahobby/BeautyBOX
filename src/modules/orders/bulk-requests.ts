// What each bulk action asks for, how it is checked on screen, and the request it sends
// for one order. Each order is still authorized and checked by its own endpoint.

import { paymentChoices, refundChoices, type BulkAction } from "./bulk-actions";

export type BulkItem = {
  id: string;
  reference: string;
  version: number;
  state: string;
  deliveryState: string | null;
  payment: {
    expectedRevision: number;
    quoteId: string;
    totalRwf: number;
  } | null;
  receipts: { id: string; remaining: number; verifiedAt: string }[];
  financeRefunds: {
    id: string;
    version: number;
    amount: number;
    state: string;
    flag: string | null;
    reason: string;
    collected: number | null;
    remaining: number | null;
    waiting: number;
    paymentFlagged: boolean;
  }[];
  financeAttempts: {
    id: string;
    state: string;
    flag: string | null;
    createdAt: string;
  }[];
};

export type Recipient = {
  name: string;
  phone: string;
  email: string;
  landmark: string;
  instructions: string;
};
export type RecipientState =
  | { status: "ready"; original: Recipient; value: Recipient }
  | { status: "error"; message: string };
export type FinanceEntry = {
  subjectId: string;
  reviewed: boolean;
  paidAmount: string;
  providerReference: string;
  reason: string;
};
export type RefundEntry = { receiptId: string; amount: string };
export type PaymentEntry = {
  phone: string;
  method: string;
  confirmed: boolean;
};

/** Everything the panel collects: shared fields, then per-order entries keyed by order id. */
export type BulkForm = {
  reason: string;
  rider: string;
  when: string;
  confirmation: string;
  custody: string;
  fee: string;
  accessCases: Record<string, string>;
  refunds: Record<string, RefundEntry>;
  finance: Record<string, FinanceEntry>;
  payments: Record<string, PaymentEntry>;
  recipients: Record<string, RecipientState>;
};

export const EMPTY_FORM: BulkForm = {
  reason: "",
  rider: "",
  when: "",
  confirmation: "",
  custody: "RIDER",
  fee: "",
  accessCases: {},
  refunds: {},
  finance: {},
  payments: {},
  recipients: {},
};

/** Clears what belongs to one action's orders, keeping the shared fields typed so far. */
export function withoutOrderEntries(form: BulkForm): BulkForm {
  return {
    ...form,
    accessCases: {},
    refunds: {},
    finance: {},
    payments: {},
    recipients: {},
  };
}

export const EMPTY_FINANCE: FinanceEntry = {
  subjectId: "",
  reviewed: false,
  paidAmount: "",
  providerReference: "",
  reason: "",
};
export const EMPTY_REFUND: RefundEntry = { receiptId: "", amount: "" };
export const EMPTY_PAYMENT: PaymentEntry = {
  phone: "",
  method: "MTN_MOMO_RWA",
  confirmed: false,
};

export const RECIPIENT_FIELDS = [
  ["name", "Recipient name", true],
  ["phone", "Delivery phone", true],
  ["email", "E-mail", false],
  ["landmark", "Landmark", false],
  ["instructions", "Delivery instructions", false],
] as const;

/** Fields shown once for the whole batch. */
export type SharedField =
  "reason" | "rider" | "when" | "confirmation" | "custody" | "fee";
/** Entries collected separately for each order. */
export type PerOrder =
  "finance" | "refund" | "access" | "payment" | "recipient";

export type BulkRequest = { endpoint: string; body: Record<string, unknown> };

type Spec = {
  shared: readonly SharedField[];
  perOrder?: PerOrder;
  /** Shown for each order the server accepts. */
  success: string;
  /** Added to the confirmation prompt. */
  consequence?: string;
  request: (item: BulkItem, form: BulkForm) => BulkRequest;
};

const command =
  (
    action: BulkAction,
    extra: (
      form: BulkForm,
      item: BulkItem,
    ) => Record<string, unknown> = () => ({}),
  ) =>
  (item: BulkItem, form: BulkForm): BulkRequest => ({
    endpoint: `/staff/orders/${item.id}/commands`,
    body: {
      action,
      expectedVersion: item.version,
      reason: form.reason.trim(),
      ...extra(form, item),
    },
  });
const occurredAt = (form: BulkForm) => ({
  occurredAt: new Date(form.when).toISOString(),
});
const riderReference = (form: BulkForm) => ({
  riderReference: form.rider.trim(),
});
const entry = (form: BulkForm, item: BulkItem) => form.finance[item.id]!;
const refundVersion = (form: BulkForm, item: BulkItem) =>
  item.financeRefunds.find((r) => r.id === entry(form, item).subjectId)!
    .version;

const PROVIDER_CHECK = "Provider check queued; check status";
const DECISION = "Refund decision recorded; check status";
const REVIEW = "Refund review recorded";

export const BULK_SPECS: Record<BulkAction, Spec> = {
  START_PREPARATION: {
    shared: ["reason"],
    success: "Done",
    request: command("START_PREPARATION"),
  },
  ASSIGN_RIDER: {
    shared: ["reason", "rider"],
    success: "Done",
    request: command("ASSIGN_RIDER", riderReference),
  },
  HAND_OVER: {
    shared: ["reason", "rider", "when"],
    success: "Done",
    consequence:
      "Handover moves stock out and may decline pending cancellation requests.",
    request: command("HAND_OVER", (form) => ({
      ...riderReference(form),
      ...occurredAt(form),
    })),
  },
  CONFIRM_DELIVERY: {
    shared: ["reason", "when", "confirmation"],
    success: "Done",
    request: command("CONFIRM_DELIVERY", (form) => ({
      ...occurredAt(form),
      confirmationReference: form.confirmation.trim(),
    })),
  },
  RECORD_FAILED_ATTEMPT: {
    shared: ["reason", "when", "custody"],
    success: "Done",
    request: command("RECORD_FAILED_ATTEMPT", (form) => ({
      ...occurredAt(form),
      custody: form.custody,
    })),
  },
  HOLD: { shared: ["reason"], success: "Done", request: command("HOLD") },
  REQUEST_PAYMENT: {
    shared: [],
    perOrder: "payment",
    success: "Prompt requested; awaiting verification",
    consequence:
      "A payment prompt will be requested for each confirmed customer. Payment remains pending until verified.",
    request: (item, form) => ({
      endpoint: `/staff/orders/${item.id}/payment`,
      body: {
        expectedVersion: item.version,
        expectedRevision: item.payment!.expectedRevision,
        quoteId: item.payment!.quoteId,
        acceptedTotalRwf: item.payment!.totalRwf,
        payerPhone: form.payments[item.id]!.phone.trim(),
        method: form.payments[item.id]!.method,
        customerConfirmed: true,
      },
    }),
  },
  EDIT_RECIPIENT: {
    shared: ["reason"],
    perOrder: "recipient",
    success: "Done",
    request: command("EDIT_RECIPIENT", (form, item) =>
      trimmedRecipient(form.recipients[item.id]),
    ),
  },
  REISSUE_ACCESS: {
    shared: ["reason"],
    perOrder: "access",
    success: "Link reissue queued; check delivery status",
    consequence:
      "Existing order links and sessions will be revoked, and a new link will be queued for each verified customer.",
    request: (item, form) => ({
      endpoint: `/staff/orders/${item.id}/access-links`,
      body: {
        expectedVersion: item.version,
        verificationCaseReference: form.accessCases[item.id]!.trim(),
        reason: form.reason.trim(),
      },
    }),
  },
  OVERRIDE_DELIVERY_FEE: {
    shared: ["reason", "fee"],
    success: "Done",
    request: command("OVERRIDE_DELIVERY_FEE", (form) => ({
      deliveryRwf: Number(form.fee),
    })),
  },
  REQUEST_REFUND: {
    shared: ["reason"],
    perOrder: "refund",
    success: "Refund requested; awaiting approval",
    consequence:
      "These are refund requests. Finance must approve each request before a refund is sent.",
    request: (item, form) => ({
      endpoint: "/staff/refunds",
      body: {
        orderId: item.id,
        receiptId: form.refunds[item.id]!.receiptId,
        amountRwf: Number(form.refunds[item.id]!.amount),
        reason: form.reason.trim(),
      },
    }),
  },
  APPROVE_REFUND: {
    shared: [],
    perOrder: "finance",
    success: DECISION,
    consequence:
      "Approval reserves money and queues a refund. It is complete only after provider verification.",
    request: (item, form) => ({
      endpoint: `/staff/refunds/${entry(form, item).subjectId}/decision`,
      body: {
        expectedVersion: refundVersion(form, item),
        decision: "APPROVE",
        reason: entry(form, item).reason.trim(),
      },
    }),
  },
  REJECT_REFUND: {
    shared: [],
    perOrder: "finance",
    success: DECISION,
    request: (item, form) => ({
      endpoint: `/staff/refunds/${entry(form, item).subjectId}/decision`,
      body: {
        expectedVersion: refundVersion(form, item),
        decision: "REJECT",
        reason: entry(form, item).reason.trim(),
      },
    }),
  },
  CHECK_REFUND: {
    shared: [],
    perOrder: "finance",
    success: PROVIDER_CHECK,
    request: (item, form) => ({
      endpoint: `/staff/refunds/${entry(form, item).subjectId}/reconcile`,
      body: { reason: entry(form, item).reason.trim() },
    }),
  },
  CHECK_PAYMENT: {
    shared: [],
    perOrder: "finance",
    success: PROVIDER_CHECK,
    request: (item, form) => ({
      endpoint: `/staff/payments/${entry(form, item).subjectId}/reconcile`,
      body: { reason: entry(form, item).reason.trim() },
    }),
  },
  REFUND_RECORDS_MATCH: {
    shared: [],
    perOrder: "finance",
    success: REVIEW,
    request: (item, form) => ({
      endpoint: `/staff/refunds/${entry(form, item).subjectId}/review-resolution`,
      body: {
        expectedVersion: refundVersion(form, item),
        outcome: "AS_RECORDED",
        reason: entry(form, item).reason.trim(),
      },
    }),
  },
  REFUND_PAID_BY_PROVIDER: {
    shared: [],
    perOrder: "finance",
    success: REVIEW,
    consequence:
      "This records money as paid based on the provider evidence you reviewed.",
    request: (item, form) => ({
      endpoint: `/staff/refunds/${entry(form, item).subjectId}/review-resolution`,
      body: {
        expectedVersion: refundVersion(form, item),
        outcome: "PAID_BY_PROVIDER",
        paidAmountRwf: Number(entry(form, item).paidAmount),
        providerReference: entry(form, item).providerReference.trim(),
        reason: entry(form, item).reason.trim(),
      },
    }),
  },
  CANCEL: {
    shared: ["reason"],
    success: "Done",
    consequence:
      "Cancellation may release stock and open refund cases; it cannot be undone.",
    request: command("CANCEL"),
  },
  DELETE_ORDER: {
    shared: ["reason"],
    success: "Done",
    consequence:
      "Removed orders retain their payment, customer and audit history and can be restored.",
    request: command("DELETE_ORDER"),
  },
  RESTORE_ORDER: {
    shared: ["reason"],
    success: "Done",
    request: command("RESTORE_ORDER"),
  },
};

export function trimmedRecipient(state: RecipientState | undefined): Recipient {
  if (state?.status !== "ready")
    throw new Error("Recipient details are not loaded.");
  const v = state.value;
  return {
    name: v.name.trim(),
    phone: v.phone.trim(),
    email: v.email.trim(),
    landmark: v.landmark.trim(),
    instructions: v.instructions.trim(),
  };
}

const wholeRwf = (value: string) =>
  /^\d+$/.test(value) && Number.isSafeInteger(Number(value));

/** The first problem with each order's own entries, or null. */
function perOrderError(
  action: BulkAction,
  kind: PerOrder,
  targets: BulkItem[],
  form: BulkForm,
): string | null {
  switch (kind) {
    case "finance": {
      const bad = targets.some((item) => {
        const value = form.finance[item.id];
        if (!value?.reviewed || !value.subjectId || !value.reason.trim())
          return true;
        if (action === "CHECK_PAYMENT")
          return !paymentChoices(item).some((a) => a.id === value.subjectId);
        const refund = refundChoices(action, item).find(
          (r) => r.id === value.subjectId,
        );
        if (!refund) return true;
        return (
          action === "REFUND_PAID_BY_PROVIDER" &&
          (!value.providerReference.trim() ||
            !wholeRwf(value.paidAmount) ||
            Number(value.paidAmount) < 1 ||
            Number(value.paidAmount) > refund.amount)
        );
      });
      return bad
        ? "For each order, choose an eligible record and confirm its details; provide the provider amount and reference when required."
        : null;
    }
    case "refund": {
      const bad = targets.some((item) => {
        const value = form.refunds[item.id];
        const receipt = item.receipts.find((r) => r.id === value?.receiptId);
        return (
          !receipt ||
          !value ||
          !wholeRwf(value.amount) ||
          Number(value.amount) < 1 ||
          Number(value.amount) > receipt.remaining
        );
      });
      return bad
        ? "Choose an eligible receipt and an amount within its remaining balance for each order."
        : null;
    }
    case "access":
      return targets.some((item) => !form.accessCases[item.id]?.trim())
        ? "Enter a verification case reference for each selected order."
        : null;
    case "payment":
      return targets.some(
        (item) =>
          !item.payment ||
          !form.payments[item.id]?.phone.trim() ||
          !form.payments[item.id]?.confirmed,
      )
        ? "Each selected order needs a current quote, a payment number and customer confirmation."
        : null;
    case "recipient": {
      const states = targets.map((item) => form.recipients[item.id]);
      if (states.some((r) => r?.status !== "ready")) {
        return "Current recipient details must load for each order before you save. Deselect orders that show a problem.";
      }
      const ready = states as Extract<RecipientState, { status: "ready" }>[];
      if (ready.some((r) => !r.value.name.trim() || !r.value.phone.trim())) {
        return "Enter a recipient name and phone for each selected order.";
      }
      const unchanged = targets.filter((_, n) =>
        RECIPIENT_FIELDS.every(
          ([field]) =>
            ready[n]!.value[field].trim() === ready[n]!.original[field].trim(),
        ),
      );
      return unchanged.length
        ? `Nothing was changed for ${unchanged.map((i) => i.reference).join(", ")}. Correct a detail or deselect the order.`
        : null;
    }
  }
}

/** Five minutes of grace for clock drift between devices. */
const FUTURE_GRACE_MS = 300_000;

/**
 * The first reason this batch cannot be sent, or null. Checked in the order staff fill
 * the panel: reason, each order's entries, then the remaining shared fields.
 */
export function bulkFormError(
  action: BulkAction,
  targets: BulkItem[],
  form: BulkForm,
  now: number,
): string | null {
  const spec = BULK_SPECS[action];
  if (spec.shared.includes("reason") && !form.reason.trim()) {
    return "Enter a reason. It is recorded in each order's history.";
  }
  const own = spec.perOrder
    ? perOrderError(action, spec.perOrder, targets, form)
    : null;
  if (own) return own;
  if (spec.shared.includes("rider") && !form.rider.trim())
    return "Enter the rider reference.";
  if (spec.shared.includes("when")) {
    const time = new Date(form.when).getTime();
    if (!form.when || Number.isNaN(time) || time > now + FUTURE_GRACE_MS) {
      return "Enter a valid time that is not in the future.";
    }
  }
  if (
    spec.shared.includes("fee") &&
    (!/^\d+$/.test(form.fee) ||
      Number(form.fee) < 1 ||
      Number(form.fee) > 1_000_000)
  ) {
    return "Enter a whole delivery fee between 1 and 1,000,000 RWF.";
  }
  return null;
}

/** The request for one order. Call only after bulkFormError returned null. */
export function bulkRequest(
  action: BulkAction,
  item: BulkItem,
  form: BulkForm,
): BulkRequest {
  return BULK_SPECS[action].request(item, form);
}
