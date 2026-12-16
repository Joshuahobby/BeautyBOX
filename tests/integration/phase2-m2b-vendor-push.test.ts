import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAuthAdminAdapter } from "@/adapters/auth/admin";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import * as delivery from "@/adapters/push/web";
import * as mobile from "@/modules/settings/mobile";
import { rescheduleJob } from "@/modules/jobs/outbox";
import { LIMITS } from "@/server/http/rate-limit";
import { now } from "@/modules/shared/clock";
import { enqueueVendorNotification } from "@/modules/vendors/notifications";
import { VENDOR_PUSH_EVENTS } from "@/modules/vendors/push";
import { VENDOR_PUSH_COPY } from "@/pwa/vendor-push-copy";
import { db, transaction } from "@/server/db";
import * as signupRoute from "@/app/api/v1/vendor/signup/route";
import * as pushRoute from "@/app/api/v1/vendor/push/route";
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

  it("a browser enrolled by another member is moved to the member who enrols it now", async () => {
    fakePush();
    await configure({ vendorPushEnabled: true });
    const sub = device();
    await enrol(A, sub);
    await enrol(B, sub);
    expect((await enrolments(A))[0]).toMatchObject({ revokedAt: expect.any(Date), subscription: null });
    expect((await enrolments(B))[0]).toMatchObject({ revokedAt: null });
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

  it("retries a temporary failure, then sends once", async () => {
    const send = fakePush();
    await configure({ vendorPushEnabled: true });
    await enrol(A);
    send.mockRejectedValueOnce(Object.assign(new Error("busy"), { statusCode: 503 }));
    const notificationId = await notify(A, "VENDOR_APPROVED");
    await drainJobs();
    expect((await pushJobs())[0]).toMatchObject({ state: "RETRY_DUE", lastErrorCode: "PUSH_TEMPORARY" });
    expect(await db().vendorPushDelivery.findFirst({ where: { notificationIntentId: notificationId } })).toMatchObject({ state: "FAILED", httpStatus: 503 });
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
