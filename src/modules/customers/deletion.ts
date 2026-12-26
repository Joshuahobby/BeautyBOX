import "server-only";
import { authAdminAdapter } from "@/adapters/registry";
import type { Prisma } from "@/generated/prisma/client";
import { audit } from "@/modules/audit/audit";
import { endSavedOrderAccess, type BrowserAccess } from "@/modules/orders/access";
import { NOT_OWED_OBLIGATION_SOURCES } from "@/modules/refunds/cases";
import { UNPAID_DIRECT_REFUND } from "@/modules/refunds/direct";
import { clearReviewWords } from "@/modules/reviews/reviews";
import { addSeconds, now } from "@/modules/shared/clock";
import { DomainError } from "@/modules/shared/errors";
import { commandTransaction, setCommandTimeouts } from "@/modules/shared/locks";
import { identityEmailHash, lockPersonaGrants } from "@/modules/shared/personas";
import { newOpaqueToken } from "@/server/crypto";
import { db, transaction, type Tx } from "@/server/db";
import { logEvent } from "@/server/log";
import { OPEN_RETURN_REQUEST_STATES } from "@/modules/returns/policy";
import { endRequestAndAlerts } from "./claims";
import { consumeCode, lockCustomerCodes, proofRejected, verifyCode } from "./codes";
import { lockActiveCustomer, type CustomerContext } from "./identity";

// Deleting a shopper account (Phase 2 M4a, DR-201). In one transaction the address, name, Google link, saved
// addresses, favourites, sessions and codes go. The orders stay as they are, because the shop must keep them,
// and so does the record that this account once held them, revoked: they belong to no account now, and all of
// them close in the browser that deletes the account. In an unpaid one the shopper's cancellation request and
// alerts end too, wherever it was placed, so that nobody who pays it later gets them, unless a payment has no
// certain outcome yet: then they stay, and the next payment ends them (claims.ts). Another browser that was
// signed in loses its checkout details when it next asks who is signed in (closeEndedSession). The Supabase
// user behind a Google sign-in goes later, from housekeeping: until then a PENDING reservation keeps staff and
// seller memberships away from it, and one that already has a membership is kept.

/**
 * A case in which something is still to be paid back or decided. On a delivered order, the case of a stock
 * hold stays open for ever once the stock was found, and so does a staff request that finance refused before
 * DR-208, so these count only with an amount owed or a live refund in them. The source alone does not settle it: a
 * later return is refunded through the same open case.
 */
const UNFINISHED_CASE = {
  state: "OPEN",
  OR: [
    { order: { state: { not: "DELIVERED" } } },
    // An overpayment or a payment under review is owed before anybody asks for its refund.
    { source: { notIn: ["STOCK_HOLD", "STAFF_REQUEST"] } },
    { obligations: { some: { source: { notIn: [...NOT_OWED_OBLIGATION_SOURCES] } } } },
    { refunds: { some: { OR: [
      { state: { in: ["REQUESTED", "APPROVED", "QUEUED", "SUBMITTED", "PENDING"] } },
      { state: "FAILED", verificationFlag: "NEEDS_REVIEW" },
      // Paid with another amount than approved: finance still has to settle it.
      { verificationFlag: "MISMATCH" },
    ] } } },
  ],
} satisfies Prisma.RefundCaseWhereInput;

/**
 * Why the account cannot go yet, if an order in it still needs something: paid and not delivered yet, a refund or
 * return that is not finished, or a payment being made right now. An abandoned order (unpaid, its stock hold over)
 * does not count. The caller holds the customer lock, which every claim also needs.
 */
async function unfinishedOrder(tx: Tx, customerId: string): Promise<string | null> {
  const referenceOf = async (reasons: Prisma.OrderWhereInput[]) => (await tx.orderClaim.findFirst({
    where: { customerId, revokedAt: null, order: { OR: reasons } }, orderBy: { createdAt: "asc" }, select: { order: { select: { reference: true } } },
  }))?.order.reference;
  const unfinished = await referenceOf([
    { state: { in: ["PAID", "PREPARING", "ON_HOLD", "DISPATCHED"] } },
    // A return is refunded through a case too. A case closes when all it owes has been paid back, or is left for
    // BeautyBOX to pay directly.
    { refundCases: { some: UNFINISHED_CASE } },
    { refundObligations: { some: UNPAID_DIRECT_REFUND } },
    { state: "AWAITING_PAYMENT", reservations: { some: { state: "ACTIVE", expiresAt: { gt: now() } } } },
  ]);
  if (unfinished) return `Order ${unfinished} is not finished yet. You can delete your account when it is delivered and any refund is complete.`;
  // Asked for and not recorded, declined or cancelled yet. Asking also takes the customer lock.
  const returning = await referenceOf([{ returnRequests: { some: { state: { in: OPEN_RETURN_REQUEST_STATES } } } }]);
  return returning ? `Order ${returning} has an open return request. You can delete your account when that request is finished.` : null;
}

/**
 * The account's unpaid orders with a cancellation request or alerts still going. Somebody else may pay such an
 * order later, on the phone it was placed on. Left out while a payment has no certain outcome yet: nobody else can
 * pay the order then, and if the money still arrives, staff must see that the shopper asked to cancel. If it does
 * not, the next payment by somebody else ends them (claimAtCheckout).
 */
async function unpaidWithRequestOrAlerts(tx: Tx, customerId: string): Promise<string[]> {
  const orders = await tx.order.findMany({
    where: {
      state: "AWAITING_PAYMENT", claims: { some: { customerId, revokedAt: null } },
      attempts: { none: { OR: [{ state: { in: ["CREATED", "PENDING"] } }, { verificationFlag: { not: null } }] } },
      OR: [
        { operations: { some: { type: "CANCELLATION_REQUEST", state: "PENDING" } } },
        { pushEnrollments: { some: { subscription: { not: null } } } },
      ],
    },
    orderBy: { id: "asc" }, select: { id: true },
  });
  return orders.map((order) => order.id);
}

/** POST /account/deletion. The code must have been made for this very account, not only in this browser. */
export async function deleteAccount(
  customer: CustomerContext, input: { codeId: string; code: string; confirm: "DELETE" }, browserToken: string, browser: BrowserAccess,
  requestId: string | null = null,
): Promise<void> {
  if (input.confirm !== "DELETE") {
    throw new DomainError("VALIDATION_ERROR", "Type DELETE to confirm.", { fieldErrors: [{ field: "confirm", message: "Type DELETE to confirm." }] });
  }
  const proof = await verifyCode({ codeId: input.codeId, code: input.code, purpose: "DELETE_ACCOUNT", browserToken, sessionId: customer.sessionId });
  const { customerId } = customer;
  await commandTransaction(async (tx) => {
    // Before any row: serializes with sign-ins and with staff and seller grants.
    await lockPersonaGrants(tx);
    // No code can be made for this account from here on, so the ones deleted below are all of them.
    await lockCustomerCodes(tx, customerId);
    // Checkouts and orders come before every row below. Undone with the rest when the deletion is refused or fails.
    await endSavedOrderAccess(tx, customerId, browser, { alsoLockUnpaid: true });
    if ((await consumeCode(tx, proof)).customerId !== customerId) throw proofRejected();
    // Lock order: customer_codes, then customer_profile.
    await tx.customerCode.deleteMany({ where: { OR: [{ customerId }, { email: customer.email, customerId: null }] } });
    const { email } = await lockActiveCustomer(tx, customerId);

    const unfinished = await unfinishedOrder(tx, customerId);
    // Rolls everything back, so the code still works once the order is finished.
    if (unfinished) throw new DomainError("ACTION_NOT_ALLOWED", unfinished);

    const at = now();
    // Read again under the customer lock: a payment that this waited for may have ended a claim.
    const unpaid = await unpaidWithRequestOrAlerts(tx, customerId);
    await tx.orderClaim.updateMany({ where: { customerId, revokedAt: null }, data: { revokedAt: at, revokedReason: "ACCOUNT_DELETED" } });
    await tx.customerAddress.deleteMany({ where: { customerId } });
    await tx.customerFavorite.deleteMany({ where: { customerId } });
    await tx.customerSession.deleteMany({ where: { customerId } });
    // DR-204: the stars of their reviews go on counting, without the words and the name.
    await clearReviewWords(tx, customerId, at);
    for (const orderId of unpaid) await endRequestAndAlerts(tx, orderId, "ACCOUNT_DELETED", customerId, requestId);
    const { supabaseUserId } = await tx.customerProfile.findUniqueOrThrow({ where: { id: customerId }, select: { supabaseUserId: true } });
    if (supabaseUserId) {
      // Only the hour, and due at once: the exact time would lead back to the deleted profile.
      const hour = new Date(Math.floor(at.getTime() / 3_600_000) * 3_600_000);
      await tx.identityDeletionReservation.createMany({
        data: [{ supabaseUserId, emailHash: identityEmailHash(email), nextAttemptAt: hour, createdAt: hour, updatedAt: hour }], skipDuplicates: true,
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
/** From this failed attempt on (about four hours in) somebody should look at it. */
const ALARMING_ATTEMPTS = 10;
/** In place of an address's keyed hash that nothing needs any more. No real hash has a colon. */
const ERASED = "erased:";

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
  // Nearly every run finds nothing, and then never holds up a grant. Decided again under the lock.
  if (!(await db().identityDeletionReservation.findFirst({ where: { state: "PENDING", nextAttemptAt: { lte: now() } }, select: { id: true } }))) {
    return { done: 0, kept: 0 };
  }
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
      await tx.identityDeletionReservation.update({
        where: { id: row.id }, data: { state: "KEPT_MEMBERSHIP", supabaseUserId: null, emailHash: ERASED + newOpaqueToken(), updatedAt: at },
      });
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
    const attempt = next.attempts + 1;
    logEvent(attempt >= ALARMING_ATTEMPTS ? "error" : "warn", "identity_deletion_failed", { reservationId: next.id, attempt });
    return { done: 0, kept: 0 };
  }
  // Closed: only the keyed hash of the address stays, for a day (eraseIdentityHashes).
  await db().identityDeletionReservation.updateMany({
    where: { id: next.id, state: "PENDING" }, data: { state: "DONE", supabaseUserId: null, updatedAt: now() },
  });
  return { done: 1, kept: 0 };
}

/**
 * A day after the identity is gone, no Google sign-in from before then can still be under way, so the hash
 * of its address goes (the row cannot: the app may not delete one). At most 500 a run, each only once.
 */
export async function eraseIdentityHashes(): Promise<number> {
  return db().$executeRaw`
    UPDATE commerce.identity_deletion_reservations SET email_hash = ${ERASED} || gen_random_uuid() WHERE id = ANY (ARRAY(
      SELECT id FROM commerce.identity_deletion_reservations
       WHERE state = 'DONE' AND updated_at < ${addSeconds(now(), -86_400)} AND NOT starts_with(email_hash, ${ERASED})
       ORDER BY updated_at LIMIT 500))`;
}
