import "server-only";
import { audit } from "@/modules/audit/audit";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { currentSettings } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { lockSellers, setCommandTimeouts } from "@/modules/shared/locks";
import { formatRwf, toRwf } from "@/modules/shared/money";
import { hasPendingIdentityDeletion, identityMatch, lockPersonaGrants, sameEmail } from "@/modules/shared/personas";
import { sha256Hex } from "@/server/crypto";
import { db, transaction, type Db, type Tx } from "@/server/db";
import { rateLimit } from "@/server/http/rate-limit";
import { CLOSED_BY_SHOP_REASON, needsBeautyboxAgreement, readCloseFacts } from "./close-shop";
import { mfaRevocationCutoff, VENDOR_MFA_REVOKED_ACTION, type VendorContext } from "./identity";

// A seller whose shop is closed applies for a new shop with the same sign-in (DR-223). Closing is final (Seller
// Agreement 11.3): the closed shop is never opened again. The new shop is a new application, with its own
// documents, payout account, pickup address and acceptance of the agreement, and BeautyBOX reviews it like any other.
//
// One sign-in belongs to one shop at a time. The owner's membership of the closed shop is kept and marked
// superseded, and a new membership is made for the new shop; from then on the sign-in opens the new shop, and the
// owner goes on reading the earlier shop's money and statements (earlier-shop reads below). The sign-in itself does
// not change: the same e-mail address, the same way of signing in, the same two-step verification.
//
// The closed shop must be settled first, because nothing of it can be changed afterwards, its payout account
// included: no money owed either way, nothing a shopper can still return, no payout on its way.
//
// The owner of a shop that closed it themselves applies without asking anyone. The owner of a shop BeautyBOX closed
// applies only when BeautyBOX has agreed to it (DR-224, Seller Agreement 11.4): an administrator records that on the
// closed shop (sellers.new_shop_allowed_at, src/modules/staff/close-shop.ts). Agreeing approves nothing. An owner who
// closed the shop while BeautyBOX's notice to close it was in force needs the agreement too: otherwise closing first
// would be the way around it.

const copy = {
  ownerOnly: "Only the owner of a closed shop can apply for a new shop here.",
  cannotRegister: "This account cannot be registered as a vendor.",
  blockedPrefix: "You cannot apply for a new shop yet. ",
} as const;

const kigaliDay = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Kigali", dateStyle: "long" });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type NewShopBlockerCode =
  | "NEEDS_BEAUTYBOX_AGREEMENT" | "APPLICATIONS_CLOSED" | "ACTIVE_ORDERS" | "BALANCE_OWED_TO_SHOP" | "BALANCE_BELOW_ZERO" | "RETURN_PERIOD_OPEN"
  | "OPEN_RETURN_REQUESTS" | "PAYOUT_IN_PROGRESS";
export type NewShopBlocker = { code: NewShopBlockerCode; message: string };
/** What the owner of a closed shop reads before applying again. An empty list means the application can start. */
export type VendorNewShop = { closedSellerId: string; blockers: NewShopBlocker[] };

const factsSelect = {
  id: true, type: true, status: true, payoutMethod: true, payoutDestinationMasked: true,
  payoutDestinationVerifiedAt: true, payoutAccountUpdatedAt: true, pauseReason: true, newShopAllowedAt: true,
  closeNoticeGivenAt: true,
} as const;
type ShopFacts = {
  id: string; status: string; payoutMethod: string | null; payoutDestinationMasked: string | null;
  payoutDestinationVerifiedAt: Date | null; payoutAccountUpdatedAt: Date | null;
  pauseReason: string | null; newShopAllowedAt: Date | null; closeNoticeGivenAt: Date | null;
};

/** Everything that stands between a closed shop's owner and a new application, in the order to deal with it. Read-only. */
export async function newShopBlockers(client: Tx | Db, seller: ShopFacts, at: Date): Promise<NewShopBlocker[]> {
  const [settings, facts, payouts] = await Promise.all([
    currentSettings(client as Tx),
    readCloseFacts(client, seller, at),
    client.vendorPayout.count({ where: { sellerId: seller.id, state: { in: ["DRAFT", "PROCESSING", "NEEDS_REVIEW"] } } }),
  ]);
  const blockers: NewShopBlocker[] = [];
  // Said first: nothing else on the list matters until BeautyBOX has agreed.
  if (needsBeautyboxAgreement(seller) && !seller.newShopAllowedAt) {
    const why = seller.pauseReason === CLOSED_BY_SHOP_REASON
      ? "BeautyBOX had given notice that it would close this shop when you closed it."
      : "BeautyBOX closed this shop.";
    blockers.push({
      code: "NEEDS_BEAUTYBOX_AGREEMENT",
      message: `${why} You can apply for a new shop only after BeautyBOX has agreed to it (Seller Agreement, section 11.4). Contact BeautyBOX support.`,
    });
  }
  if (!settings.vendorSignupEnabled) {
    blockers.push({ code: "APPLICATIONS_CLOSED", message: "Seller applications are closed for now." });
  }
  if (facts.activeOrders > 0) {
    blockers.push({ code: "ACTIVE_ORDERS", message: "Your closed shop still has orders to finish. You can apply once they are delivered or cancelled." });
  }
  if (payouts > 0) {
    blockers.push({ code: "PAYOUT_IN_PROGRESS", message: "A payout to your closed shop is still on its way. You can apply once it has arrived." });
  }
  if (facts.balance > 0n) {
    blockers.push({
      code: "BALANCE_OWED_TO_SHOP",
      message: `BeautyBOX still owes your closed shop ${formatRwf(toRwf(facts.balance))}. You can apply once it has been paid. Check that your payout account is right.`,
    });
  }
  if (facts.balance < 0n) {
    blockers.push({
      code: "BALANCE_BELOW_ZERO",
      message: `Your closed shop owes BeautyBOX ${formatRwf(toRwf(-facts.balance))}. Contact BeautyBOX support to settle it first.`,
    });
  }
  if (facts.returnPeriodEndsAt) {
    blockers.push({
      code: "RETURN_PERIOD_OPEN",
      message: `A shopper can still return your closed shop's last delivered order until ${kigaliDay.format(facts.returnPeriodEndsAt)}. You can apply after that.`,
    });
  }
  if (facts.openReturnRequests) {
    blockers.push({ code: "OPEN_RETURN_REQUESTS", message: "A shopper has asked to return an order of your closed shop. You can apply once BeautyBOX has dealt with the request." });
  }
  return blockers;
}

function assertOwnerOfClosedShop(ctx: VendorContext) {
  if (ctx.role !== "OWNER" || ctx.sellerStatus !== "CLOSED") throw new DomainError("FORBIDDEN", copy.ownerOnly);
}

/** Whether the owner of this closed shop can apply for a new shop now, and what stands in the way. */
export async function getVendorNewShop(ctx: VendorContext): Promise<VendorNewShop> {
  assertOwnerOfClosedShop(ctx);
  const seller = await db().seller.findFirst({ where: { id: ctx.sellerId, type: "THIRD_PARTY", status: "CLOSED" }, select: factsSelect });
  if (!seller) throw notFound();
  return { closedSellerId: seller.id, blockers: await newShopBlockers(db(), seller, now()) };
}

/**
 * Starts the new application: marks the owner's membership of the closed shop superseded and makes a DRAFT shop with
 * a new owner membership for the same sign-in. `closedSellerId` is the closed shop the owner was looking at; the
 * session must still be that shop's (409 ACCOUNT_CHANGED otherwise). Idempotent: after it went through, the session
 * belongs to the new shop, and repeating the request with the same key returns that shop again.
 *
 * Lock order: the persona lock, the owner's membership, then the shop (mfa.ts states the order for every vendor
 * transaction). The membership lock is what a two-step reset of the closed shop waits for.
 */
export async function startNewShop(
  ctx: VendorContext, input: { closedSellerId: string }, idempotencyKey: string, requestId: string | null,
): Promise<{ sellerId: string }> {
  const scope = `vendor-user:${ctx.authUserId}:new-shop`;
  const hash = requestHash("startNewShop", { closedSellerId: input.closedSellerId });
  const prior = await db().idempotencyRecord.findUnique({ where: { scope_keyHash: { scope, keyHash: sha256Hex(idempotencyKey) } } });
  if (prior) {
    if (prior.requestHash !== hash || !prior.resourceId) throw new DomainError("IDEMPOTENCY_CONFLICT", "The request key is already in use.");
    return { sellerId: prior.resourceId };
  }
  if (ctx.sellerId !== input.closedSellerId) {
    throw new DomainError("ACCOUNT_CHANGED", "You are signed in to a different account now. Reload the page to continue.");
  }
  assertOwnerOfClosedShop(ctx);
  // The same limit as a sign-up, counted for this sign-in.
  await rateLimit("vendorSignup", "user:" + ctx.authUserId);

  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, { scope, key: idempotencyKey, requestHash: hash });
    if (claim.kind === "REPLAY") return { sellerId: claim.resourceId };
    await lockPersonaGrants(tx);
    const [held] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM commerce.seller_memberships
       WHERE id = ${ctx.membershipId}::uuid AND auth_user_id = ${ctx.authUserId}::uuid FOR UPDATE`;
    const old = held ? await tx.sellerMembership.findUnique({ where: { id: held.id } }) : null;
    // The membership the session was resolved from, unchanged since: still the current one, still the owner's,
    // the same credential epoch, and not in recovery.
    if (!old || old.sellerId !== ctx.sellerId || old.supersededAt !== null || !old.isActive || old.role !== "OWNER"
        || old.credentialEpoch !== ctx.credentialEpoch || old.mfaState === "RECOVERY_PENDING") {
      throw new DomainError("FORBIDDEN", copy.ownerOnly);
    }
    const [seller] = await lockSellers(tx, [ctx.sellerId]);
    if (seller?.type !== "THIRD_PARTY") throw notFound();
    if (seller.status !== "CLOSED") throw new DomainError("FORBIDDEN", copy.ownerOnly);
    const at = now();
    // Read under the shop's lock: a payout or a ledger entry may have been written since the page was read.
    const [blocker] = await newShopBlockers(tx, seller, at);
    if (blocker) {
      // Not allowed to apply at all (403), or not yet (409).
      const notAllowed = blocker.code === "APPLICATIONS_CLOSED" || blocker.code === "NEEDS_BEAUTYBOX_AGREEMENT";
      throw new DomainError(notAllowed ? "FORBIDDEN" : "ACTION_NOT_ALLOWED", copy.blockedPrefix + blocker.message);
    }

    // The sign-in must still be free to hold a shop: no staff member has the account or the address, no other
    // sign-in has a shop under the same address, and the account is not about to be deleted. The owner's own
    // memberships are the one match that is expected.
    const identity = { authUserId: old.authUserId, email: old.email };
    if (await tx.staffMember.findFirst({ where: identityMatch(identity), select: { id: true } })
        || await tx.sellerMembership.findFirst({ where: { email: sameEmail(old.email), authUserId: { not: old.authUserId } }, select: { id: true } })
        || await hasPendingIdentityDeletion(tx, identity)) {
      throw new DomainError("ACTION_NOT_ALLOWED", copy.cannotRegister);
    }

    // Superseded before the new membership is written: one sign-in has one current membership (a partial unique index).
    await tx.sellerMembership.update({ where: { id: old.id }, data: { supersededAt: at, version: { increment: 1 } } });
    // A code asked for through the closed shop is spent (its payout account was the one thing it could change): from
    // here nothing of that shop can be changed, also not by a request that was already on its way.
    await tx.stepUpChallenge.updateMany({ where: { sellerId: seller.id, actorAuthUserId: old.authUserId, consumedAt: null }, data: { consumedAt: at } });
    // The closed shop sends no alerts, and the browser now belongs to the new shop's membership.
    await tx.vendorPushEnrollment.updateMany({ where: { membershipId: old.id, revokedAt: null }, data: { revokedAt: at, subscription: null } });

    const created = await tx.seller.create({
      data: {
        name: old.displayName, type: "THIRD_PARTY", status: "DRAFT", isActive: true, contactEmail: old.email,
        createdAt: at, updatedAt: at,
        memberships: {
          create: {
            authUserId: old.authUserId, email: old.email, displayName: old.displayName, role: "OWNER",
            // The sign-in does not change with the shop: the same method, two-step state and credential epoch.
            signupMethod: old.signupMethod, mfaState: old.mfaState, credentialEpoch: old.credentialEpoch,
          },
        },
      },
      select: { id: true, memberships: { select: { id: true } } },
    });
    const membershipId = created.memberships[0]!.id;

    // After a two-step reset, proof of both factors counts only when it is newer than the provider's revocation,
    // and that record is kept per membership. It is carried to the new membership with its original time, so a
    // session from before the reset is as worthless for the new shop as it was for the closed one.
    if (old.credentialEpoch > 1) {
      const cutoff = await mfaRevocationCutoff(tx, old.id, old.credentialEpoch);
      if (cutoff) {
        await audit(tx, {
          actor: { type: "VENDOR", id: membershipId }, entityType: "SellerMembership", entityId: membershipId,
          action: VENDOR_MFA_REVOKED_ACTION,
          after: { credentialEpoch: old.credentialEpoch, revokedAt: cutoff.toISOString(), carriedFromMembershipId: old.id },
          requestId,
        });
      }
    }
    await audit(tx, {
      actor: { type: "VENDOR", id: membershipId }, entityType: "seller", entityId: created.id, action: "VENDOR_SIGNUP",
      after: { status: "DRAFT", type: "THIRD_PARTY", earlierSellerId: seller.id, ...(old.signupMethod === "GOOGLE" ? { signupMethod: "GOOGLE" } : {}) },
      requestId,
    });
    await audit(tx, {
      actor: { type: "VENDOR", id: old.id }, entityType: "seller", entityId: seller.id, action: "VENDOR_OWNER_STARTED_NEW_SHOP",
      after: { newSellerId: created.id, membershipSupersededAt: at.toISOString() }, requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "seller", resourceId: created.id, responseStatus: 201 });
    return { sellerId: created.id };
  });
}

// ---- The earlier shops of a sign-in ------------------------------------------------------------------------

/** A closed shop the signed-in owner had before the current one. */
export type EarlierShop = { sellerId: string; name: string; until: string };

/** The closed shops this sign-in owned before its current shop, the latest first. */
export async function listEarlierShops(ctx: Pick<VendorContext, "authUserId">): Promise<EarlierShop[]> {
  const rows = await db().sellerMembership.findMany({
    where: { authUserId: ctx.authUserId, supersededAt: { not: null }, role: "OWNER", seller: { type: "THIRD_PARTY", status: "CLOSED" } },
    orderBy: { supersededAt: "desc" },
    select: { supersededAt: true, seller: { select: { id: true, name: true } } },
  });
  return rows.map((row) => ({ sellerId: row.seller.id, name: row.seller.name, until: row.supersededAt!.toISOString() }));
}

/**
 * The earlier shop whose money and statements the signed-in owner may read (Seller Agreement 11.3: the statements
 * stay available). Only a shop this same sign-in owned and that is closed; anything else is "not found", so the
 * answer never says whether another shop exists, and so is an id that is not a UUID (the pages pass the address as
 * it was typed). Read access only: nothing of an earlier shop can be changed.
 */
export async function earlierShopOf(ctx: Pick<VendorContext, "authUserId">, sellerId: string): Promise<{ sellerId: string; name: string }> {
  const row = UUID.test(sellerId)
    ? await db().sellerMembership.findFirst({
        where: { authUserId: ctx.authUserId, sellerId, supersededAt: { not: null }, role: "OWNER", seller: { type: "THIRD_PARTY", status: "CLOSED" } },
        select: { seller: { select: { id: true, name: true } } },
      })
    : null;
  if (!row) throw notFound();
  return { sellerId: row.seller.id, name: row.seller.name };
}

// ---- What staff read ---------------------------------------------------------------------------------------

/** For the reviewer of an application: the shops the same sign-in owned before, and how each was closed. */
export type StaffEarlierShop = { sellerId: string; name: string; closedByShop: boolean; closeReason: string | null; until: string };

export async function staffEarlierShops(client: Tx | Db, sellerId: string): Promise<StaffEarlierShop[]> {
  const owners = await client.sellerMembership.findMany({ where: { sellerId, role: "OWNER" }, select: { authUserId: true, supersededAt: true } });
  if (owners.length === 0) return [];
  const rows = await client.sellerMembership.findMany({
    where: {
      role: "OWNER", sellerId: { not: sellerId },
      // For the shop the owner has now, every shop left behind; for a shop that was itself left behind, only those before it.
      OR: owners.map((owner) => ({ authUserId: owner.authUserId, supersededAt: owner.supersededAt ? { lt: owner.supersededAt } : { not: null } })),
    },
    orderBy: { supersededAt: "desc" },
    select: { supersededAt: true, seller: { select: { id: true, name: true, pauseReason: true, closeNoticeGivenAt: true } } },
  });
  return rows.map((row) => {
    const closedByShop = row.seller.pauseReason === CLOSED_BY_SHOP_REASON;
    return {
      sellerId: row.seller.id, name: row.seller.name, until: row.supersededAt!.toISOString(), closedByShop,
      // The reviewer of the new application reads that BeautyBOX was about to close the shop its owner closed.
      closeReason: !closedByShop ? row.seller.pauseReason
        : row.seller.closeNoticeGivenAt ? `Closed by the owner after BeautyBOX gave notice on ${kigaliDay.format(row.seller.closeNoticeGivenAt)} that it would close the shop`
        : null,
    };
  });
}

/** For a closed shop's staff page: the shop its owner signs in for now, after applying again, if any. */
export async function staffLaterShop(client: Tx | Db, sellerId: string): Promise<{ sellerId: string; name: string; status: string } | null> {
  const former = await client.sellerMembership.findFirst({
    where: { sellerId, role: "OWNER", supersededAt: { not: null } }, orderBy: { supersededAt: "desc" }, select: { authUserId: true },
  });
  if (!former) return null;
  const current = await client.sellerMembership.findFirst({
    where: { authUserId: former.authUserId, supersededAt: null }, select: { seller: { select: { id: true, name: true, status: true } } },
  });
  return current ? { sellerId: current.seller.id, name: current.seller.name, status: current.seller.status } : null;
}
