import "server-only";
import { authAdminAdapter } from "@/adapters/registry";
import { audit } from "@/modules/audit/audit";
import { addSeconds, now } from "@/modules/shared/clock";
import { DomainError } from "@/modules/shared/errors";
import { setCommandTimeouts } from "@/modules/shared/locks";
import { identityEmailHash, lockPersonaGrants } from "@/modules/shared/personas";
import { db, transaction, type Tx } from "@/server/db";
import { logEvent } from "@/server/log";
import { consumeCode, lockCustomerCodes, proofRejected, verifyCode } from "./codes";
import { lockActiveCustomer, type CustomerContext } from "./identity";

// Deleting a shopper account (Phase 2 M4a, DR-201). Everything personal goes in one transaction; orders
// stay, because the shop must keep them, but no longer belong to an account. The Supabase user behind a
// Google sign-in goes later, from housekeeping: until then a PENDING reservation keeps staff and seller
// memberships away from it, and one that already has a membership is kept.

/**
 * An order in the account that still needs something: paid and not delivered yet, a refund or return that
 * is not finished, or a payment being made right now. An abandoned order (unpaid, its stock hold over)
 * does not count. The caller holds the customer lock, which every claim also needs.
 */
async function unfinishedOrder(tx: Tx, customerId: string): Promise<string | null> {
  const claim = await tx.orderClaim.findFirst({
    where: {
      customerId, revokedAt: null,
      order: { OR: [
        { state: { in: ["PAID", "PREPARING", "ON_HOLD", "DISPATCHED"] } },
        // A return is refunded through a case too. A case closes only when all it owes has been paid back.
        { refundCases: { some: { state: "OPEN" } } },
        { state: "AWAITING_PAYMENT", reservations: { some: { state: "ACTIVE", expiresAt: { gt: now() } } } },
      ] },
    },
    orderBy: { createdAt: "asc" }, select: { order: { select: { reference: true } } },
  });
  return claim?.order.reference ?? null;
}

/** POST /account/deletion. The code must have been made for this very account, not only in this browser. */
export async function deleteAccount(
  customer: CustomerContext, input: { codeId: string; code: string; confirm: "DELETE" }, browserToken: string, requestId: string | null = null,
): Promise<void> {
  if (input.confirm !== "DELETE") {
    throw new DomainError("VALIDATION_ERROR", "Type DELETE to confirm.", { fieldErrors: [{ field: "confirm", message: "Type DELETE to confirm." }] });
  }
  const proof = await verifyCode({ codeId: input.codeId, code: input.code, purpose: "DELETE_ACCOUNT", browserToken });
  const { customerId } = customer;
  await transaction(async (tx) => {
    await setCommandTimeouts(tx);
    // Before any row: serializes with sign-ins and with staff and seller grants.
    await lockPersonaGrants(tx);
    // No code can be made for this account from here on, so the ones deleted below are all of them.
    await lockCustomerCodes(tx, customerId);
    if ((await consumeCode(tx, proof)).customerId !== customerId) throw proofRejected();
    // Lock order: customer_codes, then customer_profile.
    await tx.customerCode.deleteMany({ where: { OR: [{ customerId }, { email: customer.email, customerId: null }] } });
    const { email } = await lockActiveCustomer(tx, customerId);

    const reference = await unfinishedOrder(tx, customerId);
    if (reference) {
      // Rolls everything back, so the code still works once the order is finished.
      throw new DomainError("ACTION_NOT_ALLOWED", `Order ${reference} is not finished yet. You can delete your account when it is delivered and any refund is complete.`);
    }

    const at = now();
    await tx.orderClaim.updateMany({ where: { customerId, revokedAt: null }, data: { revokedAt: at, revokedReason: "ACCOUNT_DELETED" } });
    await tx.customerAddress.deleteMany({ where: { customerId } });
    await tx.customerFavorite.deleteMany({ where: { customerId } });
    await tx.customerSession.deleteMany({ where: { customerId } });
    const { supabaseUserId } = await tx.customerProfile.findUniqueOrThrow({ where: { id: customerId }, select: { supabaseUserId: true } });
    if (supabaseUserId) {
      await tx.identityDeletionReservation.createMany({
        data: [{ supabaseUserId, emailHash: identityEmailHash(email), nextAttemptAt: at, createdAt: at, updatedAt: at }], skipDuplicates: true,
      });
    }
    await tx.customerProfile.update({
      where: { id: customerId },
      data: { email: null, displayName: null, googleSubject: null, supabaseUserId: null, deletedAt: at, updatedAt: at, version: { increment: 1 } },
    });
    await audit(tx, {
      actor: { type: "CUSTOMER", id: customerId }, entityType: "customer_profile", entityId: customerId, action: "CUSTOMER_ACCOUNT_DELETED", requestId,
    });
  });
}

const PROVIDER_TIMEOUT_MS = 5_000;

async function withinFiveSeconds(work: Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      work,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Provider timeout")), PROVIDER_TIMEOUT_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Removes at most one reserved Supabase user a run. The membership check and the reservation share the
 * persona lock with every grant, so a user is either kept with its membership or gone, never both. The
 * provider is called outside the transaction; meanwhile the reservation keeps new memberships out. A
 * failed or slow call leaves it PENDING for a later run, when "already gone" counts as done.
 */
export async function runIdentityDeletions(): Promise<{ done: number; kept: number }> {
  const next = await transaction(async (tx) => {
    await setCommandTimeouts(tx);
    await lockPersonaGrants(tx);
    const at = now();
    const [row] = await tx.$queryRaw<{ id: string; supabaseUserId: string; attempts: number }[]>`
      SELECT id, supabase_user_id AS "supabaseUserId", attempts FROM commerce.identity_deletion_reservations
       WHERE state = 'PENDING' AND next_attempt_at <= ${at} ORDER BY next_attempt_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`;
    if (!row) return null;
    const member = { where: { authUserId: row.supabaseUserId }, select: { id: true } };
    if (await tx.sellerMembership.findFirst(member) || await tx.staffMember.findFirst(member)) {
      await tx.identityDeletionReservation.update({ where: { id: row.id }, data: { state: "KEPT_MEMBERSHIP", supabaseUserId: null, updatedAt: at } });
      return "KEPT" as const;
    }
    // Moved on before the call, so a run that dies half-way does not try again every minute. At most an hour.
    const waitSeconds = Math.min(3600, 60 * 2 ** Math.min(row.attempts, 6));
    await tx.identityDeletionReservation.update({
      where: { id: row.id }, data: { attempts: { increment: 1 }, nextAttemptAt: addSeconds(at, waitSeconds), updatedAt: at },
    });
    return row;
  });
  if (!next) return { done: 0, kept: 0 };
  if (next === "KEPT") return { done: 0, kept: 1 };

  try {
    await withinFiveSeconds(authAdminAdapter().deleteShopperUser(next.supabaseUserId));
  } catch {
    logEvent("warn", "identity_deletion_failed", { reservationId: next.id, attempt: next.attempts + 1 });
    return { done: 0, kept: 0 };
  }
  // Closed: only the keyed hash of the address stays.
  await db().identityDeletionReservation.updateMany({
    where: { id: next.id, state: "PENDING" }, data: { state: "DONE", supabaseUserId: null, updatedAt: now() },
  });
  return { done: 1, kept: 0 };
}
