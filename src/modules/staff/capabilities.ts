// Staff capabilities (handoff Security-and-Operations "Access boundaries" and the v1.0
// decisions addendum). Roles come only from the server-owned staff_members table, never
// from client-editable auth metadata. ADMIN may do everything, with individual attribution.

export type StaffRole = "ADMIN" | "OPERATIONS" | "FINANCE" | "SUPPORT";

export type Capability =
  | "orders.read"
  | "orders.readContact" // recipient phone/destination: fulfilment and support needs only
  | "fulfillment.write" // prepare, assign rider, handover, delivery attempts
  | "delivery.override" // set or correct an order's delivery fee before payment
  | "orders.cancel" // staff-confirmed cancellation decision
  | "orders.payment" // initiate a customer-approved payment prompt
  | "orders.delete" // archive and restore closed order records
  | "cancellation.request"
  | "catalog.read"
  | "catalog.write"
  | "catalog.publish"
  | "stock.adjust"
  | "stock.import"
  | "payments.read"
  | "payments.reconcile"
  | "refunds.request"
  | "refunds.approve"
  | "suppliers.read"
  | "suppliers.write"
  | "suppliers.settle"
  | "access.reissue" // reissue a private order link after support verification
  | "settings.read"
  | "settings.write"
  | "staff.manage"
  | "audit.read"
  // Phase 2 marketplace capabilities
  | "vendors.read"
  | "vendors.readKyc"
  | "vendors.approve"
  | "vendors.configureCommercial"
  | "vendors.close" // give a shop notice that BeautyBOX will close it, and close it (Seller Agreement 11.4)
  | "catalog.moderate"
  | "payouts.read"
  | "payouts.execute"
  | "payouts.hold"
  | "reviews.moderate"
  | "neza.knowledgeWrite";

const MATRIX: Record<StaffRole, readonly Capability[]> = {
  ADMIN: [
    "orders.read", "orders.readContact", "fulfillment.write", "delivery.override", "orders.cancel", "orders.payment", "orders.delete", "cancellation.request",
    "catalog.read", "catalog.write", "catalog.publish", "stock.adjust", "stock.import",
    "payments.read", "payments.reconcile", "refunds.request", "refunds.approve",
    "suppliers.read", "suppliers.write", "suppliers.settle", "access.reissue",
    "settings.read", "settings.write", "staff.manage", "audit.read",
    "vendors.read", "vendors.readKyc", "vendors.approve", "vendors.configureCommercial", "vendors.close",
    "catalog.moderate", "payouts.read", "payouts.execute", "payouts.hold",
    "reviews.moderate", "neza.knowledgeWrite",
  ],
  OPERATIONS: [
    "orders.read", "orders.readContact", "fulfillment.write", "delivery.override", "orders.cancel", "orders.payment", "cancellation.request",
    "catalog.read", "catalog.write", "catalog.publish", "stock.adjust", "stock.import",
    "refunds.request", "suppliers.read", "access.reissue",
    "vendors.read", "vendors.readKyc", "vendors.approve", "catalog.moderate", "reviews.moderate", "neza.knowledgeWrite",
  ],
  FINANCE: [
    "orders.read", "payments.read", "payments.reconcile", "refunds.request", "refunds.approve",
    "suppliers.read", "suppliers.settle", "settings.read", "audit.read", "access.reissue",
    "vendors.read", "payouts.read", "payouts.execute", "payouts.hold",
  ],
  SUPPORT: [
    "orders.read", "orders.readContact", "cancellation.request", "refunds.request", "access.reissue",
    "vendors.read", "reviews.moderate",
  ],
};

export function can(role: StaffRole, capability: Capability): boolean {
  return MATRIX[role].includes(capability);
}

export function capabilitiesOf(role: StaffRole): readonly Capability[] {
  return MATRIX[role];
}
