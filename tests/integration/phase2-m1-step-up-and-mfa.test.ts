import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeAuthAdminAdapter, SupabaseAuthAdminAdapter } from "@/adapters/auth/admin";
import { DisabledEmailAdapter, FakeEmailAdapter } from "@/adapters/email/fake";
import * as registry from "@/adapters/registry";
import { seedBaseConfiguration } from "@/modules/dev/fixtures";
import { runDueJobs } from "@/modules/jobs/worker";
import { now } from "@/modules/shared/clock";
import type { StaffIdentity } from "@/modules/staff/identity";
import { requireEligibleVendorContext, resolveVendor, type VendorContext } from "@/modules/vendors/identity";
import { markVendorMfaVerified, resetVendorMfaByAdmin } from "@/modules/vendors/mfa";
import { enqueueVendorNotification } from "@/modules/vendors/notifications";
import {
  getActiveStepUpChallenge, issueStepUpChallenge, verifyStepUpChallenge, verifyAndConsumeStepUpChallenge,
} from "@/modules/vendors/step-up";
import { decryptField, hashToken, sha256Hex } from "@/server/crypto";
import { db, transaction } from "@/server/db";
import { advanceSeconds, resetDatabase, startFreshRateLimitWindow } from "./harness";

const binding = { action: "SUBMIT_APPLICATION", resourceId: "draft", expectedVersion: 2, payload: { b: 2, a: 1 } };
const staff: StaffIdentity = {
  staffId: randomUUID(), authUserId: randomUUID(), displayName: "Admin", role: "ADMIN", roleVersion: 1, email: "staff@example.test",
};
const reset = { reason: "Verified owner request", requestId: randomUUID() };
let ctx: VendorContext;
let authAdmin: FakeAuthAdminAdapter;
let email: FakeEmailAdapter;

function vendorAuth(id: string, session = "first", aal = "aal2") {
  return {
    cookies: { getAll: () => [] },
    headers: new Headers({ "x-test-vendor": id + ":" + aal, "x-test-vendor-session": session }),
  };
}

function context(id: string, session?: string, aal?: string) {
  return requireEligibleVendorContext(vendorAuth(id, session, aal));
}

beforeEach(async () => {
  await resetDatabase();
  await seedBaseConfiguration();
  authAdmin = new FakeAuthAdminAdapter();
  email = new FakeEmailAdapter({ persist: false });
  registry.setAdaptersForTests({ authAdmin, email });
  const address = "owner@example.test";
  const { authUserId } = await authAdmin.createVendorUser({ email: address, password: randomUUID() });
  await db().sellerMembership.create({ data: {
    authUserId, email: address, displayName: "Owner",
    seller: { create: { type: "THIRD_PARTY", name: "Shop", status: "APPROVED", isActive: true } },
  } });
  ctx = await context(authUserId);
});

afterEach(() => {
  vi.restoreAllMocks();
  registry.setAdaptersForTests({});
});

const work = () => runDueJobs({ batchSize: 10, maxRuntimeMs: 5000 });
const notification = () => db().vendorNotification.findFirstOrThrow({ where: { eventType: "VENDOR_STEP_UP_OTP" } });
const challenge = () => db().stepUpChallenge.findFirstOrThrow();
const job = () => db().outboxJob.findFirstOrThrow({ where: { type: "VENDOR_NOTIFICATION_SEND" } });

async function issue() {
  const { challengeId } = await issueStepUpChallenge(ctx, binding);
  const message = await db().vendorNotification.findFirstOrThrow({
    where: { eventType: "VENDOR_STEP_UP_OTP", payload: { path: ["challengeId"], equals: challengeId } },
  });
  const { encryptedOtp } = message.payload as { encryptedOtp: string };
  return { challengeId, otp: decryptField(encryptedOtp), ...binding };
}

async function submit(input: Awaited<ReturnType<typeof issue>>, actor = ctx) {
  const proof = await verifyStepUpChallenge(actor, input);
  return transaction((tx) => verifyAndConsumeStepUpChallenge(tx, actor, { ...input, proof }));
}

it("binds the code and canonical payload, returns safe metadata and sends only after claiming", async () => {
  const { otp, challengeId } = await issue();
  expect(/^\d{6}$/.test(otp)).toBe(true);
  const row = await challenge();
  expect(row).toMatchObject({
    id: challengeId, actorAuthUserId: ctx.authUserId, sellerId: ctx.sellerId, sessionId: ctx.sessionId,
    credentialEpoch: ctx.credentialEpoch, action: binding.action, resourceId: "draft", expectedVersion: 2,
    boundPayloadHash: sha256Hex('{"a":1,"b":2}'), attempts: 0,
    codeMac: hashToken([challengeId, otp, ctx.sessionId, ctx.credentialEpoch].join(":")),
  });
  expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(600000);
  const active = await getActiveStepUpChallenge(ctx, challengeId);
  expect(active?.challengeId).toBe(challengeId);
  expect(active).not.toHaveProperty("codeMac");
  const queued = await notification();
  expect(queued).toMatchObject({ state: "QUEUED", channel: "EMAIL", recipientEmail: ctx.email });
  expect(JSON.stringify(queued.payload).includes(JSON.stringify(otp))).toBe(false);
  expect(await job()).toMatchObject({ entityId: queued.id, payload: {} });
  let stateAtSend: string | undefined;
  const send = email.sendTransactional.bind(email);
  vi.spyOn(email, "sendTransactional").mockImplementation(async (message) => {
    stateAtSend = (await notification()).state;
    return send(message);
  });
  expect(await work()).toMatchObject({ completed: 1 });
  expect(stateAtSend).toBe("SENDING");
  expect(email.sent[0]?.text.includes(otp)).toBe(true);
  expect(await notification()).toMatchObject({ state: "SENT", sentAt: expect.any(Date) });
  expect((await notification()).payload).not.toHaveProperty("encryptedOtp");
});

it("persists five wrong guesses and refuses a correct sixth", async () => {
  const input = await issue();
  const otp = input.otp === "000000" ? "000001" : "000000";
  for (let attempts = 1; attempts <= 5; attempts++) {
    await expect(submit({ ...input, otp })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect((await challenge()).attempts).toBe(attempts);
  }
  await expect(submit(input)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  expect(await challenge()).toMatchObject({ attempts: 5, consumedAt: null });
  expect(await getActiveStepUpChallenge(ctx, input.challengeId)).toBeNull();
});

it("refuses altered bindings, another session, stale credentials and expiry", async () => {
  const input = await issue();
  const other = await context(ctx.authUserId, "second");
  expect(await getActiveStepUpChallenge(other, input.challengeId)).toBeNull();
  for (const actor of [other, { ...ctx, credentialEpoch: 2 }, { ...ctx, sellerId: randomUUID() }, { ...ctx, authUserId: randomUUID() }]) {
    await expect(submit(input, actor)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  }
  for (const change of [{ action: "PAYOUT_UPDATE" }, { resourceId: "another" }, { expectedVersion: 3 }, { payload: { a: 2, b: 1 } }]) {
    await expect(submit({ ...input, ...change })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  }
  advanceSeconds(601);
  await expect(submit(input)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  expect(await challenge()).toMatchObject({ attempts: 0, consumedAt: null });
  await work();
  expect(email.sent.length).toBe(0);
});

it("commits verification before the mutation, rechecks bindings and consumes only once", async () => {
  const input = await issue();
  await expect(transaction((tx) => verifyAndConsumeStepUpChallenge(tx, ctx, {
    ...input, proof: JSON.parse("{}"),
  }))).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  const proof = await verifyStepUpChallenge(ctx, input);
  const consume = (payload: unknown) => transaction((tx) =>
    verifyAndConsumeStepUpChallenge(tx, ctx, { ...input, payload, proof }));
  await expect(consume({})).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  await expect(transaction(async (tx) => {
    await verifyAndConsumeStepUpChallenge(tx, ctx, { ...input, proof });
    throw new Error("mutation failed");
  })).rejects.toThrow("mutation failed");
  expect(await challenge()).toMatchObject({ attempts: 1, consumedAt: null });
  const results = await Promise.allSettled([consume({ a: 1, b: 2 }), consume(binding.payload)]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect((await challenge()).consumedAt).toBeInstanceOf(Date);
  await expect(submit(input)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
});

it("accepts a correct fifth attempt and caps guesses across challenges", async () => {
  startFreshRateLimitWindow(3600);
  for (let round = 0; round < 3; round++) {
    const input = await issue();
    const otp = input.otp === "000000" ? "000001" : "000000";
    for (let i = 0; i < (round === 2 ? 4 : 5); i++) {
      await expect(submit({ ...input, otp })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    }
    if (round === 2) await submit(input);
    advanceSeconds(61);
  }
  await expect(submit(await issue())).rejects.toMatchObject({ code: "RATE_LIMITED" });
});

it("rejects stale contexts even when only the database epoch has changed", async () => {
  const input = await issue();
  const proof = await verifyStepUpChallenge(ctx, input);
  await db().sellerMembership.update({ where: { id: ctx.membershipId }, data: { credentialEpoch: { increment: 1 } } });
  await expect(submit(input)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  await expect(transaction((tx) => verifyAndConsumeStepUpChallenge(tx, ctx, { ...input, proof })))
    .rejects.toMatchObject({ code: "UNAUTHORIZED" });
  expect(await getActiveStepUpChallenge(ctx, input.challengeId)).toBeNull();
  await work();
  expect(email.sent.length).toBe(0);
});

it("serializes issuance and supersedes the previous code after the cooldown", async () => {
  const results = await Promise.allSettled([issue(), issue()]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const first = await challenge();
  await expect(issue()).rejects.toMatchObject({ code: "RATE_LIMITED" });
  advanceSeconds(61);
  await issueStepUpChallenge(ctx, binding);
  expect(await getActiveStepUpChallenge(ctx, first.id)).toBeNull();
  await work();
  expect(email.sent.length).toBe(1);
});

it("does not email an old address after the account email changes", async () => {
  await issue();
  await db().sellerMembership.update({ where: { id: ctx.membershipId }, data: { email: "new@example.test" } });
  await work();
  expect(email.sent.length).toBe(0);
  expect((await notification()).payload).not.toHaveProperty("encryptedOtp");
});

it("rejects malformed challenge IDs and rechecks expiry after verification", async () => {
  const input = await issue();
  await expect(verifyStepUpChallenge(ctx, { ...input, challengeId: "invalid" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  const proof = await verifyStepUpChallenge(ctx, input);
  advanceSeconds(601);
  await expect(transaction((tx) => verifyAndConsumeStepUpChallenge(tx, ctx, { ...input, proof })))
    .rejects.toMatchObject({ code: "UNAUTHORIZED" });
  expect((await challenge()).consumedAt).toBeNull();
});

it("limits repeat sends across actions for the same vendor", async () => {
  startFreshRateLimitWindow(1800);
  for (let i = 0; i < 5; i++) {
    await issueStepUpChallenge(ctx, { ...binding, action: "action-" + i });
    advanceSeconds(61);
  }
  await expect(issue()).rejects.toMatchObject({ code: "RATE_LIMITED" });
});

it("requires TOTP, restricts reset to admin and revokes open challenges and sessions", async () => {
  const weak = await context(ctx.authUserId, "weak", "aal1");
  await expect(markVendorMfaVerified(weak, randomUUID())).rejects.toMatchObject({ httpStatus: 403 });
  await expect(markVendorMfaVerified({ ...ctx, amrMethods: ["password"] }, randomUUID())).rejects.toMatchObject({ httpStatus: 403 });
  await markVendorMfaVerified(ctx, randomUUID());
  ctx = await context(ctx.authUserId);
  expect(ctx.mfaState).toBe("VERIFIED_REQUIRED");
  const input = await issue();
  const proof = await verifyStepUpChallenge(ctx, input);
  const revoke = vi.spyOn(authAdmin, "revokeUserMfaAndSessions");
  await expect(resetVendorMfaByAdmin({ ...staff, role: "OPERATIONS" }, ctx.sellerId, reset)).rejects.toMatchObject({ httpStatus: 403 });
  expect(revoke).not.toHaveBeenCalled();
  await resetVendorMfaByAdmin(staff, ctx.sellerId, reset);
  expect(revoke).toHaveBeenCalledWith(ctx.authUserId);
  expect(await db().sellerMembership.findUniqueOrThrow({ where: { id: ctx.membershipId }, include: { seller: true } }))
    .toMatchObject({ mfaState: "RECOVERY_PENDING", credentialEpoch: ctx.credentialEpoch + 1, seller: { payoutHoldActive: true } });
  expect(await db().auditEvent.count({ where: { action: "VENDOR_MFA_RESET", actorId: staff.staffId } })).toBe(1);
  expect(await db().vendorNotification.count({ where: { eventType: "VENDOR_MFA_RESET", recipientEmail: ctx.email } })).toBe(1);
  expect((await challenge()).consumedAt).toBeInstanceOf(Date);
  await expect(context(ctx.authUserId)).rejects.toMatchObject({ httpStatus: 403 });
  await expect(transaction((tx) => verifyAndConsumeStepUpChallenge(tx, ctx, { ...input, proof }))).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  await expect(markVendorMfaVerified(ctx, randomUUID())).rejects.toMatchObject({ httpStatus: 403 });
  await work();
  expect(email.sent.length).toBe(1);
});

it("admits only fresh password and TOTP proof for recovery and rechecks both at completion", async () => {
  advanceSeconds(60);
  const beforeReset = now();
  advanceSeconds(2);
  await resetVendorMfaByAdmin(staff, ctx.sellerId, reset);
  const { updatedAt } = await db().sellerMembership.findFirstOrThrow();
  expect(updatedAt.getTime()).toBeGreaterThan(beforeReset.getTime());
  advanceSeconds(5);
  const auth = vendorAuth(ctx.authUserId, "fresh");
  const recovery = { allowRecoveryEnrollment: true };
  await expect(resolveVendor(auth)).resolves.toEqual({ kind: "MFA_REQUIRED" });
  await expect(requireEligibleVendorContext(auth)).rejects.toMatchObject({ code: "FORBIDDEN" });
  for (const methods of ["aal1:password,totp", "aal2:password", "aal2:totp"]) {
    await expect(resolveVendor(vendorAuth(ctx.authUserId, "weak", methods), recovery))
      .resolves.toEqual({ kind: "MFA_REQUIRED" });
  }
  for (const time of [beforeReset.toISOString(), String(updatedAt.getTime()), "invalid"]) {
    auth.headers.set("x-test-vendor-auth-at", time);
    await expect(requireEligibleVendorContext(auth, recovery)).rejects.toMatchObject({ code: "FORBIDDEN" });
  }
  auth.headers.delete("x-test-vendor-auth-at");
  const fresh = await requireEligibleVendorContext(auth, recovery);
  expect(fresh.mfaState).toBe("RECOVERY_PENDING");
  for (const stale of [
    { passwordVerifiedAt: beforeReset }, { totpVerifiedAt: updatedAt },
    { passwordVerifiedAt: null }, { totpVerifiedAt: null },
  ]) {
    await expect(markVendorMfaVerified({ ...fresh, ...stale }, randomUUID())).rejects.toMatchObject({ code: "FORBIDDEN" });
  }
  expect(await db().sellerMembership.findFirstOrThrow()).toMatchObject({ mfaState: "RECOVERY_PENDING" });
  await markVendorMfaVerified(fresh, randomUUID());
  await expect(context(ctx.authUserId)).resolves.toMatchObject({ mfaState: "VERIFIED_REQUIRED" });
});

it("releases only the current reset's hold and makes repeated enrollment a no-op", async () => {
  await markVendorMfaVerified(ctx, randomUUID());
  await markVendorMfaVerified(ctx, randomUUID());
  expect(await db().auditEvent.count({ where: { action: "VENDOR_MFA_VERIFIED" } })).toBe(1);
  const where = { id: ctx.sellerId };
  for (const preExisting of [false, true]) {
    if (preExisting) await db().seller.update({ where, data: { payoutHoldActive: true } });
    await resetVendorMfaByAdmin(staff, ctx.sellerId, reset);
    advanceSeconds(2);
    const fresh = await requireEligibleVendorContext(vendorAuth(ctx.authUserId), { allowRecoveryEnrollment: true });
    expect(await db().auditEvent.findFirstOrThrow({ where: {
      action: "VENDOR_MFA_RESET", afterSummary: { path: ["credentialEpoch"], equals: fresh.credentialEpoch },
    } })).toMatchObject({
      beforeSummary: { payoutHoldActive: preExisting }, afterSummary: { holdAddedByMfaReset: !preExisting },
    });
    const requestId = randomUUID();
    await markVendorMfaVerified(fresh, requestId);
    const recovered = await db().sellerMembership.findFirstOrThrow();
    expect(recovered.mfaState).toBe("VERIFIED_REQUIRED");
    await markVendorMfaVerified(fresh, randomUUID());
    expect(await db().sellerMembership.findFirstOrThrow()).toEqual(recovered);
    expect((await db().seller.findUniqueOrThrow({ where })).payoutHoldActive).toBe(preExisting);
    expect(await db().auditEvent.findFirstOrThrow({ where: { requestId, action: "VENDOR_MFA_RECOVERED" } }))
      .toMatchObject({ afterSummary: { mfaState: "VERIFIED_REQUIRED", payoutHoldCleared: !preExisting } });
  }
  expect(await db().auditEvent.count({ where: { action: "VENDOR_MFA_RECOVERED" } })).toBe(2);
});

it("commits the lock and hold even if the admin adapter cannot be constructed", async () => {
  vi.spyOn(registry, "authAdminAdapter").mockImplementationOnce(() => { throw new Error("configuration"); });
  await expect(resetVendorMfaByAdmin(staff, ctx.sellerId, reset)).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
  expect(await db().sellerMembership.findFirstOrThrow({ include: { seller: true } }))
    .toMatchObject({ mfaState: "RECOVERY_PENDING", seller: { payoutHoldActive: true } });
});

it("backs off on a definite refusal and retries successfully", async () => {
  await issue();
  vi.spyOn(email, "sendTransactional").mockResolvedValueOnce({ kind: "FAILED", code: "REJECTED" });
  expect(await work()).toMatchObject({ retryDue: 1 });
  expect((await job()).dueAt.getTime()).toBeGreaterThan(now().getTime());
  expect((await notification()).state).toBe("QUEUED");
  expect((await work()).claimed).toBe(0);
  advanceSeconds(120);
  expect((await work()).completed).toBe(1);
  expect((await notification()).state).toBe("SENT");
});

it("stops after three definite refusals and discards the code", async () => {
  await issue();
  const send = vi.spyOn(email, "sendTransactional").mockResolvedValue({ kind: "FAILED", code: "REJECTED" });
  for (let i = 0; i < 2; i++) {
    expect((await work()).retryDue).toBe(1);
    advanceSeconds(120);
  }
  expect((await work()).needsReview).toBe(1);
  expect((await notification()).state).toBe("FAILED");
  expect((await notification()).payload).not.toHaveProperty("encryptedOtp");
  expect(send.mock.calls.length).toBe(3);
});

it("blocks access on partial revocation and retries without a second reset notice or epoch change", async () => {
  vi.spyOn(authAdmin, "revokeUserMfaAndSessions").mockRejectedValueOnce(new Error("offline"));
  await expect(resetVendorMfaByAdmin(staff, ctx.sellerId, reset)).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
  await expect(context(ctx.authUserId)).rejects.toMatchObject({ httpStatus: 403 });
  const pending = await db().sellerMembership.findFirstOrThrow();
  advanceSeconds(60);
  await resetVendorMfaByAdmin(staff, ctx.sellerId, reset);
  expect(await db().sellerMembership.findFirstOrThrow()).toEqual(pending);
  expect(authAdmin.revoked.has(ctx.authUserId)).toBe(true);
  expect((await db().sellerMembership.findFirstOrThrow()).credentialEpoch).toBe(ctx.credentialEpoch + 1);
  expect(await db().vendorNotification.count()).toBe(1);
});

it("records no revocation when the recovery it started has ended while the provider was still revoking", async () => {
  let finish!: () => void;
  const stalled = new Promise<void>((resolve) => { finish = resolve; });
  const revoke = vi.spyOn(authAdmin, "revokeUserMfaAndSessions").mockImplementationOnce(() => stalled);
  const pending = resetVendorMfaByAdmin(staff, ctx.sellerId, reset).then(() => null, (error: unknown) => error);
  await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(1));
  await db().sellerMembership.update({ where: { id: ctx.membershipId }, data: { mfaState: "VERIFIED_REQUIRED" } });
  const audits = await db().auditEvent.count();
  finish();
  expect(await pending).toMatchObject({ code: "ACTION_NOT_ALLOWED", httpStatus: 409 });
  expect(await db().auditEvent.count({ where: { action: "VENDOR_MFA_REVOKED" } })).toBe(0);
  expect(await db().auditEvent.count()).toBe(audits);
});

it("sends admin requests for the owner only, without auto-confirming an unverified address", async () => {
  const ids = [randomUUID(), randomUUID()];
  const requests: string[] = [];
  let autoConfirmed = false;
  const transport: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname.replace("/auth/v1/admin/users", "");
    requests.push(init?.method + " " + path);
    if (init?.method === "POST") autoConfirmed = JSON.parse(String(init.body)).email_confirm;
    if (init?.method === "PUT") expect(JSON.parse(String(init.body))).toEqual({ ban_duration: "1m" });
    if (path.endsWith("/factors")) return Response.json(ids.map((id) => ({ id })));
    return Response.json({ id: ctx.authUserId });
  };
  const admin = new SupabaseAuthAdminAdapter("https://auth.example.test", randomUUID(), transport);
  const { authUserId } = await admin.createVendorUser({ email: ctx.email, password: randomUUID() });
  expect(autoConfirmed).toBe(false);
  await admin.revokeUserMfaAndSessions(authUserId);
  expect(requests).toEqual([
    "POST ", "GET /" + authUserId, "PUT /" + authUserId, "GET /" + authUserId + "/factors",
    ...ids.map((id) => "DELETE /" + authUserId + "/factors/" + id),
  ]);
});

it.each(["UNKNOWN", "crash", "lost lease"])("freezes %s for review without resending", async (mode) => {
  await issue();
  const send = vi.spyOn(email, "sendTransactional").mockResolvedValue({ kind: "UNKNOWN", reason: "timeout" });
  if (mode === "crash") send.mockRejectedValueOnce(new Error("timeout"));
  if (mode === "lost lease") await db().vendorNotification.updateMany({ data: { state: "SENDING" } });
  expect((await work()).needsReview).toBe(1);
  expect((await notification()).state).toBe("UNKNOWN");
  expect((await job()).state).toBe("NEEDS_REVIEW");
  await db().outboxJob.updateMany({ data: { state: "READY" } });
  await work();
  expect(send.mock.calls.length).toBe(mode === "lost lease" ? 0 : 1);
});

it("uses FAILED when delivery is disabled", async () => {
  await issue();
  registry.setAdaptersForTests({ email: new DisabledEmailAdapter() });
  await work();
  expect(await notification()).toMatchObject({ state: "FAILED", failedReason: "EMAIL_DISABLED" });
});

it("deduplicates application and shop status emails", async () => {
  for (const eventType of ["VENDOR_ONBOARDING_SUBMITTED", "VENDOR_APPROVED", "VENDOR_REJECTED", "VENDOR_SUSPENDED", "VENDOR_RESUMED"] as const) {
    const enqueue = () => transaction((tx) => enqueueVendorNotification(tx, {
      sellerId: ctx.sellerId, recipientEmail: ctx.email, eventType, dedupeKey: eventType + ctx.sellerId,
    }));
    await enqueue();
    await enqueue();
  }
  // M2b: each notice also has one seller push job (seller push is off here, so it finishes with nothing sent).
  expect((await work()).completed).toBe(10);
  expect(await db().outboxJob.count({ where: { type: "VENDOR_NOTIFICATION_SEND" } })).toBe(5);
  expect(await db().outboxJob.count({ where: { type: "VENDOR_PUSH_SEND" } })).toBe(5);
  expect(new Set(email.sent.map((m) => m.subject)).size).toBe(5);
});

it("refuses a reused dedupe key with different content as a conflict, and keeps the first notice", async () => {
  const other = await db().seller.create({ data: { type: "THIRD_PARTY", name: "Other shop", status: "APPROVED", isActive: true } });
  const dedupeKey = "vendor-approved-dedupe-" + ctx.sellerId;
  const first = { sellerId: ctx.sellerId, recipientEmail: ctx.email, eventType: "VENDOR_APPROVED" as const, dedupeKey };
  const id = await transaction((tx) => enqueueVendorNotification(tx, first));
  // The same content again is a replay: one notice, the same id.
  await expect(transaction((tx) => enqueueVendorNotification(tx, first))).resolves.toBe(id);
  for (const changed of [
    { recipientEmail: "someone-else@example.test" },
    { eventType: "VENDOR_SUSPENDED" as const },
    { sellerId: other.id },
  ]) {
    await expect(transaction((tx) => enqueueVendorNotification(tx, { ...first, ...changed })), JSON.stringify(changed))
      .rejects.toMatchObject({ name: "DomainError", code: "CONFLICT", httpStatus: 409 });
  }
  // A step-up code for another challenge cannot reuse the key of an earlier one.
  const otpKey = "vendor-otp-dedupe-" + ctx.sellerId;
  const otp = { sellerId: ctx.sellerId, recipientEmail: ctx.email, eventType: "VENDOR_STEP_UP_OTP" as const, dedupeKey: otpKey, otp: "123456" };
  const challengeId = randomUUID();
  const otpId = await transaction((tx) => enqueueVendorNotification(tx, { ...otp, challengeId }));
  await expect(transaction((tx) => enqueueVendorNotification(tx, { ...otp, challengeId }))).resolves.toBe(otpId);
  await expect(transaction((tx) => enqueueVendorNotification(tx, { ...otp, challengeId: randomUUID() })))
    .rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db().vendorNotification.findMany({ where: { dedupeKey: { in: [dedupeKey, otpKey] } }, select: { id: true, recipientEmail: true, eventType: true, sellerId: true } }))
    .toEqual(expect.arrayContaining([
      { id, recipientEmail: ctx.email, eventType: "VENDOR_APPROVED", sellerId: ctx.sellerId },
      { id: otpId, recipientEmail: ctx.email, eventType: "VENDOR_STEP_UP_OTP", sellerId: ctx.sellerId },
    ]));
  expect(await db().vendorNotification.count({ where: { dedupeKey: { in: [dedupeKey, otpKey] } } })).toBe(2);
  expect(await db().outboxJob.count({ where: { type: "VENDOR_NOTIFICATION_SEND" } })).toBe(2);
});

it("maps the conflict to a 409 response, not an unhandled error", async () => {
  const { errorResponse } = await import("@/server/http/api");
  const { DomainError } = await import("@/modules/shared/errors");
  const response = errorResponse(new DomainError("CONFLICT", "This notice was already queued with other details."), "rid");
  expect(response.status).toBe(409);
  await expect(response.json()).resolves.toMatchObject({ code: "CONFLICT", requestId: "rid" });
});
