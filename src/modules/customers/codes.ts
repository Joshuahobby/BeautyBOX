import "server-only";
import { randomInt, randomUUID } from "node:crypto";
import { z } from "zod";
import { emailAdapter, turnstileAdapter } from "@/adapters/registry";
import type { EmailSendResult } from "@/adapters/email/types";
import { Prisma } from "@/generated/prisma/client";
import { audit } from "@/modules/audit/audit";
import { addSeconds, now } from "@/modules/shared/clock";
import { DomainError } from "@/modules/shared/errors";
import { vendorEmailIsOff } from "@/modules/vendors/notifications";
import { constantTimeEqual, hashToken, newOpaqueToken } from "@/server/crypto";
import { db, transaction, type Tx } from "@/server/db";
import { rateLimit } from "@/server/http/rate-limit";
import { logEvent } from "@/server/log";

// E-mailed 6-digit codes for shoppers (Phase 2 M4a, DR-199). A code lasts 10 minutes, allows 5 attempts,
// works once, and is bound to one purpose and to the browser that asked (the bb_code cookie). Only a
// keyed hash is stored, and neither the code nor the address is ever logged. Asking for a code gives the
// same answer whoever the address belongs to: nothing here looks the address up.

export type CodePurpose = "SIGN_IN" | "CLAIM_ORDER" | "DELETE_ACCOUNT" | "CONNECT_GOOGLE";
export type IssueCodeInput = { purpose: CodePurpose; email: string; browserToken: string; customerId?: string; orderId?: string };
export type IssuedCode = { codeId: string; expiresAt: Date; resendAfterSeconds: 60 };

export const CODE_SECONDS = 600;
const RESEND_SECONDS = 60;
const MAX_ATTEMPTS = 5;
const CODE_ID = z.uuid();

export const SHOPPER_TURNSTILE_ACTION = "shopper_login";

export const proofRejected = () => new DomainError("UNAUTHORIZED", "This code is invalid or has expired.", { reason: "PROOF_REJECTED" });
const browserHash = (browserToken: string) => hashToken(`bb-code-browser|v1|${browserToken}`);
const codeMac = (id: string, purpose: CodePurpose, browser: string, secret: string) =>
  hashToken(`bb-customer-code|v1|${id}|${purpose}|${browser}|${secret}`);

const MAIL: Record<CodePurpose, { subject: string; use: string }> = {
  SIGN_IN: { subject: "Your sign-in code", use: "sign in to your BeautyBOX account" },
  CLAIM_ORDER: { subject: "Your order code", use: "save this order to a BeautyBOX account" },
  DELETE_ACCOUNT: { subject: "Your account deletion code", use: "delete your BeautyBOX account" },
  CONNECT_GOOGLE: { subject: "Your Google connection code", use: "connect Google to your BeautyBOX account" },
};

async function send(id: string, purpose: CodePurpose, to: string, code: string): Promise<EmailSendResult> {
  const { subject, use } = MAIL[purpose];
  const lines = [
    `Your code is ${code}.`,
    `Enter it to ${use}. It works for 10 minutes, in the browser where you asked for it.`,
    "Never share this code. If you did not ask for it, you can ignore this e-mail.",
  ];
  try {
    return await emailAdapter().sendTransactional({
      messageIntentId: id, idempotencyKey: id, to, subject: "BeautyBOX - " + subject,
      text: lines.join("\n\n"), html: lines.map((line) => `<p>${line}</p>`).join(""),
    });
  } catch {
    return { kind: "UNKNOWN", reason: "SEND_THREW" };
  }
}

const unavailable = () =>
  new DomainError("PROVIDER_UNAVAILABLE", "We cannot e-mail you a code at the moment. Please try again later.");

async function limitIssue(input: IssueCodeInput, email: string): Promise<{ mayDeliver: boolean }> {
  if (input.purpose !== "CLAIM_ORDER") {
    await rateLimit("customerCodeEmail", "email:" + email);
    return { mayDeliver: true };
  }
  // The address behind an order is not the asker's own, so its limit must not show: the asking account is
  // limited openly, and an address that already had its three codes silently gets no more.
  await rateLimit("customerCodeEmail", "claim-customer:" + input.customerId);
  try {
    await rateLimit("customerCodeEmail", "claim-email:" + email);
    return { mayDeliver: true };
  } catch (error) {
    if (error instanceof DomainError && error.code === "RATE_LIMITED") return { mayDeliver: false };
    throw error;
  }
}

async function issue(input: IssueCodeInput, wanted: boolean): Promise<IssuedCode> {
  const { purpose, customerId, orderId } = input;
  const email = input.email.trim().toLowerCase();
  if (purpose === "CLAIM_ORDER" && !customerId) throw new Error("A claim code needs the asking customer");
  // Refused before the limits and any write: a code that cannot be sent is never issued.
  if (await vendorEmailIsOff()) throw unavailable();
  const { mayDeliver } = await limitIssue(input, email);
  const deliver = wanted && mayDeliver;

  const browser = browserHash(input.browserToken);
  const id = randomUUID();
  const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
  const expiresAt = await transaction(async (tx) => {
    // One browser asks for one code at a time.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"beautybox:customer-code:" + browser}))`;
    const at = now();
    const last = await tx.customerCode.findFirst({
      // A shopper who mistyped the address can correct it at once. A claim waits whatever order it names,
      // so the wait never tells a matched order from an unmatched one.
      where: { browserHash: browser, purpose, createdAt: { gt: addSeconds(at, -RESEND_SECONDS) }, ...(purpose === "CLAIM_ORDER" ? {} : { email }) },
      orderBy: { createdAt: "desc" }, select: { createdAt: true },
    });
    if (last) {
      throw new DomainError("RATE_LIMITED", "Please wait before requesting another code.", {
        retryAfterSeconds: Math.max(1, Math.ceil((addSeconds(last.createdAt, RESEND_SECONDS).getTime() - at.getTime()) / 1000)),
      });
    }
    // Only this browser's earlier codes: asking elsewhere cannot cancel someone else's sign-in.
    await tx.customerCode.updateMany({ where: { browserHash: browser, purpose, consumedAt: null, expiresAt: { gt: at } }, data: { expiresAt: at } });
    const until = addSeconds(at, CODE_SECONDS);
    await tx.customerCode.create({ data: {
      id, purpose, email, browserHash: browser, customerId, orderId, createdAt: at, expiresAt: until,
      // A code that is not delivered is keyed to a random secret, so no six digits can ever match it.
      codeMac: codeMac(id, purpose, browser, deliver ? code : newOpaqueToken()),
    } });
    await audit(tx, {
      actor: { type: "CUSTOMER", id: customerId ?? null }, entityType: "customer_code", entityId: id,
      action: "CUSTOMER_CODE_ISSUED", after: { purpose },
    });
    return until;
  });

  const issued: IssuedCode = { codeId: id, expiresAt, resendAfterSeconds: RESEND_SECONDS };
  if (!deliver) return issued;
  const result = await send(id, purpose, email, code);
  if (result.kind === "ACCEPTED") return issued;
  logEvent("warn", "customer_code_not_confirmed", { codeId: id, purpose, outcome: result.kind });
  // UNKNOWN may have arrived, and the answer already tells the shopper to look in the inbox. For a claim, a
  // refused delivery would reveal that the order was found, so the answer stays the same there too.
  if (result.kind === "UNKNOWN" || purpose === "CLAIM_ORDER") return issued;
  await db().customerCode.updateMany({ where: { id, consumedAt: null }, data: { expiresAt: now() } });
  throw unavailable();
}

/** Stores a code and e-mails it straight after the commit. 503 when it cannot have been sent. */
export function issueCode(input: IssueCodeInput): Promise<IssuedCode> {
  return issue(input, true);
}

/**
 * The same answer, limits and stored row as issueCode, but nothing is sent and the code can never verify.
 * For a request that must not reveal whether it matched anything (an order claim).
 */
export function issueSilentCode(input: IssueCodeInput): Promise<IssuedCode> {
  return issue(input, false);
}

/** POST /account/codes with the address the shopper typed: network limit, then the security check, then the code. */
export async function requestShopperCode(
  input: { purpose: "SIGN_IN" | "CONNECT_GOOGLE"; email: string; turnstileToken: string; browserToken: string },
  meta: { remoteIp: string },
): Promise<IssuedCode> {
  await rateLimit("customerCodeAddress", "ip:" + meta.remoteIp);
  await assertHuman(input.turnstileToken, meta.remoteIp);
  return issueCode({ purpose: input.purpose, email: input.email, browserToken: input.browserToken });
}

export async function assertHuman(token: string, remoteIp: string): Promise<void> {
  const human = await turnstileAdapter().verify({ token, expectedAction: SHOPPER_TURNSTILE_ACTION, remoteIp });
  if (!human) throw new DomainError("FORBIDDEN", "We could not verify that you are not a robot. Please try again.");
}

// An in-process proof cannot be supplied in a request body. Only pass it to the transaction for this
// request. Its id identifies the immutable bindings.
const verified = Symbol("verified customer code");
export type CodeProof = { readonly [verified]: string };

/** Call BEFORE opening the mutation transaction. Even a rejected guess commits. */
export async function verifyCode(input: { codeId: string; code: string; purpose: CodePurpose; browserToken: string }): Promise<CodeProof> {
  if (!CODE_ID.safeParse(input.codeId).success) throw proofRejected();
  const browser = browserHash(input.browserToken);
  const open = Prisma.sql`id = ${input.codeId}::uuid AND purpose = ${input.purpose} AND browser_hash = ${browser}
    AND consumed_at IS NULL AND expires_at > ${now()} AND attempts < ${MAX_ATTEMPTS}`;
  const [target] = await db().$queryRaw<{ email: string; customerId: string | null }[]>`
    SELECT email, customer_id AS "customerId" FROM commerce.customer_codes WHERE ${open}`;
  if (!target) throw proofRejected();
  // Counted against the address being proved, so new codes or browsers do not buy more guesses. For a claim
  // the asker does not know the address, so the asking account is counted.
  await rateLimit("customerCodeVerify", input.purpose === "CLAIM_ORDER" ? "customer:" + target.customerId : "email:" + target.email);
  const [row] = await db().$queryRaw<{ id: string; code_mac: string }[]>`
    UPDATE commerce.customer_codes SET attempts = attempts + 1 WHERE ${open} RETURNING id, code_mac`;
  if (!row || !constantTimeEqual(row.code_mac, codeMac(row.id, input.purpose, browser, input.code))) throw proofRejected();
  return Object.freeze({ [verified]: row.id });
}

/** Spends the proof in the same transaction as the change it allows. */
export async function consumeCode(tx: Tx, proof: CodeProof): Promise<{ email: string; customerId: string | null; orderId: string | null }> {
  const id = proof?.[verified];
  if (!id) throw proofRejected();
  // The successful guess may itself have been attempt five, so attempts are not checked again.
  const [row] = await tx.$queryRaw<{ email: string; customerId: string | null; orderId: string | null }[]>`
    UPDATE commerce.customer_codes SET consumed_at = ${now()}
    WHERE id = ${id}::uuid AND consumed_at IS NULL AND expires_at > ${now()}
    RETURNING email, customer_id AS "customerId", order_id AS "orderId"`;
  if (!row) throw proofRejected();
  return row;
}
