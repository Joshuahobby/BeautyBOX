import "server-only";
import { audit } from "@/modules/audit/audit";
import { endSavedOrderAccess, type BrowserAccess } from "@/modules/orders/access";
import { currentSettings } from "@/modules/settings/settings";
import { addSeconds, now } from "@/modules/shared/clock";
import { DomainError, isDomainError, notFound } from "@/modules/shared/errors";
import { setCommandTimeouts } from "@/modules/shared/locks";
import { lockPersonaGrants, sameEmail } from "@/modules/shared/personas";
import { hashToken, newOpaqueToken } from "@/server/crypto";
import { db, isCommandTimeout, transaction, type Tx } from "@/server/db";
import { logEvent } from "@/server/log";
import { consumeCode, verifyCode } from "./codes";
import { cleanText } from "./text";

// Shopper identity (Phase 2 M4a, DR-199). It is owned by the app, not by a Supabase session: the
// bb_account cookie holds a random token whose keyed hash is stored here, and nothing under /vendor or
// /staff reads it. One verified e-mail address is one account. Accounts are optional; while the
// shopperAccountsEnabled setting is off nobody is signed in and every account route answers 404.

export const ACCOUNT_COOKIE = "bb_account";
const SESSION_SECONDS = 30 * 24 * 60 * 60; // fixed: use never extends it

export type CustomerContext = Readonly<{ customerId: string; sessionId: string; email: string; displayName: string | null }>;
export type SignInMethod = "EMAIL_CODE" | "GOOGLE";
export type SignedIn = {
  customer: { email: string; displayName: string | null }; token: string; expiresAt: Date;
  /** The session of somebody else that this browser's cookie was for until now, live or over (closeReplacedAccount). */
  replaced: { customerId: string | null } | null;
};

export async function assertShopperAccountsOn(): Promise<void> {
  if (!(await currentSettings()).shopperAccountsEnabled) throw notFound();
}

/** A session that is over: signed out or deleted elsewhere, or expired. Without its row nobody knows whose it was. */
export type EndedSession = { customerId: string | null };

const wellFormed = (rawToken: string | null | undefined): rawToken is string => !!rawToken && rawToken.length >= 32 && rawToken.length <= 128;

/** Who the cookie belongs to. A missing or malformed cookie costs a guest no query. */
export async function resolveCustomer(rawToken: string | null | undefined): Promise<CustomerContext | null> {
  return (await readSession(rawToken)).customer;
}

/** resolveCustomer, which also says when the cookie is of a session that is over (closeEndedSession). */
export async function readSession(rawToken: string | null | undefined): Promise<{ customer: CustomerContext | null; ended: EndedSession | null }> {
  if (!wellFormed(rawToken)) return { customer: null, ended: null };
  if (!(await currentSettings()).shopperAccountsEnabled) return { customer: null, ended: null };
  const session = await db().customerSession.findUnique({
    where: { tokenHash: hashToken(rawToken) },
    select: { id: true, expiresAt: true, revokedAt: true, customer: { select: { id: true, email: true, displayName: true, deletedAt: true } } },
  });
  if (!session) return { customer: null, ended: { customerId: null } };
  const { customer } = session;
  if (session.revokedAt || session.expiresAt <= now() || customer.deletedAt || !customer.email) {
    return { customer: null, ended: { customerId: customer.id } };
  }
  return { customer: { customerId: customer.id, sessionId: session.id, email: customer.email, displayName: customer.displayName }, ended: null };
}

/** A new session with a token of its own; an existing token is never adopted. Lock the customer first. */
export async function openCustomerSession(tx: Tx, customerId: string, method: SignInMethod): Promise<{ token: string; expiresAt: Date }> {
  const token = newOpaqueToken();
  const at = now();
  const expiresAt = addSeconds(at, SESSION_SECONDS);
  await tx.customerSession.create({ data: { customerId, tokenHash: hashToken(token), method, createdAt: at, expiresAt } });
  return { token, expiresAt };
}

/** Ends every open session of the customer, or only the one named. Returns how many ended. */
export async function endCustomerSessions(tx: Tx, customerId: string, only?: { sessionId: string }): Promise<number> {
  const { count } = await tx.customerSession.updateMany({
    where: { customerId, revokedAt: null, ...(only ? { id: only.sessionId } : {}) }, data: { revokedAt: now() },
  });
  return count;
}

/**
 * Locks an active customer. Lock order (shared/locks.ts): the persona lock and the code locks, then the
 * order, then customer_codes, then customer_profile, then order_claims, then sessions. So lock the order
 * first, then spend a code, then call this. Null when deleted.
 */
export async function lockCustomer(tx: Tx, customerId: string): Promise<{ id: string; email: string } | null> {
  const [row] = await tx.$queryRaw<{ id: string; email: string }[]>`
    SELECT id, email FROM commerce.customer_profiles WHERE id = ${customerId}::uuid AND deleted_at IS NULL FOR UPDATE`;
  return row ?? null;
}

export const sessionEnded = () => new DomainError("UNAUTHORIZED", "Sign in to continue.", { reason: "SESSION_ENDED" });

/** lockCustomer for a signed-in request: an account deleted meanwhile answers like an ended session. */
export async function lockActiveCustomer(tx: Tx, customerId: string): Promise<{ id: string; email: string }> {
  const customer = await lockCustomer(tx, customerId);
  if (!customer) throw sessionEnded();
  return customer;
}

/** A staff member (active or not) never holds a shopper account. Call after lockPersonaGrants. */
export async function isStaffIdentity(tx: Tx, identity: { email: string; authUserId?: string }): Promise<boolean> {
  const staff = await tx.staffMember.findFirst({
    where: { OR: [
      { email: sameEmail(identity.email) },
      ...(identity.authUserId ? [{ authUserId: identity.authUserId }] : []),
    ] },
    select: { id: true },
  });
  return staff !== null;
}

/**
 * Ends the session whose cookie a sign-in replaces, if it is not over yet. Returns whose it was unless it is
 * the same shopper's, also when it ended elsewhere before; without its row nobody knows whose.
 */
async function endReplacedSession(tx: Tx, rawToken: string | null | undefined, customerId: string): Promise<SignedIn["replaced"]> {
  if (!wellFormed(rawToken)) return null;
  const tokenHash = hashToken(rawToken);
  const select = { customerId: true } as const;
  const [endedNow] = await tx.customerSession.updateManyAndReturn({ where: { tokenHash, revokedAt: null }, data: { revokedAt: now() }, select });
  const previous = endedNow ?? (await tx.customerSession.findUnique({ where: { tokenHash }, select })) ?? { customerId: null };
  return previous.customerId === customerId ? null : previous;
}

/**
 * Opens the session and writes the audit row, in the caller's transaction. The session this browser held
 * until now ends, so signing in again never leaves an older one open behind the replaced cookie.
 */
export async function startSignedInSession(
  tx: Tx, customer: { id: string; email: string; displayName: string | null }, method: SignInMethod,
  meta: { previousToken?: string | null; requestId: string | null },
): Promise<SignedIn> {
  const replaced = await endReplacedSession(tx, meta.previousToken, customer.id);
  const session = await openCustomerSession(tx, customer.id, method);
  await audit(tx, {
    actor: { type: "CUSTOMER", id: customer.id }, entityType: "customer_profile", entityId: customer.id,
    action: "CUSTOMER_SIGNED_IN", after: { method }, requestId: meta.requestId,
  });
  return { customer: { email: customer.email, displayName: customer.displayName }, ...session, replaced };
}

export async function auditAccountCreated(tx: Tx, customerId: string, method: SignInMethod, requestId: string | null) {
  await audit(tx, {
    actor: { type: "CUSTOMER", id: customerId }, entityType: "customer_profile", entityId: customerId,
    action: "CUSTOMER_ACCOUNT_CREATED", after: { method }, requestId,
  });
}

const staffAddress = () =>
  new DomainError("FORBIDDEN", "This address belongs to a BeautyBOX staff account. Use another e-mail address to shop with an account.");

/**
 * POST /account/session with an e-mailed code. The first right code for an address opens its account.
 * The proof is spent even when the address turns out to be a staff member's, which is only said here,
 * after the code proved the address.
 */
export async function signInWithCode(
  input: { codeId: string; code: string; browserToken: string; knownBrowser?: string },
  meta: { previousToken?: string | null; requestId: string | null },
): Promise<SignedIn> {
  const proof = await verifyCode({ ...input, purpose: "SIGN_IN" });
  const signedIn = await transaction(async (tx) => {
    // Before any row: serializes with staff and seller grants, and with another first sign-in.
    await lockPersonaGrants(tx);
    const { email } = await consumeCode(tx, proof);
    if (await isStaffIdentity(tx, { email })) return null;
    const existing = await tx.customerProfile.findFirst({ where: { email, deletedAt: null }, select: { id: true } });
    const id = existing?.id ?? (await tx.customerProfile.create({ data: { email }, select: { id: true } })).id;
    if (!existing) await auditAccountCreated(tx, id, "EMAIL_CODE", meta.requestId);
    // The account may have been deleted between the read and the lock; the shopper then asks again.
    if (!(await lockCustomer(tx, id))) throw new DomainError("CONFLICT", "Your account changed. Please sign in again.");
    const { displayName } = await tx.customerProfile.findUniqueOrThrow({ where: { id }, select: { displayName: true } });
    return startSignedInSession(tx, { id, email, displayName }, "EMAIL_CODE", meta);
  });
  if (!signedIn) throw staffAddress();
  return signedIn;
}

/**
 * What a sign-out closes in this browser, beside a request that must be answered in any case: a failure is
 * only logged, and a row somebody else holds is not waited for. True when it is closed.
 */
async function closeInPassing(
  customerId: string | null, browser: () => Promise<BrowserAccess>, failed: "replaced_account_not_closed" | "ended_session_not_closed", requestId: string | null,
): Promise<boolean> {
  try {
    const presented = await browser();
    await transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '1s'`;
      await tx.$executeRaw`SET LOCAL statement_timeout = '2s'`;
      await endSavedOrderAccess(tx, customerId, presented);
    }, { attempts: 1, timeoutMs: 3_000 });
    return true;
  } catch (error) {
    logEvent("error", failed, { requestId, code: isDomainError(error) ? error.code : "UNEXPECTED" });
    return false;
  }
}

/**
 * After signing in as somebody else without signing out, or after that session ended elsewhere: this browser no
 * longer opens the previous account's orders or shows its details at checkout, as after a sign-out. When nobody
 * knows any more whose session it was, only the checkout is emptied (closeEndedSession). In its own transaction,
 * because the sign-in locks the customer and checkouts and orders come first. The sign-in has happened, and the
 * shopper gets the answer, with its cookie, only after this.
 */
export async function closeReplacedAccount(signedIn: SignedIn, browser: () => Promise<BrowserAccess>, requestId: string | null): Promise<void> {
  if (signedIn.replaced) await closeInPassing(signedIn.replaced.customerId, browser, "replaced_account_not_closed", requestId);
}

/**
 * A session that ended elsewhere (signed out everywhere, or the account deleted) counts as leaving the account
 * here too, once this browser presents its cookie. When the row is gone, only the checkout can be emptied: which
 * orders were the account's is no longer known. That is so after a deletion. Housekeeping keeps the row for 30
 * days after the end, and no cookie lasts longer than 30 days from the sign-in. False when it did not work: keep
 * the cookie then, and the next request tries again. Repeating it is harmless.
 */
export const closeEndedSession = (ended: EndedSession, browser: () => Promise<BrowserAccess>, requestId: string | null): Promise<boolean> =>
  closeInPassing(ended.customerId, browser, "ended_session_not_closed", requestId);

/**
 * A sign-out waits at most 5 seconds for a row that somebody else holds. It is then undone as a whole, so the
 * shopper is certainly still signed in: they hear so (409) and try again.
 */
async function signingOut(work: (tx: Tx) => Promise<void>): Promise<void> {
  try {
    await transaction(async (tx) => {
      await setCommandTimeouts(tx);
      await work(tx);
    });
  } catch (error) {
    if (!isCommandTimeout(error)) throw error;
    throw new DomainError("CONFLICT", "One of your orders is being updated. Please try again in a moment.");
  }
}

/** DELETE /account/session: ends this browser's session, its access to the account's orders and the details at checkout. */
export async function signOut(customer: CustomerContext, browser: BrowserAccess, requestId: string | null): Promise<void> {
  await signingOut(async (tx) => {
    const ordersClosed = await endSavedOrderAccess(tx, customer.customerId, browser); // locks checkouts and orders, so it comes first
    if ((await endCustomerSessions(tx, customer.customerId, { sessionId: customer.sessionId })) === 0) return;
    await audit(tx, {
      actor: { type: "CUSTOMER", id: customer.customerId }, entityType: "customer_profile", entityId: customer.customerId,
      action: "CUSTOMER_SIGNED_OUT", after: { ordersClosed }, requestId,
    });
  });
}

/**
 * DELETE /account/session?everywhere=true: ends every session of the shopper, this one included. Only this
 * browser's own access to the account's orders, and its checkout details, end with it: no other browser presents
 * its guest session here. Those end when that browser next asks who is signed in (closeEndedSession).
 */
export async function signOutEverywhere(customer: CustomerContext, browser: BrowserAccess, requestId: string | null): Promise<void> {
  const { customerId } = customer;
  await signingOut(async (tx) => {
    const ordersClosed = await endSavedOrderAccess(tx, customerId, browser); // locks checkouts and orders, so it comes first
    // A sign-in opens its session under this lock too, so one is either ended here or began afterwards.
    if (!(await lockCustomer(tx, customerId))) return;
    const sessions = await endCustomerSessions(tx, customerId);
    if (sessions === 0) return;
    await audit(tx, {
      actor: { type: "CUSTOMER", id: customerId }, entityType: "customer_profile", entityId: customerId,
      action: "CUSTOMER_SIGNED_OUT_EVERYWHERE", after: { sessions, ordersClosed }, requestId,
    });
  });
}

export type Profile = { email: string; displayName: string | null; googleConnected: boolean };

/** GET /account/profile. */
export async function readProfile(customer: CustomerContext): Promise<Profile> {
  const row = await db().customerProfile.findFirst({
    where: { id: customer.customerId, deletedAt: null }, select: { email: true, displayName: true, googleSubject: true },
  });
  if (!row?.email) throw sessionEnded();
  return { email: row.email, displayName: row.displayName, googleConnected: row.googleSubject !== null };
}

/** PATCH /account/profile: the name only, blank to clear it. The address is the account and never changes here. */
export async function saveDisplayName(customer: CustomerContext, name: string | null, requestId: string | null): Promise<Profile> {
  const displayName = (name && cleanText(name)) || null;
  if (displayName && displayName.length > 80) {
    throw new DomainError("VALIDATION_ERROR", "Check the highlighted details.", {
      fieldErrors: [{ field: "displayName", message: "Use 80 characters or fewer." }],
    });
  }
  const { customerId } = customer;
  await transaction(async (tx) => {
    await lockActiveCustomer(tx, customerId);
    await tx.customerProfile.update({ where: { id: customerId }, data: { displayName, updatedAt: now(), version: { increment: 1 } } });
    await audit(tx, {
      actor: { type: "CUSTOMER", id: customerId }, entityType: "customer_profile", entityId: customerId, action: "CUSTOMER_PROFILE_SAVED", requestId,
    });
  });
  return readProfile(customer);
}

const DAY_SECONDS = 86_400;
const PURGE_BATCH = 500;

/**
 * Codes go a day after they expire, sessions 30 days after they ended (DR-199). At most 500 of each per
 * run, the oldest first; the next run, a minute later, takes the rest. Every branch reads one index.
 */
export async function purgeSignInRecords(): Promise<{ customerCodesDeleted: number; customerSessionsDeleted: number }> {
  const spent = addSeconds(now(), -DAY_SECONDS);
  const ended = addSeconds(now(), -30 * DAY_SECONDS);
  const customerCodesDeleted = await db().$executeRaw`
    DELETE FROM commerce.customer_codes WHERE id = ANY (ARRAY(
      SELECT id FROM commerce.customer_codes WHERE expires_at < ${spent} ORDER BY expires_at LIMIT ${PURGE_BATCH}))`;
  const customerSessionsDeleted = await db().$executeRaw`
    DELETE FROM commerce.customer_sessions WHERE id = ANY (ARRAY(
      (SELECT id FROM commerce.customer_sessions WHERE revoked_at < ${ended} ORDER BY revoked_at LIMIT ${PURGE_BATCH})
      UNION
      (SELECT id FROM commerce.customer_sessions WHERE expires_at < ${ended} ORDER BY expires_at LIMIT ${PURGE_BATCH})
      LIMIT ${PURGE_BATCH}))`;
  return { customerCodesDeleted, customerSessionsDeleted };
}
