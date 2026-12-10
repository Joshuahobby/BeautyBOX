import "server-only";
import { db } from "@/server/db";
import { now } from "@/modules/shared/clock";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { DomainError, notFound } from "@/modules/shared/errors";
import { startPayment, type PayRequest } from "./start-payment";

/** Staff ask the customer's mobile-money account to approve; this never records payment as paid. */
export async function requestStaffPayment(staff: StaffIdentity, orderId: string, expectedVersion: number, body: PayRequest, key: string, requestId: string | null) {
  if (!can(staff.role, "orders.payment")) throw new DomainError("FORBIDDEN", "Your role does not allow payment requests.");
  const order = await db().order.findUnique({ where: { id: orderId }, include: { guestSession: true } });
  if (!order) throw notFound();
  if (order.guestSession.expiresAt <= now()) throw new DomainError("ACTION_NOT_ALLOWED", "This checkout has expired. Create a new checkout before requesting payment.");
  return startPayment({ id: order.guestSessionId, expiresAt: order.guestSession.expiresAt }, order.checkoutId, body, key, requestId, { actor: { type: "STAFF", id: staff.staffId }, orderId, expectedVersion });
}
