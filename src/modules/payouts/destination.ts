import "server-only";
import { z } from "zod";
import type { Seller } from "@/generated/prisma/client";
import { audit } from "@/modules/audit/audit";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { lockSellers, setCommandTimeouts } from "@/modules/shared/locks";
import { maskPhone } from "@/modules/shared/phone";
import { assertSafeStaffReason } from "@/modules/shared/sensitive-text";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import type { VendorContext } from "@/modules/vendors/identity";
import { issueStepUpChallenge, verifyAndConsumeStepUpChallenge, verifyStepUpChallenge } from "@/modules/vendors/step-up";
import { queueSecurityNotices } from "@/modules/vendors/notice-recipients";
import { canonicalJson, decryptField, encryptField, hashToken, sha256Hex } from "@/server/crypto";
import { db, transaction, type Tx } from "@/server/db";
import { vendorOnboardingDraftInput, type VendorOnboardingDraftInput } from "@/server/http/vendor-schemas";
import { DESTINATION_COOLDOWN_MS, invalidateDraftPayouts } from "./payouts";

type Destination = NonNullable<VendorOnboardingDraftInput["payout"]>;

// Both onboarding and approved shops use the same change test. An unchanged autosave
// must never restart the cooldown or invalidate a reservation.
export function destinationChange(seller: Seller, payout: Destination) {
  if (seller.payoutMethod === payout.method && seller.payoutAccountHolderName === payout.accountHolderName &&
      seller.payoutDestinationEncrypted && decryptField(seller.payoutDestinationEncrypted) === payout.destination) return null;
  return {
    payoutMethod: payout.method,
    payoutDestinationEncrypted: encryptField(payout.destination),
    payoutDestinationMasked: payout.method === "BANK_TRANSFER" ? "••••" + payout.destination.slice(-4) : maskPhone(payout.destination),
    payoutAccountHolderName: payout.accountHolderName,
    payoutDestinationVersion: { increment: 1 },
    payoutAccountUpdatedAt: now(),
    payoutDestinationVerifiedAt: null,
  };
}

const VERSION_CHANGED = () => new DomainError("VERSION_CONFLICT", "The shop changed. Reload before continuing.");
const NOT_PAYABLE = () => new DomainError("ACTION_NOT_ALLOWED", "This shop must be active and approved, or closed.");
/** An approved shop, or a closed one: the two BeautyBOX can owe money and pay. */
const payable = (seller: Pick<Seller, "isActive" | "status">) => seller.isActive && (seller.status === "APPROVED" || seller.status === "CLOSED");

/**
 * The shop whose payout account its owner changes and Finance checks: an approved shop, or a closed one. BeautyBOX can
 * close a shop that has no account Finance has checked (DR-216) and still owes it money, so the owner must be able to
 * give or correct the account afterwards (DR-222) and Finance to check it.
 */
async function lockPayableShop(tx: Tx, sellerId: string, version: number) {
  const [seller] = await lockSellers(tx, [sellerId]);
  if (seller?.type !== "THIRD_PARTY") throw notFound();
  if (seller.version !== version) throw VERSION_CHANGED();
  if (!payable(seller)) throw NOT_PAYABLE();
  return seller;
}

export async function verifyPayoutDestination(
  staff: StaffIdentity,
  sellerId: string,
  input: { expectedVersion: number; expectedDestinationVersion: number; reason: string },
  idempotencyKey: string,
  requestId: string | null,
): Promise<{ verifiedAt: string; destinationVersion: number }> {
  if (!can(staff.role, "payouts.execute")) throw new DomainError("FORBIDDEN", "Only Finance or an administrator can verify payout details.");
  if (!z.uuid().safeParse(sellerId).success) throw notFound();
  const reason = input.reason.trim();
  if (!reason) throw new DomainError("VALIDATION_ERROR", "Give a reason for verifying the destination.");
  assertSafeStaffReason(reason);
  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:verify-destination:${sellerId}`, key: idempotencyKey,
      requestHash: requestHash("verifyPayoutDestination", input),
    });
    const destinationVersion = input.expectedDestinationVersion;
    // Keep the original timestamp for a retry even if the shop subsequently edits its details.
    if (claim.kind === "REPLAY") return { verifiedAt: claim.resourceId, destinationVersion };
    const seller = await lockPayableShop(tx, sellerId, input.expectedVersion);
    if (seller.payoutDestinationVersion !== destinationVersion) throw new DomainError("VERSION_CONFLICT", "The payout destination changed. Reload and verify it again.");
    if (!seller.payoutMethod || !seller.payoutDestinationEncrypted || !seller.payoutDestinationMasked || !seller.payoutAccountHolderName) {
      throw new DomainError("ACTION_NOT_ALLOWED", "The shop has not supplied a payout destination.");
    }
    // Bank references can be alphanumeric or shorter than the common staff note
    // filter's digit threshold. Never copy the actual destination into the audit.
    if (seller.payoutMethod === "BANK_TRANSFER") {
      const compact = (value: string) => value.normalize("NFKC").toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (compact(reason).includes(compact(decryptField(seller.payoutDestinationEncrypted)))) {
        throw new DomainError("VALIDATION_ERROR", "Leave payout details out of the verification reason.");
      }
    }
    const at = now();
    await tx.seller.update({ where: { id: sellerId }, data: { payoutDestinationVerifiedAt: at, version: { increment: 1 } } });
    const result = { verifiedAt: at.toISOString(), destinationVersion };
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId }, entityType: "seller", entityId: sellerId, action: "PAYOUT_DESTINATION_VERIFIED",
      after: { ...result, version: seller.version + 1 }, reason, requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "payout-verification", resourceId: result.verifiedAt, responseStatus: 200 });
    return result;
  });
}

type DestinationEdit = { expectedVersion: number; payout: Destination };

/** Only the owner, and only of an approved or closed shop: an application changes its account in the form (DR-222). */
function assertOwnerOfPayableShop(ctx: VendorContext) {
  if (ctx.role !== "OWNER" || (ctx.sellerStatus !== "APPROVED" && ctx.sellerStatus !== "CLOSED")) {
    throw new DomainError("FORBIDDEN", "Only the owner of an approved or closed shop can change payout details.");
  }
}

function bindEdit(ctx: VendorContext, input: DestinationEdit) {
  assertOwnerOfPayableShop(ctx);
  const parsed = vendorOnboardingDraftInput.shape.payout.unwrap().safeParse(input.payout);
  if (!parsed.success) throw new DomainError("VALIDATION_ERROR", "Check the payout details.");
  const binding = {
    action: "VENDOR_PAYOUT_DESTINATION", resourceId: ctx.sellerId, expectedVersion: input.expectedVersion,
    payload: { fingerprint: hashToken("vendor-payout-destination\n" + canonicalJson(parsed.data)) },
  };
  return { binding, payout: parsed.data };
}

/**
 * E-mails the owner a code for exactly this account and this version of the shop. No code is sent for a shop that has
 * changed since the page was read, or that can no longer be paid: the change would be refused anyway. An unchanged
 * account still gets a code; saving it then changes nothing.
 */
export async function issuePayoutDestinationStepUp(ctx: VendorContext, input: DestinationEdit) {
  const { binding } = bindEdit(ctx, input);
  const seller = await db().seller.findUnique({ where: { id: ctx.sellerId }, select: { type: true, version: true, isActive: true, status: true } });
  if (seller?.type !== "THIRD_PARTY") throw notFound();
  if (seller.version !== input.expectedVersion) throw VERSION_CHANGED();
  if (!payable(seller)) throw NOT_PAYABLE();
  const { expiresAt, ...challenge } = await issueStepUpChallenge(ctx, binding);
  return { ...challenge, expiresAt: expiresAt.toISOString() };
}

export async function updateVendorPayoutDestination(
  ctx: VendorContext,
  input: DestinationEdit & { challengeId: string; otp: string },
  idempotencyKey: string,
  requestId: string | null,
) {
  const { sellerId } = ctx;
  const { binding, payout } = bindEdit(ctx, input);
  const challenge = { ...binding, challengeId: input.challengeId };
  const scope = `vendor:${sellerId}:${ctx.membershipId}:payout-destination`;
  const hash = requestHash("updateVendorPayoutDestination", challenge);
  // A committed retry must not spend the code twice. Failed guesses, on the other
  // hand, must count even when the seller mutation rolls back.
  const prior = await db().idempotencyRecord.findUnique({ where: { scope_keyHash: { scope, keyHash: sha256Hex(idempotencyKey) } } });
  if (prior) {
    if (prior.requestHash !== hash || prior.resourceId !== sellerId) throw new DomainError("IDEMPOTENCY_CONFLICT", "The request key is already in use.");
    return;
  }
  const proof = await verifyStepUpChallenge(ctx, { ...challenge, otp: input.otp });
  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, { scope, key: idempotencyKey, requestHash: hash });
    if (claim.kind === "REPLAY") return;
    // MFA reset and onboarding also take the membership before the seller.
    await verifyAndConsumeStepUpChallenge(tx, ctx, { ...challenge, proof });
    const seller = await lockPayableShop(tx, sellerId, input.expectedVersion);
    const change = destinationChange(seller, payout);
    if (change) {
      await tx.seller.update({ where: { id: sellerId }, data: { ...change, version: { increment: 1 } } });
      await invalidateDraftPayouts(tx, sellerId);
      const noticesQueued = await queueSecurityNotices(
        tx, seller, "VENDOR_PAYOUT_DESTINATION_CHANGED", `vendor-payout-destination-changed:${sellerId}:${seller.payoutDestinationVersion + 1}`,
      );
      await audit(tx, {
        actor: { type: "VENDOR", id: ctx.membershipId }, entityType: "seller", entityId: sellerId, action: "PAYOUT_DESTINATION_CHANGED",
        before: { destinationVersion: seller.payoutDestinationVersion },
        after: { destinationVersion: seller.payoutDestinationVersion + 1, noticesQueued }, requestId,
      });
    }
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "seller", resourceId: sellerId, responseStatus: 200 });
  });
}

/** What the owner reads about the shop's payout account: masked, never the full number. */
export type VendorPayoutAccount = {
  /** The shop's version: sent back with the request for a code and with the change. */
  version: number;
  shopStatus: "APPROVED" | "CLOSED";
  account: { method: string; destinationMasked: string; accountHolderName: string; verifiedAt: string | null; updatedAt: string | null } | null;
  /** Payouts wait a day after a change (DESTINATION_COOLDOWN_MS). The end of that wait, or null when it is over. */
  payoutsWaitUntil: string | null;
};

export async function getVendorPayoutAccount(ctx: VendorContext): Promise<VendorPayoutAccount> {
  assertOwnerOfPayableShop(ctx);
  const seller = await db().seller.findUnique({
    where: { id: ctx.sellerId },
    select: {
      type: true, version: true, status: true, payoutMethod: true, payoutDestinationMasked: true, payoutAccountHolderName: true,
      payoutDestinationVerifiedAt: true, payoutAccountUpdatedAt: true,
    },
  });
  if (seller?.type !== "THIRD_PARTY" || (seller.status !== "APPROVED" && seller.status !== "CLOSED")) throw notFound();
  const has = seller.payoutMethod !== null && seller.payoutDestinationMasked !== null && seller.payoutAccountHolderName !== null;
  const waitUntil = has && seller.payoutAccountUpdatedAt ? new Date(seller.payoutAccountUpdatedAt.getTime() + DESTINATION_COOLDOWN_MS) : null;
  return {
    version: seller.version,
    shopStatus: seller.status,
    account: has ? {
      method: seller.payoutMethod!, destinationMasked: seller.payoutDestinationMasked!, accountHolderName: seller.payoutAccountHolderName!,
      verifiedAt: seller.payoutDestinationVerifiedAt?.toISOString() ?? null, updatedAt: seller.payoutAccountUpdatedAt?.toISOString() ?? null,
    } : null,
    payoutsWaitUntil: waitUntil && waitUntil.getTime() > now().getTime() ? waitUntil.toISOString() : null,
  };
}
