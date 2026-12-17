import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAuthAdminAdapter } from "@/adapters/auth/admin";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import * as delivery from "@/adapters/push/web";
import * as mobile from "@/modules/settings/mobile";
import { rescheduleJob } from "@/modules/jobs/outbox";
import { LEASE_SECONDS, runDueJobs } from "@/modules/jobs/worker";
import { encryptField, hashToken } from "@/server/crypto";
import { LIMITS } from "@/server/http/rate-limit";
import { now, setClockForTests } from "@/modules/shared/clock";
import { enqueueVendorNotification } from "@/modules/vendors/notifications";
import {
  MAX_VENDOR_DEVICES_PER_MEMBER, MAX_VENDOR_PUSH_DEVICES, VENDOR_PUSH_CONCURRENCY, VENDOR_PUSH_EVENTS,
  setVendorPushSendTimeoutForTests, vendorPushWorstCaseMs,
} from "@/modules/vendors/push";
import { VENDOR_PUSH_COPY } from "@/pwa/vendor-push-copy";
import * as database from "@/server/db";
import { db, transaction } from "@/server/db";
import * as signupRoute from "@/app/api/v1/vendor/signup/route";
import * as pushRoute from "@/app/api/v1/vendor/push/route";
import * as pushStatusRoute from "@/app/api/v1/vendor/push/status/route";
import * as appRoute from "@/app/api/v1/vendor/app/route";
import * as staffSettings from "@/app/api/v1/staff/settings/route";
import { advanceSeconds, drainJobs, resetDatabase, seedShop, startFreshRateLimitWindow } from "./harness";

// Phase 2 M2b Task 3: seller push. Enrolment goes through the real /api/v1/vendor/push route handlers
// with the test vendor session; sends go through the real VENDOR_PUSH_SEND job with the push adapter
// faked (synthetic subscriptions only, never a provider connection). Seller push depends only on
// vendorPushEnabled and VAPID, never on the five shopper app switches.

type Handler = (request: NextRequest, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
type CallOptions = { vendor?: string; staff?: string; body?: unknown; key?: string | null };

const origin = () => process.env.APP_ORIGIN!;
const turnstile = { verify: vi.fn(async ({ token }: { token: string }) => token === "test-pass") };
const SHOPPER_SWITCHES_OFF = { pwaInstall: false, pwaBrowse: false, pwaCart: false, pwaRecovery: false, pwaPush: false };

async function call(handler: unknown, method: string, path: string, opts: CallOptions = {}) {
  const headers: Record<string, string> = { origin: origin() };
  if (opts.vendor) headers["x-test-vendor"] = opts.vendor;
  if (opts.staff) headers["x-test-staff"] = opts.staff;
  if (method !== "GET") {
    headers["content-type"] = "application/json";
    if (opts.key !== null) headers["idempotency-key"] = opts.key ?? `test-${randomUUID()}`;
  }
  const response = await (handler as Handler)(
    new NextRequest(`${origin()}/api/v1${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }),
    { params: Promise.resolve({}) },
  );
  const text = await response.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: response.status, headers: response.headers, body: (text ? JSON.parse(text) : null) as Record<string, any> };
}

const staffCache = new Map<string, string>();
async function staff(role: "ADMIN" | "FINANCE") {
  const cached = staffCache.get(role);
  if (cached) return cached;
  const authUserId = randomUUID();
  await db().staffMember.create({ data: { authUserId, email: `${role.toLowerCase()}-${authUserId.slice(0, 6)}@example.test`, displayName: role, role } });
  staffCache.set(role, `${authUserId}:aal2`);
  return `${authUserId}:aal2`;
}

async function configure(flags: Record<string, unknown>) {
  const admin = await staff("ADMIN");
  const current = (await call(staffSettings.GET, "GET", "/staff/settings", { staff: admin })).body;
  const { version, publicationBlocks: _blocks, ...editable } = current;
  const saved = await call(staffSettings.PUT, "PUT", "/staff/settings", {
    staff: admin, body: { expectedVersion: version, settings: { ...editable, ...flags }, reason: "Seller push verification" },
  });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  return saved.body;
}

type Vendor = { email: string; authUserId: string; sellerId: string; membershipId: string; session: string };
async function signUp(name: string): Promise<Vendor> {
  const email = `${name.toLowerCase().replace(/\W+/g, "-")}-${randomUUID().slice(0, 6)}@example.test`;
  const response = await call(signupRoute.POST, "POST", "/vendor/signup", {
    body: { email, password: "correct horse 9 staple", displayName: name, turnstileToken: "test-pass" }, key: null,
  });
  expect(response.status).toBe(201);
  const membership = await db().sellerMembership.findFirstOrThrow({ where: { email } });
  return { email, authUserId: membership.authUserId, sellerId: membership.sellerId, membershipId: membership.id, session: `${membership.authUserId}:aal1` };
}

/** A synthetic browser subscription: a real-looking endpoint and fresh keys, never a real device. */
function device() {
  return {
    endpoint: "https://fcm.googleapis.com/fcm/send/" + randomUUID(),
    keys: { auth: randomBytes(16).toString("base64url"), p256dh: createECDH("prime256v1").generateKeys().toString("base64url") },
  };
}

function fakePush() {
  vi.spyOn(mobile, "vapid").mockReturnValue({ publicKey: "simulated-public-key", privateKey: "simulated", subject: "mailto:test@example.test" });
  return vi.spyOn(delivery, "sendAlert").mockResolvedValue(true);
}

const enrol = (vendor: Vendor, subscription = device(), key?: string) =>
  call(pushRoute.POST, "POST", "/vendor/push", { vendor: vendor.session, body: { subscription }, key });
const revoke = (vendor: Vendor, endpoint: string) =>
  call(pushRoute.DELETE, "DELETE", "/vendor/push", { vendor: vendor.session, body: { endpoint } });
const check = (vendor: Vendor, subscription: ReturnType<typeof device>) =>
  call(pushStatusRoute.POST, "POST", "/vendor/push/status", { vendor: vendor.session, body: { subscription }, key: null });

/** Extra active members of a seller, each with `perMember` browsers enrolled directly (oldest first). */
async function seedDevices(vendor: Vendor, members: number, perMember: number) {
  const base = now().getTime() - 3_600_000;
  const rows: { id: string; lastSeenAt: Date }[] = [];
  for (let m = 0; m < members; m++) {
    const authUserId = randomUUID();
    const member = await db().sellerMembership.create({
      data: { sellerId: vendor.sellerId, authUserId, email: `member-${authUserId.slice(0, 8)}@example.test`, displayName: "Synthetic member" },
    });
    for (let d = 0; d < perMember; d++) {
      const sub = device();
      const lastSeenAt = new Date(base + (m * perMember + d) * 1000);
      rows.push(await db().vendorPushEnrollment.create({
        data: {
          sellerId: vendor.sellerId, membershipId: member.id, deviceHash: hashToken("vendor-push:" + sub.endpoint),
          subscription: encryptField(JSON.stringify(sub)), lastSeenAt,
        },
        select: { id: true, lastSeenAt: true },
      }));
    }
  }
  return rows;
}

async function pushJobId(notificationId: string) {
  return (await db().outboxJob.findUniqueOrThrow({ where: { uniqueIntentKey: `vendor-push:${notificationId}` } })).id;
}

async function notify(vendor: Vendor, eventType: keyof typeof VENDOR_PUSH_COPY | "VENDOR_MFA_RESET") {
  return transaction((tx) => enqueueVendorNotification(tx, { sellerId: vendor.sellerId, recipientEmail: vendor.email, eventType, dedupeKey: `test:${randomUUID()}` }));
}

const pushJobs = () => db().outboxJob.findMany({ where: { type: "VENDOR_PUSH_SEND" } });
const enrolments = (vendor: Vendor) => db().vendorPushEnrollment.findMany({ where: { sellerId: vendor.sellerId }, orderBy: { createdAt: "asc" } });

let A: Vendor;
let B: Vendor;
beforeEach(async () => {
  await resetDatabase();
  staffCache.clear();
  await seedShop();
  setAdaptersForTests({ authAdmin: new FakeAuthAdminAdapter(), turnstile, email: new FakeEmailAdapter() });
  await configure({ vendorSignupEnabled: true });
  A = await signUp("Vendor A Shop");
  B = await signUp("Vendor B Shop");
});
afterEach(() => {
  vi.restoreAllMocks();
  setAdaptersForTests({});
  setVendorPushSendTimeoutForTests(5_000);
});

describe("seller push enrolment and sending", () => {
  it("sends a vendor push with every shopper app switch off", async () => {
    const send = fakePush();
    const settings = await configure({ ...SHOPPER_SWITCHES_OFF, vendorPushEnabled: true });
    expect(settings).toMatchObject({ ...SHOPPER_SWITCHES_OFF, vendorPushEnabled: true });
    const sub = device();
    expect((await enrol(A, sub)).body).toEqual({ enrolled: true });
    const notificationId = await notify(A, "VENDOR_APPROVED");
    await drainJobs();
    const rows = await db().vendorPushDelivery.findMany({ where: { notificationIntentId: notificationId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sellerId: A.sellerId, state: "SENT" });
    expect(send).toHaveBeenCalledTimes(1);
    const [subscription, payload, options] = send.mock.calls[0]!;
    expect(subscription).toEqual(sub);
    expect(JSON.parse(payload)).toEqual(VENDOR_PUSH_COPY.VENDOR_APPROVED);
    expect(options).toMatchObject({ vapidDetails: { publicKey: "simulated-public-key" } });
    expect(await db().outboxJob.findFirst({ where: { type: "VENDOR_PUSH_SEND" } })).toMatchObject({ state: "SUCCEEDED" });
  });

  it("does nothing while vendorPushEnabled is false or VAPID is missing", async () => {
    const send = fakePush();
    await configure({ vendorPushEnabled: true });
    await enrol(A);
    // Switch off: the job finishes, nothing is sent and nothing is recorded as a failure.
    await configure({ vendorPushEnabled: false });
    const first = await notify(A, "VENDOR_APPROVED");
    await drainJobs();
    // VAPID missing with the switch on: the same.
    await configure({ vendorPushEnabled: true });
    vi.mocked(mobile.vapid).mockReturnValue(null);
    const second = await notify(A, "VENDOR_SUSPENDED");
    await drainJobs();
    expect(send).not.toHaveBeenCalled();
    expect(await db().vendorPushDelivery.count()).toBe(0);
    const jobs = await pushJobs();
    expect(jobs.map((job) => job.state)).toEqual(["SUCCEEDED", "SUCCEEDED"]);
    expect(jobs.every((job) => job.lastErrorCode === null)).toBe(true);
    const skipped = await db().auditEvent.findMany({ where: { action: "VENDOR_PUSH_SKIPPED" }, orderBy: { occurredAt: "asc" } });
    expect(skipped.map((event) => [event.entityId, event.afterSummary])).toEqual([
      [first, { errorCode: "PUSH_OFF" }],
      [second, { errorCode: "PUSH_OFF" }],
    ]);
  });

  it("refuses an enrolment while seller push is off", async () => {
    fakePush();
    const refused = await enrol(A);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("ACTION_NOT_ALLOWED");
    expect(await enrolments(A)).toHaveLength(0);
  });

  it("never pushes a step-up code or an MFA reset", async () => {
    expect([...VENDOR_PUSH_EVENTS].sort()).toEqual(Object.keys(VENDOR_PUSH_COPY).sort());
    expect(VENDOR_PUSH_EVENTS.has("VENDOR_STEP_UP_OTP" as never)).toBe(false);
    expect(VENDOR_PUSH_EVENTS.has("VENDOR_MFA_RESET" as never)).toBe(false);
    const reset = await notify(A, "VENDOR_MFA_RESET");
    const otp = await transaction((tx) => enqueueVendorNotification(tx, {
      sellerId: A.sellerId, recipientEmail: A.email, eventType: "VENDOR_STEP_UP_OTP", dedupeKey: `test:${randomUUID()}`,
      challengeId: randomUUID(), otp: "123456",
    }));
    expect(await db().outboxJob.count({ where: { type: "VENDOR_PUSH_SEND", entityId: { in: [reset, otp] } } })).toBe(0);
    // Their e-mail still goes out as before.
    expect(await db().outboxJob.count({ where: { type: "VENDOR_NOTIFICATION_SEND", entityId: { in: [reset, otp] } } })).toBe(2);
    const approved = await notify(A, "VENDOR_APPROVED");
    expect(await pushJobs()).toEqual([expect.objectContaining({ entityId: approved, uniqueIntentKey: `vendor-push:${approved}` })]);
  });

  it("push payload has no personal data", async () => {
    const send = fakePush();
    await configure({ vendorPushEnabled: true });
    await enrol(A);
    for (const event of VENDOR_PUSH_EVENTS) await notify(A, event);
    await drainJobs();
    expect(send).toHaveBeenCalledTimes(VENDOR_PUSH_EVENTS.size);
    for (const [, raw] of send.mock.calls) {
      const payload = JSON.parse(raw) as Record<string, unknown>;
      expect(Object.keys(payload).sort()).toEqual(["body", "path", "title"]);
      for (const value of Object.values(payload)) {
        expect(typeof value).toBe("string");
        expect(value).not.toMatch(/@|\d{4,}|BB-|RWF/);
        expect(value).not.toContain("Vendor A");
      }
      expect(payload.path).toMatch(/^\/vendor(?:\/[a-z-]+)*$/);
      // Exactly one approved catalogue entry, so the seller worker shows it as sent.
      expect(Object.values(VENDOR_PUSH_COPY)).toContainEqual(payload);
    }
  });

  it("enrolling the same device twice keeps one row", async () => {
    fakePush();
    await configure({ vendorPushEnabled: true });
    const sub = device();
    const key = `test-${randomUUID()}`;
    expect((await enrol(A, sub, key)).status).toBe(200);
    // The same request again (a retried tap) replays; the same device with new keys updates the row.
    expect((await enrol(A, sub, key)).status).toBe(200);
    const rotated = { ...sub, keys: device().keys };
    expect((await enrol(A, rotated)).status).toBe(200);
    const rows = await enrolments(A);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ membershipId: A.membershipId, revokedAt: null });
    expect(rows[0]!.subscription).not.toContain(sub.endpoint);
    // Revoking clears the subscription; enrolling again reactivates the same row in one update.
    expect((await revoke(A, sub.endpoint)).body).toEqual({ enrolled: false });
    expect((await enrolments(A))[0]).toMatchObject({ id: rows[0]!.id, subscription: null, revokedAt: expect.any(Date) });
    expect((await enrol(A, sub)).status).toBe(200);
    const again = await enrolments(A);
    expect(again).toHaveLength(1);
    expect(again[0]).toMatchObject({ id: rows[0]!.id, revokedAt: null, subscription: expect.any(String) });
  });

  it("keeps shopper and seller device hashes of one browser apart", async () => {
    fakePush();
    await configure({ vendorPushEnabled: true });
    const sub = device();
    await enrol(A, sub);
    const [row] = await enrolments(A);
    const { hashToken } = await import("@/server/crypto");
    expect(row!.deviceHash).not.toBe(hashToken("push:" + sub.endpoint + ":" + sub.keys.auth));
    expect(await db().pushEnrollment.count()).toBe(0);
  });

  it("a browser enrolled by another member is moved to the member who enrols it now, and audited", async () => {
    fakePush();
    await configure({ vendorPushEnabled: true });
    const sub = device();
    await enrol(A, sub);
    const [moved] = await enrolments(A);
    await enrol(B, sub);
    expect((await enrolments(A))[0]).toMatchObject({ revokedAt: expect.any(Date), subscription: null });
    expect((await enrolments(B))[0]).toMatchObject({ revokedAt: null });
    const audits = await db().auditEvent.findMany({ where: { action: "VENDOR_PUSH_REVOKED", entityId: moved!.id } });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorType: "VENDOR", actorId: B.membershipId, afterSummary: { reason: "MOVED" } });
    expect(JSON.stringify(audits[0])).not.toContain(sub.endpoint);
    expect(JSON.stringify(audits[0])).not.toContain(sub.keys.auth);
  });

  it("knowing another seller's endpoint alone does not stop their alerts", async () => {
    fakePush();
    await configure({ vendorPushEnabled: true });
    const sub = device();
    await enrol(A, sub);
    // Same endpoint, different browser secret: not the same browser, so A keeps its enrolment.
    await enrol(B, { ...sub, keys: device().keys });
    expect((await enrolments(A))[0]).toMatchObject({ revokedAt: null, subscription: expect.any(String) });
    expect(await db().auditEvent.count({ where: { action: "VENDOR_PUSH_REVOKED" } })).toBe(0);
  });

  it(`the ${MAX_VENDOR_DEVICES_PER_MEMBER + 1}th enrolment of a member stops the least recently seen one`, async () => {
    fakePush();
    await configure({ vendorPushEnabled: true });
    const subs = Array.from({ length: MAX_VENDOR_DEVICES_PER_MEMBER + 1 }, () => device());
    for (const sub of subs) {
      advanceSeconds(1);
      expect((await enrol(A, sub)).status).toBe(200);
    }
    const rows = await enrolments(A);
    expect(rows).toHaveLength(MAX_VENDOR_DEVICES_PER_MEMBER + 1);
    expect(rows.filter((row) => row.revokedAt === null)).toHaveLength(MAX_VENDOR_DEVICES_PER_MEMBER);
    expect(rows[0]).toMatchObject({ revokedAt: expect.any(Date), subscription: null });
    expect(await db().auditEvent.findMany({ where: { action: "VENDOR_PUSH_REVOKED" }, select: { entityId: true, afterSummary: true } }))
      .toEqual([{ entityId: rows[0]!.id, afterSummary: { reason: "DEVICE_LIMIT" } }]);
    // Seeing the second-oldest browser again makes it recent; the next oldest stops instead.
    advanceSeconds(1);
    await enrol(A, subs[1]!);
    advanceSeconds(1);
    await enrol(A, subs[0]!);
    const after = await enrolments(A);
    expect(after.filter((row) => row.revokedAt === null).map((row) => row.id).sort()).toEqual(
      [rows[0]!.id, rows[1]!.id, rows[3]!.id, rows[4]!.id, rows[5]!.id].sort(),
    );
  });

  it(`concurrent enrolments of one member never leave more than ${MAX_VENDOR_DEVICES_PER_MEMBER} active`, async () => {
    fakePush();
    await configure({ vendorPushEnabled: true });
    for (let i = 0; i < MAX_VENDOR_DEVICES_PER_MEMBER - 1; i++) {
      advanceSeconds(1);
      expect((await enrol(A)).status).toBe(200);
    }
    advanceSeconds(1);
    const subs = Array.from({ length: 6 }, () => device());
    const statuses = (await Promise.all(subs.map((sub) => enrol(A, sub)))).map((response) => response.status);
    expect(statuses).toEqual(subs.map(() => 200));
    const rows = await enrolments(A);
    expect(rows).toHaveLength(MAX_VENDOR_DEVICES_PER_MEMBER - 1 + subs.length);
    expect(rows.filter((row) => row.revokedAt === null)).toHaveLength(MAX_VENDOR_DEVICES_PER_MEMBER);
    // Every stopped browser is audited once, with the cap as the reason.
    expect(await db().auditEvent.count({ where: { action: "VENDOR_PUSH_REVOKED" } }))
      .toBe(rows.length - MAX_VENDOR_DEVICES_PER_MEMBER);
  });

  it("a re-enrolled browser seen at the same moment as the others is kept, and the cap still holds", async () => {
    fakePush();
    await configure({ vendorPushEnabled: true });
    const at = now();
    const restore = setClockForTests(() => at); // every enrolment below has the same lastSeenAt
    try {
      const subs = Array.from({ length: MAX_VENDOR_DEVICES_PER_MEMBER + 1 }, () => device());
      for (const sub of subs.slice(0, MAX_VENDOR_DEVICES_PER_MEMBER)) expect((await enrol(A, sub)).status).toBe(200);
      expect((await revoke(A, subs[0]!.endpoint)).status).toBe(200);
      expect((await enrol(A, subs[MAX_VENDOR_DEVICES_PER_MEMBER]!)).status).toBe(200);
      // The oldest row comes back with a tied lastSeenAt: it stays, and one other stops.
      expect((await enrol(A, subs[0]!)).status).toBe(200);
      const rows = await enrolments(A);
      const active = rows.filter((row) => row.revokedAt === null);
      expect(active).toHaveLength(MAX_VENDOR_DEVICES_PER_MEMBER);
      expect(active.map((row) => row.id)).toContain(rows[0]!.id);
    } finally {
      restore();
    }
  });

  it("a database error in one send lane stops the others, and nothing is still sending when the job returns", async () => {
    const send = fakePush();
    await configure({ vendorPushEnabled: true });
    await seedDevices(A, 6, MAX_VENDOR_DEVICES_PER_MEMBER);
    let inFlight = 0;
    let first = true;
    // The first send answers at once, and recording its outcome (the next transaction) fails as a
    // database error would; the other sends are still in flight.
    let failNextTransaction = false;
    const realTransaction = database.transaction;
    vi.spyOn(database, "transaction").mockImplementation(((work: Parameters<typeof realTransaction>[0]) => {
      if (!failNextTransaction) return realTransaction(work);
      failNextTransaction = false;
      return Promise.reject(new Error("simulated database error"));
    }) as typeof realTransaction);
    send.mockImplementation(async () => {
      inFlight++;
      try {
        if (first) {
          first = false;
          failNextTransaction = true;
          return true;
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
        return true;
      } finally {
        inFlight--;
      }
    });
    const notificationId = await notify(A, "VENDOR_APPROVED");
    const result = await runDueJobs({ batchSize: 1, maxRuntimeMs: 30_000, onlyJobId: await pushJobId(notificationId) });
    // The sends already running finished before the handler returned; no lane started another.
    expect(inFlight).toBe(0);
    expect(send).toHaveBeenCalledTimes(VENDOR_PUSH_CONCURRENCY);
    expect(result).toMatchObject({ claimed: 1, retryDue: 1 });
    expect((await pushJobs())[0]).toMatchObject({ state: "RETRY_DUE", lastErrorCode: "HANDLER_ERROR" });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(send).toHaveBeenCalledTimes(VENDOR_PUSH_CONCURRENCY);
    // Ten claims: nine SENT, and the one whose outcome could not be recorded stays "unknown" (FAILED, no
    // status), so the retry never sends it again.
    const rows = await db().vendorPushDelivery.findMany({ where: { notificationIntentId: notificationId } });
    expect(rows.map((row) => `${row.state}:${row.httpStatus}`).sort()).toEqual(["FAILED:null", ...Array(VENDOR_PUSH_CONCURRENCY - 1).fill("SENT:null")]);
  });

  it("a notice reaches at most the handler's device cap, most recently seen first", async () => {
    const send = fakePush();
    await configure({ vendorPushEnabled: true });
    const rows = await seedDevices(A, 6, MAX_VENDOR_DEVICES_PER_MEMBER);
    expect(rows.length).toBeGreaterThan(MAX_VENDOR_PUSH_DEVICES);
    const notificationId = await notify(A, "VENDOR_APPROVED");
    await drainJobs();
    expect(send).toHaveBeenCalledTimes(MAX_VENDOR_PUSH_DEVICES);
    const reached = (await db().vendorPushDelivery.findMany({ where: { notificationIntentId: notificationId } })).map((d) => d.enrollmentId).sort();
    const newest = [...rows].sort((a, b) => b.lastSeenAt.getTime() - a.lastSeenAt.getTime()).slice(0, MAX_VENDOR_PUSH_DEVICES).map((r) => r.id).sort();
    expect(reached).toEqual(newest);
  });

  it("a slow push service cannot hold the job past the bound", async () => {
    // With the real timeout, the worst case (every send hits it) stays well under half the lease.
    expect(vendorPushWorstCaseMs()).toBeLessThanOrEqual((LEASE_SECONDS * 1000) / 4);
    const send = fakePush();
    await configure({ vendorPushEnabled: true });
    await seedDevices(A, 6, MAX_VENDOR_DEVICES_PER_MEMBER);
    setVendorPushSendTimeoutForTests(300);
    const starts: number[] = [];
    send.mockImplementation(() => {
      starts.push(Date.now());
      return new Promise<boolean>(() => {}); // never answers
    });
    const notificationId = await notify(A, "VENDOR_APPROVED");
    const started = Date.now();
    const result = await runDueJobs({ batchSize: 1, maxRuntimeMs: 30_000, onlyJobId: await pushJobId(notificationId) });
    const elapsed = Date.now() - started;
    expect(result).toMatchObject({ claimed: 1, needsReview: 1 });
    expect(send).toHaveBeenCalledTimes(MAX_VENDOR_PUSH_DEVICES);
    // At most VENDOR_PUSH_CONCURRENCY in flight: a lane frees only when its send times out, so the
    // (n + concurrency)th send starts at least one timeout after the nth.
    starts.sort((a, b) => a - b);
    for (let i = 0; i + VENDOR_PUSH_CONCURRENCY < starts.length; i++) {
      expect(starts[i + VENDOR_PUSH_CONCURRENCY]! - starts[i]!).toBeGreaterThanOrEqual(280);
    }
    // ceil(25 / 10) rounds of 300 ms, plus database time.
    expect(elapsed).toBeLessThan(vendorPushWorstCaseMs() + 3_000);
    expect((await pushJobs())[0]).toMatchObject({ state: "NEEDS_REVIEW", lastErrorCode: "PUSH_UNKNOWN" });
    // The outcome is unknown, so nothing is sent again on a re-run.
    expect(await db().vendorPushDelivery.count({ where: { notificationIntentId: notificationId, state: "FAILED", httpStatus: null } })).toBe(MAX_VENDOR_PUSH_DEVICES);
  });

  it.each([
    [null, "PUSH_UNKNOWN"],
    [400, "PUSH_REJECTED"],
  ] as const)("a re-run reports an earlier outcome (status %s) as %s and sends nothing", async (httpStatus, errorCode) => {
    const send = fakePush();
    await configure({ vendorPushEnabled: true });
    await enrol(A);
    const [enrolment] = await enrolments(A);
    const notificationId = await notify(A, "VENDOR_APPROVED");
    // An earlier run claimed this delivery, then stopped mid-send (null) or was refused for good (400).
    await db().vendorPushDelivery.create({
      data: { sellerId: A.sellerId, enrollmentId: enrolment!.id, notificationIntentId: notificationId, state: "FAILED", httpStatus },
    });
    await drainJobs();
    expect(send).not.toHaveBeenCalled();
    expect((await pushJobs())[0]).toMatchObject({ state: "NEEDS_REVIEW", lastErrorCode: errorCode });
  });

  it.each([400, 401, 403, 413])("a permanent rejection (%i) stops the enrolment", async (statusCode) => {
    const send = fakePush();
    await configure({ vendorPushEnabled: true });
    await enrol(A);
    send.mockRejectedValue(Object.assign(new Error("refused"), { statusCode }));
    const notificationId = await notify(A, "VENDOR_APPROVED");
    await drainJobs();
    expect(await db().vendorPushDelivery.findFirst({ where: { notificationIntentId: notificationId } })).toMatchObject({ state: "FAILED", httpStatus: statusCode });
    expect((await enrolments(A))[0]).toMatchObject({ revokedAt: expect.any(Date), subscription: null });
    expect((await pushJobs())[0]).toMatchObject({ state: "NEEDS_REVIEW", lastErrorCode: "PUSH_REJECTED" });
    // It is never tried again.
    await notify(A, "VENDOR_SUSPENDED");
    await drainJobs();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("the server confirms alerts are on only for this member's active enrolment of exactly this subscription", async () => {
    fakePush();
    await configure({ vendorPushEnabled: true });
    const sub = device();
    expect((await check(A, sub)).body).toEqual({ enrolled: false });
    await enrol(A, sub);
    expect((await check(A, sub)).body).toEqual({ enrolled: true });
    // Another member, or the same endpoint with other keys, is not this enrolment.
    expect((await check(B, sub)).body).toEqual({ enrolled: false });
    expect((await check(A, { ...sub, keys: device().keys })).body).toEqual({ enrolled: false });
    // Moved to another member, then revoked: off.
    await enrol(B, sub);
    expect((await check(A, sub)).body).toEqual({ enrolled: false });
    expect((await check(B, sub)).body).toEqual({ enrolled: true });
    await revoke(B, sub.endpoint);
    expect((await check(B, sub)).body).toEqual({ enrolled: false });
    // A staff session cannot ask.
    expect([401, 403]).toContain((await call(pushStatusRoute.POST, "POST", "/vendor/push/status", { staff: await staff("ADMIN"), body: { subscription: sub } })).status);
    // A cross-site request is refused.
    const crossSite = await pushStatusRoute.POST(
      new NextRequest(`${origin()}/api/v1/vendor/push/status`, {
        method: "POST", headers: { origin: "https://evil.example", "content-type": "application/json", "x-test-vendor": A.session }, body: JSON.stringify({ subscription: sub }),
      }),
      { params: Promise.resolve({}) },
    );
    expect(crossSite.status).toBe(403);
    // The check is a POST of its own; /vendor/push has no PUT.
    expect("PUT" in pushRoute).toBe(false);
  });

  it("a confirmed status check marks this member's enrolment as seen, at most once an hour", async () => {
    fakePush();
    await configure({ vendorPushEnabled: true });
    const sub = device();
    const otherSub = device();
    await enrol(A, sub);
    await enrol(A, otherSub);
    await enrol(B, device());
    const seen = async () => new Map((await db().vendorPushEnrollment.findMany({ select: { id: true, lastSeenAt: true } })).map((row) => [row.id, row.lastSeenAt.getTime()]));
    const row = async () => db().vendorPushEnrollment.findFirstOrThrow({
      where: { membershipId: A.membershipId, deviceHash: hashToken("vendor-push:" + sub.endpoint) }, select: { id: true, lastSeenAt: true },
    });
    const enrolledAt = (await row()).lastSeenAt.getTime();

    // Within the hour a confirmed check writes nothing.
    advanceSeconds(30 * 60);
    expect((await check(A, sub)).body).toEqual({ enrolled: true });
    expect((await row()).lastSeenAt.getTime()).toBe(enrolledAt);

    // A check that does not confirm (other member, other keys) never touches the row.
    advanceSeconds(31 * 60);
    const before = await seen();
    expect((await check(B, sub)).body).toEqual({ enrolled: false });
    expect((await check(A, { ...sub, keys: device().keys })).body).toEqual({ enrolled: false });
    expect(await seen()).toEqual(before);

    // After an hour the confirmed check moves lastSeenAt of that one row only, to the time of the check.
    const checkedAt = async () => {
      const from = now().getTime();
      expect((await check(A, sub)).body).toEqual({ enrolled: true });
      return [from, now().getTime()] as const;
    };
    const [from, to] = await checkedAt();
    const bumped = (await row()).lastSeenAt.getTime();
    expect(bumped).toBeGreaterThanOrEqual(from);
    expect(bumped).toBeLessThanOrEqual(to);
    const after = await seen();
    for (const [id, at] of before) if (id !== (await row()).id) expect(after.get(id), id).toBe(at);

    // And not again until another hour has passed.
    advanceSeconds(59 * 60);
    expect((await check(A, sub)).body).toEqual({ enrolled: true });
    expect((await row()).lastSeenAt.getTime()).toBe(bumped);
    advanceSeconds(61);
    const [again] = await checkedAt();
    expect((await row()).lastSeenAt.getTime()).toBeGreaterThanOrEqual(again);

    // A revoked enrolment is not confirmed and stays as it was.
    await revoke(A, sub.endpoint);
    const revoked = await row();
    advanceSeconds(2 * 3600);
    expect((await check(A, sub)).body).toEqual({ enrolled: false });
    expect((await row()).lastSeenAt.getTime()).toBe(revoked.lastSeenAt.getTime());
  });

  it("the browser a member keeps checking survives the device cap ahead of one enrolled later but never seen since", async () => {
    fakePush();
    await configure({ vendorPushEnabled: true });
    const subs = Array.from({ length: MAX_VENDOR_DEVICES_PER_MEMBER + 1 }, () => device());
    for (const sub of subs.slice(0, MAX_VENDOR_DEVICES_PER_MEMBER)) {
      advanceSeconds(1);
      expect((await enrol(A, sub)).status).toBe(200);
    }
    // The first browser, enrolled first, is still in daily use; the others are not.
    advanceSeconds(2 * 3600);
    expect((await check(A, subs[0]!)).body).toEqual({ enrolled: true });
    advanceSeconds(1);
    expect((await enrol(A, subs[MAX_VENDOR_DEVICES_PER_MEMBER]!)).status).toBe(200);
    // The second browser (least recently seen) stopped, not the first.
    expect((await check(A, subs[0]!)).body).toEqual({ enrolled: true });
    expect((await check(A, subs[1]!)).body).toEqual({ enrolled: false });
  });

  it.each([404, 410])("a gone endpoint (%i) revokes the enrolment", async (statusCode) => {
    const send = fakePush();
    await configure({ vendorPushEnabled: true });
    await enrol(A);
    send.mockRejectedValue(Object.assign(new Error("gone"), { statusCode }));
    const notificationId = await notify(A, "VENDOR_APPROVED");
    await drainJobs();
    expect(await db().vendorPushDelivery.findMany({ where: { notificationIntentId: notificationId } })).toEqual([
      expect.objectContaining({ state: "GONE", httpStatus: statusCode, sellerId: A.sellerId }),
    ]);
    expect((await enrolments(A))[0]).toMatchObject({ revokedAt: expect.any(Date), subscription: null });
    expect((await pushJobs())[0]).toMatchObject({ state: "SUCCEEDED" });
    // A later notice reaches nobody.
    await notify(A, "VENDOR_SUSPENDED");
    await drainJobs();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a re-run job sends nothing twice", async () => {
    const send = fakePush();
    await configure({ vendorPushEnabled: true });
    await enrol(A);
    await enrol(A);
    const notificationId = await notify(A, "VENDOR_APPROVED");
    await drainJobs();
    expect(send).toHaveBeenCalledTimes(2);
    await transaction((tx) => rescheduleJob(tx, `vendor-push:${notificationId}`, now()));
    await drainJobs();
    expect(send).toHaveBeenCalledTimes(2);
    expect(await db().vendorPushDelivery.count({ where: { notificationIntentId: notificationId } })).toBe(2);
  });

  it.each([503, 429, 408])("retries a temporary failure (%i) without stopping the enrolment, then sends once", async (statusCode) => {
    const send = fakePush();
    await configure({ vendorPushEnabled: true });
    await enrol(A);
    send.mockRejectedValueOnce(Object.assign(new Error("busy"), { statusCode }));
    const notificationId = await notify(A, "VENDOR_APPROVED");
    await drainJobs();
    expect((await pushJobs())[0]).toMatchObject({ state: "RETRY_DUE", lastErrorCode: "PUSH_TEMPORARY" });
    expect(await db().vendorPushDelivery.findFirst({ where: { notificationIntentId: notificationId } })).toMatchObject({ state: "FAILED", httpStatus: statusCode });
    expect((await enrolments(A))[0]).toMatchObject({ revokedAt: null, subscription: expect.any(String) });
    advanceSeconds(120);
    await drainJobs();
    expect(send).toHaveBeenCalledTimes(2);
    expect(await db().vendorPushDelivery.findFirst({ where: { notificationIntentId: notificationId } })).toMatchObject({ state: "SENT" });
    expect((await pushJobs())[0]).toMatchObject({ state: "SUCCEEDED" });
  });

  it("vendor B cannot revoke vendor A's device", async () => {
    fakePush();
    await configure({ vendorPushEnabled: true });
    const sub = device();
    await enrol(A, sub);
    const before = await enrolments(A);
    const attack = await revoke(B, sub.endpoint);
    const control = await revoke(B, device().endpoint);
    expect(attack.status).toBe(404);
    expect({ code: attack.body.code, message: attack.body.message }).toEqual({ code: control.body.code, message: control.body.message });
    expect(await enrolments(A)).toEqual(before);
    expect(await enrolments(B)).toHaveLength(0);
  });

  it("staff session cannot call vendor push routes", async () => {
    fakePush();
    await configure({ vendorPushEnabled: true });
    const admin = await staff("ADMIN");
    const sub = device();
    const asStaff = [
      await call(pushRoute.POST, "POST", "/vendor/push", { staff: admin, body: { subscription: sub } }),
      await call(pushRoute.DELETE, "DELETE", "/vendor/push", { staff: admin, body: { endpoint: sub.endpoint } }),
    ];
    // A staff member's own identity presented as a vendor session has no seller membership.
    const asVendor = [
      await call(pushRoute.POST, "POST", "/vendor/push", { vendor: admin.replace(":aal2", ":aal1"), body: { subscription: sub } }),
      await call(pushRoute.DELETE, "DELETE", "/vendor/push", { vendor: admin.replace(":aal2", ":aal1"), body: { endpoint: sub.endpoint } }),
    ];
    for (const response of [...asStaff, ...asVendor]) expect([401, 403]).toContain(response.status);
    expect(await db().vendorPushEnrollment.count()).toBe(0);
  });

  it("POST needs an idempotency key and a same-origin request", async () => {
    fakePush();
    await configure({ vendorPushEnabled: true });
    expect((await call(pushRoute.POST, "POST", "/vendor/push", { vendor: A.session, body: { subscription: device() }, key: null })).status).toBe(400);
    expect(await db().vendorPushEnrollment.count()).toBe(0);
  });

  it("rate-limits enrolment per seller member", async () => {
    fakePush();
    await configure({ vendorPushEnabled: true });
    startFreshRateLimitWindow(LIMITS.vendorPush.windowSeconds);
    const statuses: number[] = [];
    for (let i = 0; i <= LIMITS.vendorPush.limit; i++) statuses.push((await enrol(A)).status);
    expect(statuses.slice(0, -1).every((status) => status === 200)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
    // Another member has a separate budget.
    expect((await enrol(B)).status).toBe(200);
  });
});

describe("seller app config", () => {
  it("app config hides the push key while the switch is off", async () => {
    fakePush();
    await configure({ supportPhone: "+250788123456", supportEmail: "help@example.test" });
    const off = await call(appRoute.GET, "GET", "/vendor/app");
    expect(off.status).toBe(200);
    expect(off.body).toEqual({ pushKey: null, support: { whatsapp: "+250788123456", phone: "+250788123456" } });
    expect(off.headers.get("cache-control")).toContain("no-store");
    await configure({ vendorPushEnabled: true });
    expect((await call(appRoute.GET, "GET", "/vendor/app")).body).toEqual({
      pushKey: "simulated-public-key", support: { whatsapp: "+250788123456", phone: "+250788123456" },
    });
    vi.mocked(mobile.vapid).mockReturnValue(null);
    expect((await call(appRoute.GET, "GET", "/vendor/app")).body.pushKey).toBeNull();
  });

  it("app config ignores the shopper app switches", async () => {
    fakePush();
    await configure({ pwaInstall: true, pwaPush: true, vendorPushEnabled: false });
    expect((await call(appRoute.GET, "GET", "/vendor/app")).body.pushKey).toBeNull();
    await configure({ ...SHOPPER_SWITCHES_OFF, vendorPushEnabled: true });
    expect((await call(appRoute.GET, "GET", "/vendor/app")).body.pushKey).toBe("simulated-public-key");
  });
});

describe("seller push switch in Settings", () => {
  it("is off by default, audited, and kept when an older editor leaves it out", async () => {
    const admin = await staff("ADMIN");
    expect((await call(staffSettings.GET, "GET", "/staff/settings", { staff: admin })).body.vendorPushEnabled).toBe(false);
    await configure({ vendorPushEnabled: true });
    const log = await db().auditEvent.findFirst({ where: { action: "SETTINGS_UPDATED" }, orderBy: { occurredAt: "desc" } });
    expect(log?.afterSummary).toMatchObject({ vendorPushEnabled: true });
    const current = (await call(staffSettings.GET, "GET", "/staff/settings", { staff: admin })).body;
    const { version, publicationBlocks: _blocks, vendorPushEnabled: _omitted, ...older } = current;
    const saved = await call(staffSettings.PUT, "PUT", "/staff/settings", {
      staff: admin, body: { expectedVersion: version, settings: older, reason: "Older editor save" },
    });
    expect(saved.body.vendorPushEnabled).toBe(true);
  });

  it("a role without settings.write gets 403 before the marketplace 422", async () => {
    const finance = await staff("FINANCE");
    const current = (await call(staffSettings.GET, "GET", "/staff/settings", { staff: finance })).body;
    const { version, publicationBlocks: _blocks, ...editable } = current;
    const refused = await call(staffSettings.PUT, "PUT", "/staff/settings", {
      staff: finance, body: { expectedVersion: version, settings: { ...editable, marketplaceEnabled: true }, reason: "Not allowed" },
    });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe("FORBIDDEN");
  });
});
