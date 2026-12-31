import "server-only";
import { randomInt, randomUUID } from "node:crypto";
import { z } from "zod";
import { Prisma } from "@/generated/prisma/client";
import { addSeconds, now } from "@/modules/shared/clock";
import { DomainError } from "@/modules/shared/errors";
import { canonicalJson, constantTimeEqual, hashToken, sha256Hex } from "@/server/crypto";
import { db, transaction, type Tx } from "@/server/db";
import { rateLimit } from "@/server/http/rate-limit";
import type { VendorContext } from "./identity";
import { enqueueVendorNotification, vendorEmailIsOff, vendorNotificationJobId } from "./notifications";

export const STEEP_DISCOUNT_ACTION = "VENDOR_STEEP_DISCOUNT";

type Binding = {
  action: string;
  resourceId?: string | null;
  expectedVersion?: number | null;
  payload: unknown;
};

const denied = () => new DomainError("UNAUTHORIZED", "This code is invalid or has expired.", { reason: "PROOF_REJECTED" });
const challengeUuid = z.uuid();
const mac = (ctx: VendorContext, id: string, otp: string) =>
  hashToken(`${id}:${otp}:${ctx.sessionId}:${ctx.credentialEpoch}`);

function membership(ctx: VendorContext) {
  return Prisma.sql`id = ${ctx.membershipId}::uuid AND auth_user_id = ${ctx.authUserId}::uuid
    AND seller_id = ${ctx.sellerId}::uuid AND is_active AND credential_epoch = ${ctx.credentialEpoch}
    AND mfa_state = ${ctx.mfaState}::commerce."VendorMfaState" AND mfa_state <> 'RECOVERY_PENDING' AND superseded_at IS NULL`;
}

// Serialize issuance and consumption with changes to the owner's credentials.
async function lockMember(tx: Tx, ctx: VendorContext) {
  const rows = await tx.$queryRaw<{ email: string }[]>`
    SELECT email FROM commerce.seller_memberships WHERE ${membership(ctx)} FOR UPDATE`;
  if (!rows[0] || rows[0].email !== ctx.email) throw new DomainError("UNAUTHORIZED", "Sign in again.", { reason: "SESSION_ENDED" });
}

export async function issueStepUpChallenge(ctx: VendorContext, input: Binding) {
  // Refused before the rate limit and any write: a code that cannot be sent is never issued.
  if (await vendorEmailIsOff()) {
    throw new DomainError("PROVIDER_UNAVAILABLE", "We cannot email you a code at the moment. Nothing was sent. Please try again later or contact BeautyBOX support.");
  }
  await rateLimit("vendorStepUpIssue", ctx.authUserId);
  return transaction(async (tx) => {
    await lockMember(tx, ctx);
    const at = now();
    const last = await tx.stepUpChallenge.findFirst({
      where: { actorAuthUserId: ctx.authUserId, sellerId: ctx.sellerId },
      orderBy: { createdAt: "desc" }, select: { createdAt: true },
    });
    if (last && addSeconds(last.createdAt, 60) > at) {
      throw new DomainError("RATE_LIMITED", "Please wait before requesting another code.", {
        retryAfterSeconds: Math.ceil((addSeconds(last.createdAt, 60).getTime() - at.getTime()) / 1000),
      });
    }
    await tx.stepUpChallenge.updateMany({
      where: { sellerId: ctx.sellerId, action: input.action, consumedAt: null, expiresAt: { gt: at } },
      data: { expiresAt: at },
    });
    const id = randomUUID();
    const otp = randomInt(0, 1_000_000).toString().padStart(6, "0");
    const expiresAt = addSeconds(at, 600);
    await tx.stepUpChallenge.create({ data: {
      id, sellerId: ctx.sellerId, actorAuthUserId: ctx.authUserId, sessionId: ctx.sessionId,
      credentialEpoch: ctx.credentialEpoch, action: input.action, resourceId: input.resourceId,
      expectedVersion: input.expectedVersion, boundPayloadHash: sha256Hex(canonicalJson(input.payload)),
      codeMac: mac(ctx, id, otp), createdAt: at, expiresAt,
    } });
    const notificationId = await enqueueVendorNotification(tx, {
      sellerId: ctx.sellerId, recipientEmail: ctx.email, eventType: "VENDOR_STEP_UP_OTP",
      dedupeKey: "vendor-otp:" + id, challengeId: id, otp,
    });
    // For the server only: never part of a response.
    return { challengeId: id, expiresAt, sendJobId: await vendorNotificationJobId(tx, notificationId) };
  });
}

function active(ctx: VendorContext, challengeId: string) {
  if (!challengeUuid.safeParse(challengeId).success) throw denied();
  return Prisma.sql`id = ${challengeId}::uuid AND actor_auth_user_id = ${ctx.authUserId}::uuid
    AND seller_id = ${ctx.sellerId}::uuid AND session_id = ${ctx.sessionId}
    AND credential_epoch = ${ctx.credentialEpoch} AND consumed_at IS NULL AND expires_at > ${now()}
    AND EXISTS (SELECT 1 FROM commerce.seller_memberships WHERE ${membership(ctx)})`;
}

export async function getActiveStepUpChallenge(ctx: VendorContext, challengeId: string) {
  const [row] = await db().$queryRaw<{ challengeId: string; action: string; expiresAt: Date }[]>`
    SELECT id AS "challengeId", action, expires_at AS "expiresAt" FROM commerce.step_up_challenges
    WHERE ${active(ctx, challengeId)} AND attempts < 5`;
  return row ?? null;
}

type Challenge = Binding & { challengeId: string };
function matches(ctx: VendorContext, input: Challenge) {
  return Prisma.sql`${active(ctx, input.challengeId)} AND action = ${input.action}
    AND resource_id IS NOT DISTINCT FROM ${input.resourceId ?? null}::text
    AND expected_version IS NOT DISTINCT FROM ${input.expectedVersion ?? null}::int
    AND bound_payload_hash = ${sha256Hex(canonicalJson(input.payload))}`;
}

// An in-process proof cannot be supplied in a request body. Only pass it to
// the transaction for this request. Its id identifies the immutable bindings.
const verified = Symbol("verified challenge");
type Proof = { readonly [verified]: string };

/** Call BEFORE opening the mutation transaction. Even a rejected guess commits. */
export async function verifyStepUpChallenge(ctx: VendorContext, input: Challenge & { otp: string }): Promise<Proof> {
  await rateLimit("vendorStepUpVerify", ctx.authUserId);
  const [row] = await db().$queryRaw<{ id: string; code_mac: string; attempts: number }[]>`
    UPDATE commerce.step_up_challenges SET attempts = attempts + 1
    WHERE ${matches(ctx, input)} AND attempts < 5 RETURNING id, code_mac, attempts`;
  if (!row || !constantTimeEqual(row.code_mac, mac(ctx, row.id, input.otp))) throw denied();
  return Object.freeze({ [verified]: row.id });
}

/** Consume in the same transaction as the versioned mutation and its audit. */
export async function verifyAndConsumeStepUpChallenge(tx: Tx, ctx: VendorContext, input: Challenge & { proof: Proof }) {
  if (input.proof?.[verified] !== input.challengeId) throw denied();
  await lockMember(tx, ctx);
  // The successful guess may itself be attempt five.
  const count = await tx.$executeRaw`
    UPDATE commerce.step_up_challenges SET consumed_at = ${now()} WHERE ${matches(ctx, input)}`;
  if (count !== 1) throw denied();
}
