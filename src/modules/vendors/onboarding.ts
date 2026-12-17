import "server-only";
import { randomUUID } from "node:crypto";
import { authAdminAdapter, turnstileAdapter } from "@/adapters/registry";
import { Prisma, type Seller, type SellerKycDocument } from "@/generated/prisma/client";
import { audit } from "@/modules/audit/audit";
import { isInsideCoverage, parseCoverage } from "@/modules/delivery/coverage";
import { claimIdempotencyKey, completeIdempotencyKey } from "@/modules/idempotency/idempotency";
import { currentSettings } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { DomainError, type FieldError } from "@/modules/shared/errors";
import { maskPhone } from "@/modules/shared/phone";
import { canonicalJson, decryptField, encryptField, hashToken, sha256Hex } from "@/server/crypto";
import { db, transaction, type Db } from "@/server/db";
import { serverEnv } from "@/server/env";
import { rateLimit } from "@/server/http/rate-limit";
import type { VendorOnboardingDraftInput, VendorSubmitInput } from "@/server/http/vendor-schemas";
import { logEvent } from "@/server/log";
import { dispatchCoordinate } from "@/lib/dispatch-coordinate";
import { AGREEMENT_NOT_PUBLISHED } from "@/lib/seller-agreement";
import { parseHours, type WeeklyHours } from "@/lib/weekly-hours";
import { publishedAgreement } from "./agreement";
import { assertVendorIdentityAvailable, type VendorContext } from "./identity";
import { enqueueKycPurge } from "./kyc-purge";
import { enqueueVendorNotification } from "./notifications";
import { getActiveStepUpChallenge, issueStepUpChallenge, verifyAndConsumeStepUpChallenge, verifyStepUpChallenge } from "./step-up";

// Vendor sign-up and shop application (Phase 2 M1). The shop is always the one in the signed-in
// membership (VendorContext): nothing in a request names or selects a seller. Phone, TIN and
// payout numbers are sealed with the field key, read back only masked, and never written to
// audit records, idempotency records or logs.

export const SUBMIT_ACTION = "VENDOR_ONBOARDING_SUBMIT";
const EDITABLE = ["DRAFT", "REJECTED"] as const;
const CANNOT_REGISTER = "This account cannot be registered as a vendor.";

type SignupInput = { email: string; password: string; displayName: string; turnstileToken: string };
type PayoutMethod = "MTN_MOMO_RWA" | "AIRTEL_RWA" | "BANK_TRANSFER";
// A place saved before hours were collected has none; the seller is asked for them before sending.
type Dispatch = { label: string; addressText: string; lat: number; lng: number; hours: WeeklyHours | null };

// ---- Sign-up ---------------------------------------------------------------------------------

export async function registerVendorAccount(
  input: SignupInput,
  meta: { remoteIp: string; requestId: string | null },
): Promise<{ authUserId: string; sellerId: string; emailConfirmationRequired: boolean }> {
  // Limited before anything is read, so the closed endpoint cannot be called without end.
  await rateLimit("vendorSignup", "ip:" + meta.remoteIp);
  // Closed until staff switch it on. Nothing below runs (no provider call, no Turnstile call) before this.
  if (!(await currentSettings()).vendorSignupEnabled) {
    throw new DomainError("FORBIDDEN", "Vendor sign-up is not open yet.");
  }
  await rateLimit("vendorSignup", "email:" + input.email);
  const human = await turnstileAdapter().verify({ token: input.turnstileToken, expectedAction: "vendor_signup", remoteIp: meta.remoteIp });
  if (!human) throw new DomainError("FORBIDDEN", "We could not verify that you are not a robot. Please try again.");

  // Cheap refusal before a provider account exists. The authoritative check runs in the transaction.
  const sameEmail = { email: { equals: input.email, mode: "insensitive" as const } };
  if ((await db().staffMember.findFirst({ where: sameEmail, select: { id: true } })) ||
      (await db().sellerMembership.findFirst({ where: sameEmail, select: { id: true } }))) {
    throw new DomainError("ACTION_NOT_ALLOWED", CANNOT_REGISTER);
  }

  const admin = authAdminAdapter();
  const { authUserId } = await admin.createVendorUser({ email: input.email, password: input.password });
  let sellerId: string;
  try {
    sellerId = await createDraftShop({ authUserId, email: input.email, displayName: input.displayName, signupMethod: "PASSWORD" }, meta);
  } catch (error) {
    // The shop was not saved: remove the provider user only when BOTH membership tables
    // cleanly confirm no account owns authUserId. Fail closed on lookup error.
    let owned = true;
    try {
      const vendorOwner = await db().sellerMembership.findUnique({ where: { authUserId }, select: { id: true } });
      if (!vendorOwner) {
        const staffOwner = await db().staffMember.findUnique({ where: { authUserId }, select: { id: true } });
        owned = Boolean(staffOwner);
      }
    } catch {
      logEvent("error", "vendor_signup_compensation_lookup_failed", {});
      owned = true;
    }
    if (!owned) {
      await admin.deleteUnregisteredUser(authUserId).catch(() => logEvent("error", "vendor_signup_compensation_failed", {}));
    }
    throw error;
  }

  const emailConfirmationRequired = serverEnv().STAFF_AUTH_PROVIDER === "supabase";
  if (emailConfirmationRequired) {
    // Best effort: the vendor can ask for another link at sign-in.
    await admin.sendSignupConfirmation(input.email).catch(() => logEvent("warn", "vendor_signup_confirmation_failed", {}));
  }
  return { authUserId, sellerId, emailConfirmationRequired };
}

/**
 * The DRAFT shop and its owner membership, in one transaction after the authoritative staff and seller
 * overlap check. `signupMethod` records how the owner signs in from now on (DR-162: never linked).
 */
async function createDraftShop(
  owner: { authUserId: string; email: string; displayName: string; signupMethod: "PASSWORD" | "GOOGLE" },
  meta: { requestId: string | null },
): Promise<string> {
  return transaction(async (tx) => {
    await assertVendorIdentityAvailable(tx, { authUserId: owner.authUserId, email: owner.email });
    const seller = await tx.seller.create({
      data: {
        name: owner.displayName, type: "THIRD_PARTY", status: "DRAFT", isActive: true, contactEmail: owner.email,
        createdAt: now(), updatedAt: now(),
        memberships: {
          create: {
            authUserId: owner.authUserId, email: owner.email, displayName: owner.displayName, role: "OWNER", mfaState: "OPTIONAL",
            signupMethod: owner.signupMethod,
          },
        },
      },
      select: { id: true, memberships: { select: { id: true } } },
    });
    await audit(tx, {
      actor: { type: "VENDOR", id: seller.memberships[0]!.id }, entityType: "seller", entityId: seller.id,
      action: "VENDOR_SIGNUP",
      after: { status: "DRAFT", type: "THIRD_PARTY", ...(owner.signupMethod === "GOOGLE" ? { signupMethod: "GOOGLE" } : {}) },
      requestId: meta.requestId,
    });
    return seller.id;
  });
}

/**
 * Sign-up through Google (DR-162), called by the Google callback once the provider account exists and
 * its Google e-mail is verified. Same rules as registerVendorAccount: applications must be open (checked
 * again here, as they may have closed since the intent), no staff member or seller may hold the account
 * or the e-mail, and the shop starts as a DRAFT. The security check ran when the intent was issued.
 * Returns null when applications are closed. Never moves or reuses an existing membership.
 */
export async function registerGoogleVendorAccount(
  owner: { authUserId: string; email: string; displayName: string },
  meta: { requestId: string | null },
): Promise<{ sellerId: string } | null> {
  if (!(await currentSettings()).vendorSignupEnabled) return null;
  await rateLimit("vendorSignup", "email:" + owner.email.toLowerCase());
  const sellerId = await createDraftShop({ ...owner, signupMethod: "GOOGLE" }, meta);
  return { sellerId };
}

// ---- Reading the application ------------------------------------------------------------------

type OnboardingDocument = {
  docId: string; docType: SellerKycDocument["docType"]; status: SellerKycDocument["status"];
  artifactPages: number | null; rejectionReason: string | null;
};

const brandingId = (key: string | null) => /^branding\/([0-9a-f-]{36})\.webp$/.exec(key ?? "")?.[1] ?? null;
const last4 = (digits: string) => "•••••" + digits.slice(-4);

function asDispatch(value: Prisma.JsonValue | null): Dispatch | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { label, addressText, lat, lng, hours } = value as Record<string, unknown>;
  if (typeof label !== "string" || typeof addressText !== "string" || typeof lat !== "number" || typeof lng !== "number") return null;
  return { label, addressText, lat, lng, hours: parseHours(hours) };
}

const rank = (status: string) => (status === "APPROVED" ? 0 : status === "REVIEW_READY" ? 1 : 2);

async function currentDocuments(sellerId: string, client: Pick<Db, "sellerKycDocument"> = db()): Promise<SellerKycDocument[]> {
  const rows = await client.sellerKycDocument.findMany({
    where: { sellerId, status: { notIn: ["PURGED", "SUPERSEDED"] } }, orderBy: { createdAt: "desc" },
  });
  // One entry per document type: a usable file beats a newer pending or rejected one.
  const best = new Map<string, SellerKycDocument>();
  for (const row of rows) {
    const held = best.get(row.docType);
    if (!held || rank(row.status) < rank(held.status)) best.set(row.docType, row);
  }
  return [...best.values()].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

function readiness(seller: Seller, documents: SellerKycDocument[]) {
  const missing: string[] = [];
  if (!seller.slug) missing.push("slug");
  if (!seller.neighborhood) missing.push("neighborhood");
  if (!seller.entityType) missing.push("entityType");
  if (!seller.contactPhoneEncrypted) missing.push("contactPhone");
  if (!seller.kycHolderName) missing.push("kycHolderName");
  const place = asDispatch(seller.draftDispatch);
  if (!place) missing.push("dispatch");
  else if (!place.hours) missing.push("dispatchHours");
  if (!seller.payoutMethod || !seller.payoutDestinationEncrypted || !seller.payoutAccountHolderName) missing.push("payout");
  const usable = new Set(documents.filter((d) => d.status === "REVIEW_READY" || d.status === "APPROVED").map((d) => d.docType));
  if (seller.entityType === "REGISTERED_BUSINESS") {
    if (!seller.businessTinEncrypted) missing.push("businessTin");
    for (const docType of ["RDB_CERTIFICATE", "TIN_CERTIFICATE"] as const) if (!usable.has(docType)) missing.push("documents." + docType);
  } else if (seller.entityType === "INDIVIDUAL") {
    if (!usable.has("NATIONAL_ID") && !usable.has("PASSPORT")) missing.push("documents.IDENTITY");
  }
  return { complete: missing.length === 0, missing };
}

function view(seller: Seller, documents: SellerKycDocument[], withRevisions: boolean) {
  const tin = seller.businessTinEncrypted ? decryptField(seller.businessTinEncrypted) : null;
  const payoutReady = seller.payoutMethod && seller.payoutDestinationMasked && seller.payoutAccountHolderName;
  return {
    status: seller.status,
    onboardingStep: seller.onboardingStep,
    resubmitCount: seller.resubmitCount,
    version: seller.version,
    lastSubmittedAt: seller.lastSubmittedAt?.toISOString() ?? null,
    // Staff feedback is shown only while the application is waiting for the vendor's changes.
    reviewNote: seller.status === "REJECTED" ? seller.reviewNote : null,
    shopName: seller.name,
    slug: seller.slug,
    bio: seller.bio,
    neighborhood: seller.neighborhood,
    entityType: seller.entityType,
    contactEmail: seller.contactEmail,
    contactPhoneMasked: seller.contactPhoneMasked,
    // Opaque, seller-specific equality checks. The same masked suffix can hide a different value.
    ...(withRevisions ? {
      phoneRevision: seller.contactPhoneEncrypted ? hashToken("phone:" + seller.id + ":" + decryptField(seller.contactPhoneEncrypted)) : null,
      tinRevision: tin ? hashToken("tin:" + seller.id + ":" + tin) : null,
    } : {}),
    kycHolderName: seller.kycHolderName,
    businessTinMasked: tin ? last4(tin) : null,
    payout: payoutReady
      ? {
          ...(withRevisions ? { version: seller.payoutDestinationVersion } : {}),
          method: seller.payoutMethod as PayoutMethod,
          destinationMasked: seller.payoutDestinationMasked!,
          accountHolderName: seller.payoutAccountHolderName!,
        }
      : null,
    dispatch: asDispatch(seller.draftDispatch),
    logoUploadId: brandingId(seller.logoStorageKey),
    bannerUploadId: brandingId(seller.bannerStorageKey),
    agreement: seller.agreementVersion && seller.agreementAcceptedAt
      ? { version: seller.agreementVersion, acceptedAt: seller.agreementAcceptedAt.toISOString() }
      : null,
    documents: documents.map((doc): OnboardingDocument => ({
      docId: doc.id, docType: doc.docType, status: doc.status, artifactPages: doc.artifactPages,
      rejectionReason: doc.status === "REJECTED" ? doc.rejectionReason : null,
    })),
    readiness: readiness(seller, documents),
  };
}

export type VendorOnboardingState = ReturnType<typeof view>;

/**
 * A screen opened for one seller account, still open after another account signed in here, must never
 * read or write the new account's application (CC-51). The shop is always the session's; this only
 * refuses, with 409 ACCOUNT_CHANGED, before anything is counted or written.
 */
export function assertExpectedSeller(ctx: VendorContext, expectedSellerId: string | null | undefined): void {
  if (expectedSellerId !== undefined && expectedSellerId !== null && expectedSellerId !== ctx.sellerId) {
    throw new DomainError("ACCOUNT_CHANGED", "You are signed in to a different account now. Reload the page to continue.");
  }
}

export async function getVendorOnboarding(ctx: VendorContext, withRevisions = false): Promise<VendorOnboardingState> {
  const seller = await db().seller.findUniqueOrThrow({ where: { id: ctx.sellerId } });
  return view(seller, await currentDocuments(seller.id), withRevisions);
}

// ---- Saving the draft -------------------------------------------------------------------------

async function brandingKey(tx: Prisma.TransactionClient, ctx: VendorContext, uploadId: string, field: string) {
  const upload = await tx.mediaUpload.findUnique({ where: { id: uploadId } });
  if (!upload || upload.sellerId !== ctx.sellerId || upload.purpose !== "SHOP_BRANDING" || upload.state !== "FINALIZED" ||
      !upload.storageKey || !brandingId(upload.storageKey)) {
    throw new DomainError("VALIDATION_ERROR", "Check the highlighted details.", {
      fieldErrors: [{ field, message: "Upload and finish this image first." }],
    });
  }
  return upload.storageKey;
}

export async function saveVendorOnboardingDraft(
  ctx: VendorContext,
  input: VendorOnboardingDraftInput,
  idempotencyKey: string,
  requestId: string | null,
): Promise<VendorOnboardingState> {
  assertExpectedSeller(ctx, input.expectedSellerId);
  await rateLimit(input.autosave ? "vendorOnboardingAutosave" : "vendorOnboarding", ctx.sellerId);
  // The sealed values are never hashed with a plain digest: a keyed hash cannot be brute-forced
  // from the idempotency table.
  const hash = hashToken("vendor-onboarding-draft\n" + canonicalJson(input));
  const acknowledged = await transaction(async (tx) => {
    const scope = `vendor:${ctx.sellerId}:onboarding-draft`;
    const claim = await claimIdempotencyKey(tx, { scope, key: idempotencyKey, requestHash: hash });
    if (claim.kind === "REPLAY") return;
    // Serialize the final save with the earlier PUT. If the earlier PUT won, its
    // completion record must be visible when we check which request made this version.
    if (input.autosave && input.supersedes) {
      await tx.$executeRaw`SELECT id FROM commerce.sellers WHERE id = ${ctx.sellerId}::uuid FOR UPDATE`;
    }
    const seller = await tx.seller.findUnique({ where: { id: ctx.sellerId } });
    if (!seller || seller.type !== "THIRD_PARTY") throw new DomainError("FORBIDDEN", "This shop cannot be edited.");
    if (!EDITABLE.includes(seller.status as (typeof EDITABLE)[number])) {
      throw new DomainError("ACTION_NOT_ALLOWED", "Your application can only be changed before it is submitted, or after changes were requested.");
    }
    if (seller.version !== input.expectedVersion) {
      const prior = input.autosave && input.supersedes && seller.version === input.expectedVersion + 1
        ? await tx.idempotencyRecord.findUnique({ where: { scope_keyHash: { scope, keyHash: sha256Hex(input.supersedes) } } })
        : null;
      if (prior?.resourceType !== "seller-autosave" || prior.resourceId !== seller.id + ":" + seller.version) {
        throw new DomainError("VERSION_CONFLICT", "Your application changed. Reload and try again.");
      }
    }

    const data: Prisma.SellerUpdateManyMutationInput = {};
    const changed: string[] = [];
    const touch = (name: string) => changed.push(name);
    if (input.shopName !== undefined) { data.name = input.shopName; touch("shopName"); }
    if (input.slug !== undefined) {
      const taken = await tx.seller.findFirst({ where: { slug: input.slug, id: { not: seller.id } }, select: { id: true } });
      if (taken) throw slugTaken();
      data.slug = input.slug; touch("slug");
    }
    if (input.bio !== undefined) { data.bio = input.bio === "" ? null : input.bio; touch("bio"); }
    if (input.neighborhood !== undefined) { data.neighborhood = input.neighborhood; touch("neighborhood"); }
    if (input.entityType !== undefined) { data.entityType = input.entityType; touch("entityType"); }
    if (input.kycHolderName !== undefined) { data.kycHolderName = input.kycHolderName; touch("kycHolderName"); }
    if (input.contactPhone !== undefined) {
      data.contactPhoneEncrypted = encryptField(input.contactPhone);
      data.contactPhoneMasked = maskPhone(input.contactPhone);
      touch("contactPhone");
    }
    if (input.businessTin !== undefined) {
      data.businessTinEncrypted = input.businessTin === null ? null : encryptField(input.businessTin);
      touch("businessTin");
    }
    if (input.dispatch !== undefined) {
      data.draftDispatch = {
        label: input.dispatch.label, addressText: input.dispatch.addressText,
        lat: dispatchCoordinate(input.dispatch.lat), lng: dispatchCoordinate(input.dispatch.lng), hours: input.dispatch.hours,
      };
      touch("dispatch");
    }
    if (input.payout !== undefined) {
      const same = seller.payoutMethod === input.payout.method &&
        seller.payoutAccountHolderName === input.payout.accountHolderName &&
        seller.payoutDestinationEncrypted != null &&
        decryptField(seller.payoutDestinationEncrypted) === input.payout.destination;
      if (!same) {
        data.payoutMethod = input.payout.method;
        data.payoutDestinationEncrypted = encryptField(input.payout.destination);
        data.payoutDestinationMasked = input.payout.method === "BANK_TRANSFER"
          ? "••••" + input.payout.destination.slice(-4)
          : maskPhone(input.payout.destination);
        data.payoutAccountHolderName = input.payout.accountHolderName;
        data.payoutDestinationVersion = { increment: 1 };
        data.payoutAccountUpdatedAt = now();
        data.payoutDestinationVerifiedAt = null;
        touch("payout");
      }
    }
    if (input.logoUploadId !== undefined) {
      data.logoStorageKey = input.logoUploadId === null ? null : await brandingKey(tx, ctx, input.logoUploadId, "logoUploadId");
      touch("logoUploadId");
    }
    if (input.bannerUploadId !== undefined) {
      data.bannerStorageKey = input.bannerUploadId === null ? null : await brandingKey(tx, ctx, input.bannerUploadId, "bannerUploadId");
      touch("bannerUploadId");
    }
    const step = Math.max(seller.onboardingStep, input.onboardingStep);
    try {
      const updated = await tx.seller.updateMany({
        where: { id: seller.id, version: seller.version, status: seller.status, type: "THIRD_PARTY" },
        data: { ...data, onboardingStep: step, version: { increment: 1 }, updatedAt: now() },
      });
      if (updated.count !== 1) throw new DomainError("VERSION_CONFLICT", "Your application changed. Reload and try again.");
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw slugTaken();
      throw error;
    }
    // Field names only: never the values.
    await audit(tx, {
      actor: { type: "VENDOR", id: ctx.membershipId }, entityType: "seller", entityId: seller.id, action: "VENDOR_ONBOARDING_DRAFT_SAVED",
      before: { version: seller.version }, after: { version: seller.version + 1, onboardingStep: step, fields: changed }, requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, {
      resourceType: input.autosave ? "seller-autosave" : "seller",
      resourceId: input.autosave ? seller.id + ":" + (seller.version + 1) : seller.id,
      responseStatus: 200,
    });
    // A following save can commit as soon as we release the row. Acknowledge
    // exactly this version, so a later edit cannot become this tab's baseline.
    return tx.seller.findUniqueOrThrow({ where: { id: seller.id } });
  });
  if (!acknowledged) return getVendorOnboarding(ctx, Boolean(input.expectedSellerId));
  return view(acknowledged, await currentDocuments(ctx.sellerId), Boolean(input.expectedSellerId));
}

function slugTaken(): DomainError {
  const fieldErrors: FieldError[] = [{ field: "slug", message: "This shop address is already taken." }];
  return new DomainError("VALIDATION_ERROR", "Check the highlighted details.", { fieldErrors });
}

// ---- Submitting for review --------------------------------------------------------------------

const bindingFor = (sellerId: string) => ({ action: SUBMIT_ACTION, resourceId: sellerId, payload: { action: SUBMIT_ACTION, sellerId } });

export async function issueVendorOnboardingStepUp(ctx: VendorContext, input: { action: typeof SUBMIT_ACTION; expectedSellerId?: string }) {
  assertExpectedSeller(ctx, input.expectedSellerId);
  const seller = await db().seller.findUniqueOrThrow({ where: { id: ctx.sellerId } });
  if (!EDITABLE.includes(seller.status as (typeof EDITABLE)[number])) {
    throw new DomainError("ACTION_NOT_ALLOWED", "Your application is not waiting for you to submit it.");
  }
  // Bound to this shop and its current version: any later edit invalidates the code.
  const { challengeId, expiresAt, sendJobId } = await issueStepUpChallenge(ctx, {
    ...bindingFor(seller.id), action: input.action, expectedVersion: seller.version,
  });
  return { challengeId, expiresAt: expiresAt.toISOString(), sendJobId };
}

function fieldErrorsFor(missing: string[]): FieldError[] {
  const text = (field: string) =>
    field.startsWith("documents.") ? "Upload and finish this document." : "This is required before you can submit.";
  return missing.map((field) => ({ field, message: text(field) }));
}

/**
 * The code that is already open for this draft, so a reloaded screen can use it instead of saying
 * there is none. It says which challenge and until when; the code itself is never returned.
 */
export async function findVendorOnboardingStepUp(ctx: VendorContext, action: typeof SUBMIT_ACTION, expectedSellerId?: string) {
  assertExpectedSeller(ctx, expectedSellerId);
  await rateLimit("vendorStepUpStatus", ctx.authUserId);
  const seller = await db().seller.findUniqueOrThrow({ where: { id: ctx.sellerId }, select: { version: true, status: true } });
  if (!EDITABLE.includes(seller.status as (typeof EDITABLE)[number])) return { challenge: null };
  const latest = await db().stepUpChallenge.findFirst({
    where: { sellerId: ctx.sellerId, actorAuthUserId: ctx.authUserId, action, expectedVersion: seller.version, consumedAt: null },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  // The shared check: same session and credentials, not expired, not locked by wrong guesses.
  const open = latest ? await getActiveStepUpChallenge(ctx, latest.id) : null;
  return { challenge: open ? { challengeId: open.challengeId, expiresAt: open.expiresAt, version: seller.version } : null };
}

export async function submitVendorOnboarding(
  ctx: VendorContext,
  input: VendorSubmitInput,
  idempotencyKey: string,
  meta: { remoteIp: string; requestId: string | null },
): Promise<VendorOnboardingState> {
  const scope = `vendor:${ctx.sellerId}:onboarding-submit`;
  const hash = hashToken(
    "vendor-onboarding-submit\n" +
      canonicalJson({
        expectedVersion: input.expectedVersion,
        challengeId: input.challengeId,
        agreementVersion: input.agreementVersion,
        agreementAccepted: input.agreementAccepted,
      }),
  );
  const prior = await db().idempotencyRecord.findUnique({
    where: { scope_keyHash: { scope, keyHash: sha256Hex(idempotencyKey) } },
  });
  if (prior) {
    if (prior.requestHash !== hash) {
      throw new DomainError("IDEMPOTENCY_CONFLICT", "This request key was already used for a different request.");
    }
    if (!prior.resourceType || !prior.resourceId || prior.responseStatus == null) {
      throw new DomainError("IDEMPOTENCY_CONFLICT", "This request is already being processed. Please retry.");
    }
    return getVendorOnboarding(ctx);
  }

  // Nobody can accept a text that does not exist: refused before anything is counted or spent.
  if (!publishedAgreement()) {
    throw new DomainError("PUBLICATION_BLOCKED", AGREEMENT_NOT_PUBLISHED, {
      fieldErrors: [{ field: "agreement", message: AGREEMENT_NOT_PUBLISHED }],
    });
  }

  await rateLimit("vendorSubmit", ctx.sellerId);
  const seller = await db().seller.findUniqueOrThrow({ where: { id: ctx.sellerId } });
  if (seller.type !== "THIRD_PARTY") throw new DomainError("FORBIDDEN", "This shop cannot be submitted.");
  if (!EDITABLE.includes(seller.status as (typeof EDITABLE)[number])) {
    throw new DomainError("ACTION_NOT_ALLOWED", "This application has already been submitted.");
  }
  if (seller.version !== input.expectedVersion) throw new DomainError("VERSION_CONFLICT", "Your application changed. Reload and try again.");

  // Everything that can be checked without spending the code is checked first.
  const ready = readiness(seller, await currentDocuments(seller.id));
  if (!ready.complete) {
    throw new DomainError("VALIDATION_ERROR", "Complete the missing parts of your application.", { fieldErrors: fieldErrorsFor(ready.missing) });
  }
  const dispatch = asDispatch(seller.draftDispatch)!;
  const settings = await currentSettings();
  const tariff = await db().tariff.findUniqueOrThrow({ where: { id: settings.activeTariffId } });
  if (!isInsideCoverage({ lat: dispatch.lat, lng: dispatch.lng }, parseCoverage(tariff.coverageRules))) {
    throw new DomainError("OUTSIDE_COVERAGE", "Your dispatch address is outside our delivery area.", {
      fieldErrors: [{ field: "dispatch", message: "Choose a pin inside the delivery area." }],
    });
  }
  const human = await turnstileAdapter().verify({ token: input.turnstileToken, expectedAction: "vendor_onboarding", remoteIp: meta.remoteIp });
  if (!human) throw new DomainError("FORBIDDEN", "We could not verify that you are not a robot. Please try again.");

  const binding = { ...bindingFor(seller.id), expectedVersion: seller.version, challengeId: input.challengeId };
  // Outside the transaction on purpose: a wrong guess is counted even though the submission rolls back.
  const proof = await verifyStepUpChallenge(ctx, { ...binding, otp: input.otp });

  await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, { scope, key: idempotencyKey, requestHash: hash });
    if (claim.kind === "REPLAY") return;
    // Lock order: the owner membership (taken by consuming the proof, as an MFA reset takes it), then
    // the seller row, then documents. The seller lock keeps a late document promotion out between the
    // readiness check above and this submission.
    await verifyAndConsumeStepUpChallenge(tx, ctx, { ...binding, proof });
    await tx.$executeRaw`SELECT id FROM commerce.sellers WHERE id = ${seller.id}::uuid FOR UPDATE`;
    const lockedSeller = await tx.seller.findUniqueOrThrow({ where: { id: seller.id } });
    if (lockedSeller.version !== seller.version || !EDITABLE.includes(lockedSeller.status as (typeof EDITABLE)[number])) {
      throw new DomainError("VERSION_CONFLICT", "Your application changed. Reload and try again.");
    }
    const freshReady = readiness(lockedSeller, await currentDocuments(seller.id, tx));
    if (!freshReady.complete) {
      throw new DomainError("VALIDATION_ERROR", "Complete the missing parts of your application.", { fieldErrors: fieldErrorsFor(freshReady.missing) });
    }
    const at = now();
    const rejectedBefore = seller.status === "REJECTED";
    const updated = await tx.seller.updateMany({
      where: { id: seller.id, version: seller.version, status: seller.status, type: "THIRD_PARTY" },
      data: {
        status: "PENDING_APPROVAL", version: { increment: 1 }, onboardingStep: 4, lastSubmittedAt: at,
        resubmitCount: rejectedBefore ? { increment: 1 } : undefined,
        agreementVersion: input.agreementVersion, agreementAcceptedAt: at, agreementAcceptedByAuthUserId: ctx.authUserId,
      },
    });
    if (updated.count !== 1) throw new DomainError("VERSION_CONFLICT", "Your application changed. Reload and try again.");
    // Uploads that never became reviewable evidence are retired now, under the seller lock, because the
    // application is frozen and the vendor cannot finish them. Keys and pages stay recorded so the purge
    // job removes whatever was written, including a partial page set (it falls back to every page slot).
    const unused = await tx.sellerKycDocument.findMany({ where: { sellerId: seller.id, status: "QUARANTINED" }, select: { id: true } });
    for (const { id } of unused) {
      const retired = await tx.sellerKycDocument.updateMany({ where: { id, status: "QUARANTINED" }, data: { status: "SUPERSEDED" } });
      if (retired.count === 1) await enqueueKycPurge(tx, { docId: id, reason: "SUPERSEDED" });
    }
    const location = {
      label: dispatch.label, addressText: dispatch.addressText, lat: dispatch.lat, lng: dispatch.lng, hours: dispatch.hours!,
      isActive: true, approvalState: "PROPOSED" as const, dataOrigin: "VERIFIED" as const, parcelRules: { maxTotalUnits: 20 },
    };
    const existing = await tx.dispatchLocation.findFirst({ where: { sellerId: seller.id }, orderBy: { createdAt: "asc" }, select: { id: true } });
    if (existing) await tx.dispatchLocation.update({ where: { id: existing.id }, data: { ...location, version: { increment: 1 } } });
    else await tx.dispatchLocation.create({ data: { id: randomUUID(), sellerId: seller.id, ...location } });
    await audit(tx, {
      actor: { type: "VENDOR", id: ctx.membershipId }, entityType: "seller", entityId: seller.id, action: "VENDOR_ONBOARDING_SUBMITTED",
      before: { status: seller.status, version: seller.version },
      after: { status: "PENDING_APPROVAL", version: seller.version + 1, resubmitCount: seller.resubmitCount + (rejectedBefore ? 1 : 0), agreementVersion: input.agreementVersion },
      requestId: meta.requestId,
    });
    await enqueueVendorNotification(tx, {
      sellerId: seller.id, recipientEmail: ctx.email, eventType: "VENDOR_ONBOARDING_SUBMITTED",
      dedupeKey: `vendor-onboarding-submitted:${seller.id}:${seller.version + 1}`,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "seller", resourceId: seller.id, responseStatus: 200 });
  });
  return getVendorOnboarding(ctx);
}
