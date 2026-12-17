import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-client";
import { signOutSeller, turnOffVendorAlerts, turnOnVendorAlerts, vendorAlertsState } from "@/lib/vendor-alerts";

// Seller alerts on one browser (Phase 2 M2b, Task 4 carry-over from the Task 3 review). The browser
// is stubbed: the seller worker's registration, PushManager, Notification and fetch. Synthetic keys.

const base64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const keyBytes = (seed: number) => Uint8Array.from({ length: 65 }, (_, i) => (i * 7 + seed) % 256);
const PUSH_KEY = base64url(keyBytes(1));
const OTHER_KEY = keyBytes(2);

type Permission = "default" | "granted" | "denied";
type Answer = { status: number; body?: unknown } | Error;

function fakeSubscription(key: Uint8Array, endpoint = "https://web.push.apple.com/synthetic-device") {
  return {
    endpoint,
    options: { applicationServerKey: key.slice().buffer as ArrayBuffer },
    toJSON: () => ({ endpoint, expirationTime: null, keys: { p256dh: "synthetic-p256dh", auth: "synthetic-auth" } }),
    unsubscribe: vi.fn(async () => true),
  };
}

type FakeSubscription = ReturnType<typeof fakeSubscription>;

/** Installs a browser with the seller worker registered at /vendor. Returns the stubs to inspect. */
function browser(options: {
  permission?: Permission;
  afterRequest?: Permission;
  subscription?: FakeSubscription | null;
  scope?: string;
  registered?: boolean;
  answers?: Answer[];
  support?: { serviceWorker?: boolean; pushManager?: boolean; notification?: boolean };
} = {}) {
  const state = { permission: options.permission ?? "default", subscription: options.subscription ?? null };
  const pushManager = {
    getSubscription: vi.fn(async () => state.subscription),
    subscribe: vi.fn(async ({ applicationServerKey }: { applicationServerKey: Uint8Array; userVisibleOnly?: boolean }) => {
      state.subscription = fakeSubscription(applicationServerKey, "https://web.push.apple.com/new-device");
      return state.subscription;
    }),
  };
  const registration = {
    scope: `http://localhost${options.scope ?? "/vendor"}`,
    active: {},
    installing: null,
    waiting: null,
    pushManager,
  };
  const getRegistration = vi.fn(async () => (options.registered === false ? undefined : registration));
  const notification = {
    get permission() {
      return state.permission;
    },
    requestPermission: vi.fn(async () => {
      state.permission = options.afterRequest ?? "granted";
      return state.permission;
    }),
  };
  const answers = [...(options.answers ?? [])];
  const fetch = vi.fn(async () => {
    const next = answers.shift() ?? { status: 200, body: {} };
    if (next instanceof Error) throw next;
    return new Response(next.body === undefined ? null : JSON.stringify(next.body), { status: next.status });
  });
  const support = { serviceWorker: true, pushManager: true, notification: true, ...options.support };
  const windowStub: Record<string, unknown> = {};
  if (support.pushManager) windowStub.PushManager = class {};
  if (support.notification) windowStub.Notification = notification;
  vi.stubGlobal("window", windowStub);
  vi.stubGlobal("navigator", support.serviceWorker ? { serviceWorker: { getRegistration } } : {});
  vi.stubGlobal("Notification", notification);
  vi.stubGlobal("fetch", fetch);
  return { state, pushManager, getRegistration, notification, fetch };
}

/** The method, path and JSON body of each API call made. */
function calls(fetch: ReturnType<typeof browser>["fetch"]) {
  return (fetch.mock.calls as unknown as [string, RequestInit][]).map(([url, init]) => ({
    method: init.method,
    url,
    body: init.body ? JSON.parse(String(init.body)) : undefined,
    idempotencyKey: (init.headers as Record<string, string>)["Idempotency-Key"],
  }));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("vendorAlertsState", () => {
  it("reads unsupported when the browser has no service worker, PushManager or Notification", async () => {
    for (const missing of ["serviceWorker", "pushManager", "notification"] as const) {
      const { fetch, notification } = browser({ permission: "granted", support: { [missing]: false } });
      expect(await vendorAlertsState(PUSH_KEY)).toBe("unsupported");
      expect(fetch).not.toHaveBeenCalled();
      expect(notification.requestPermission).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    }
  });

  it("reads blocked when notifications are denied, without asking or calling the server", async () => {
    const { fetch, notification } = browser({ permission: "denied" });
    expect(await vendorAlertsState(PUSH_KEY)).toBe("blocked");
    expect(notification.requestPermission).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reads off before the seller has answered the permission question, and never asks it", async () => {
    const { fetch, notification, pushManager } = browser({ permission: "default" });
    expect(await vendorAlertsState(PUSH_KEY)).toBe("off");
    expect(notification.requestPermission).not.toHaveBeenCalled();
    expect(pushManager.subscribe).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reads off when the browser holds no subscription, or one made with a replaced key", async () => {
    const none = browser({ permission: "granted", subscription: null });
    expect(await vendorAlertsState(PUSH_KEY)).toBe("off");
    expect(none.fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();

    const replaced = browser({ permission: "granted", subscription: fakeSubscription(OTHER_KEY) });
    expect(await vendorAlertsState(PUSH_KEY)).toBe("off");
    expect(replaced.fetch).not.toHaveBeenCalled();
  });

  it("ignores a registration for any scope other than /vendor", async () => {
    const { fetch, getRegistration } = browser({ permission: "granted", subscription: fakeSubscription(keyBytes(1)), scope: "/" });
    expect(await vendorAlertsState(PUSH_KEY)).toBe("off");
    expect(getRegistration).toHaveBeenCalledWith("/vendor");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reads on only when the server confirms this exact subscription", async () => {
    const confirmed = browser({ permission: "granted", subscription: fakeSubscription(keyBytes(1)), answers: [{ status: 200, body: { enrolled: true } }] });
    expect(await vendorAlertsState(PUSH_KEY)).toBe("on");
    expect(calls(confirmed.fetch)).toEqual([
      expect.objectContaining({
        method: "POST",
        url: "/api/v1/vendor/push/status",
        body: { subscription: { endpoint: "https://web.push.apple.com/synthetic-device", keys: { p256dh: "synthetic-p256dh", auth: "synthetic-auth" } } },
      }),
    ]);
    vi.unstubAllGlobals();

    browser({ permission: "granted", subscription: fakeSubscription(keyBytes(1)), answers: [{ status: 200, body: { enrolled: false } }] });
    expect(await vendorAlertsState(PUSH_KEY)).toBe("off");
  });

  it("throws when the server cannot be reached, so the caller decides what to show", async () => {
    browser({ permission: "granted", subscription: fakeSubscription(keyBytes(1)), answers: [new TypeError("Failed to fetch")] });
    await expect(vendorAlertsState(PUSH_KEY)).rejects.toMatchObject({ status: 0, code: "NETWORK" });
  });
});

describe("turnOnVendorAlerts", () => {
  it("reads unsupported without asking anything on a browser that cannot receive alerts", async () => {
    const { notification, fetch } = browser({ support: { pushManager: false } });
    expect(await turnOnVendorAlerts(PUSH_KEY)).toBe("unsupported");
    expect(notification.requestPermission).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("stops at the permission question: blocked when refused, off when dismissed", async () => {
    const refused = browser({ afterRequest: "denied" });
    expect(await turnOnVendorAlerts(PUSH_KEY)).toBe("blocked");
    expect(refused.notification.requestPermission).toHaveBeenCalledTimes(1);
    expect(refused.pushManager.subscribe).not.toHaveBeenCalled();
    expect(refused.fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();

    const dismissed = browser({ afterRequest: "default" });
    expect(await turnOnVendorAlerts(PUSH_KEY)).toBe("off");
    expect(dismissed.pushManager.subscribe).not.toHaveBeenCalled();
    expect(dismissed.fetch).not.toHaveBeenCalled();
  });

  it("subscribes with the seller push key and enrols the subscription", async () => {
    const { pushManager, fetch } = browser({ answers: [{ status: 200, body: { enrolled: true } }] });
    expect(await turnOnVendorAlerts(PUSH_KEY)).toBe("on");
    expect(pushManager.subscribe).toHaveBeenCalledTimes(1);
    const { applicationServerKey, userVisibleOnly } = pushManager.subscribe.mock.calls[0]![0];
    expect(userVisibleOnly).toBe(true);
    expect(Array.from(applicationServerKey)).toEqual(Array.from(keyBytes(1)));
    const [enrol] = calls(fetch);
    expect(enrol).toMatchObject({ method: "POST", url: "/api/v1/vendor/push", body: { subscription: { endpoint: "https://web.push.apple.com/new-device" } } });
    expect(enrol!.idempotencyKey).toMatch(/^web-/);
  });

  it("enrols a subscription the browser already holds for the same key, without subscribing again", async () => {
    const existing = fakeSubscription(keyBytes(1));
    const { pushManager, fetch } = browser({ permission: "granted", subscription: existing });
    expect(await turnOnVendorAlerts(PUSH_KEY)).toBe("on");
    expect(pushManager.subscribe).not.toHaveBeenCalled();
    expect(existing.unsubscribe).not.toHaveBeenCalled();
    expect(calls(fetch)[0]).toMatchObject({ url: "/api/v1/vendor/push", body: { subscription: { endpoint: existing.endpoint } } });
  });

  it("replaces a subscription made with a replaced key", async () => {
    const stale = fakeSubscription(OTHER_KEY, "https://web.push.apple.com/stale-device");
    const { pushManager, fetch } = browser({ permission: "granted", subscription: stale });
    expect(await turnOnVendorAlerts(PUSH_KEY)).toBe("on");
    expect(stale.unsubscribe).toHaveBeenCalledTimes(1);
    expect(pushManager.subscribe).toHaveBeenCalledTimes(1);
    expect(calls(fetch)[0]!.body).toMatchObject({ subscription: { endpoint: "https://web.push.apple.com/new-device" } });
  });

  it("throws when the seller app is not registered on this browser", async () => {
    const { fetch } = browser({ registered: false });
    await expect(turnOnVendorAlerts(PUSH_KEY)).rejects.toThrow("The seller app is not ready yet.");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("throws the server's refusal instead of reading on", async () => {
    browser({ answers: [{ status: 503, body: { code: "INTERNAL_ERROR", message: "Synthetic outage." } }] });
    const failure = await turnOnVendorAlerts(PUSH_KEY).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toMatchObject({ status: 503 });
  });
});

describe("turnOffVendorAlerts", () => {
  it("reads unsupported, or off with nothing to stop, without calling the server", async () => {
    const unsupported = browser({ support: { serviceWorker: false } });
    expect(await turnOffVendorAlerts()).toBe("unsupported");
    expect(unsupported.fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();

    const nothing = browser({ permission: "granted", subscription: null });
    expect(await turnOffVendorAlerts()).toBe("off");
    expect(nothing.fetch).not.toHaveBeenCalled();
  });

  it("stops the enrolment on the server and unsubscribes the browser", async () => {
    const subscription = fakeSubscription(keyBytes(1));
    const { fetch } = browser({ permission: "granted", subscription, answers: [{ status: 200, body: { enrolled: false } }] });
    expect(await turnOffVendorAlerts()).toBe("off");
    expect(calls(fetch)).toEqual([expect.objectContaining({ method: "DELETE", url: "/api/v1/vendor/push", body: { endpoint: subscription.endpoint } })]);
    expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("still reads off when the server refuses with 401, 403 or 404", async () => {
    for (const status of [401, 403, 404]) {
      const subscription = fakeSubscription(keyBytes(1));
      browser({ permission: "granted", subscription, answers: [{ status, body: { code: "FORBIDDEN", message: "Synthetic refusal." } }] });
      expect(await turnOffVendorAlerts()).toBe("off");
      expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
      vi.unstubAllGlobals();
    }
  });

  it("unsubscribes and then throws when the server fails or cannot be reached", async () => {
    for (const answer of [{ status: 500, body: { code: "INTERNAL_ERROR", message: "Synthetic outage." } }, new TypeError("Failed to fetch")]) {
      const subscription = fakeSubscription(keyBytes(1));
      browser({ permission: "granted", subscription, answers: [answer] });
      await expect(turnOffVendorAlerts()).rejects.toBeInstanceOf(ApiError);
      expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
      vi.unstubAllGlobals();
    }
  });
});

describe("signing out of the seller app", () => {
  it.each(["returned", "thrown"])("reports a %s failure when the local session remains", async kind => {
    const subscription = fakeSubscription(keyBytes(1));
    const { fetch } = browser({ subscription, answers: [new Error("offline")] });
    const phases: string[] = [];
    vi.stubGlobal("BroadcastChannel", class {
      postMessage(phase: string) { phases.push(phase); }
      close() {}
    });
    const signOut = vi.fn(async () => {
      if (kind === "thrown") throw new Error("offline");
      return { error: "offline" };
    });
    const ok = await signOutSeller(() => ({ signOut, getSession: async () => ({ data: { session: {} } }) }), "global");
    expect(ok).toBe(false);
    expect(calls(fetch)[0]).toMatchObject({ method: "DELETE", body: { endpoint: subscription.endpoint } });
    expect(subscription.unsubscribe).toHaveBeenCalledBefore(signOut);
    expect(signOut).toHaveBeenCalledWith({ scope: "global" });
    expect(phases).toEqual(["starting", "failed"]);
  });

  it("still unsubscribes when the registration lookup outlasts the 2 second abort but ends inside 3 seconds", async () => {
    vi.useFakeTimers();
    try {
      const subscription = fakeSubscription(keyBytes(1));
      const { fetch, getRegistration } = browser({ subscription });
      const lookup = getRegistration.getMockImplementation()!;
      getRegistration.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(lookup()), 2500)));
      const signOut = vi.fn(async () => ({ error: null }));
      const result = signOutSeller(() => ({ signOut }), "local");
      await vi.advanceTimersByTimeAsync(3100);
      expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
      // The abort already fired, so no request goes out; the push service retires the server row.
      expect(fetch).not.toHaveBeenCalled();
      expect(signOut).toHaveBeenCalledWith({ scope: "local" });
      expect(await result).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds both a stalled deletion and a stalled browser unsubscribe", async () => {
    vi.useFakeTimers();
    try {
      const subscription = fakeSubscription(keyBytes(1));
      subscription.unsubscribe.mockImplementation(() => new Promise(() => {}));
      const { fetch } = browser({ subscription });
      fetch.mockImplementation(() => new Promise(() => {}));
      const signOut = vi.fn(async () => ({ error: null }));
      const result = signOutSeller(() => ({ signOut }), "local");
      await vi.advanceTimersByTimeAsync(3100);
      expect(subscription.unsubscribe).toHaveBeenCalledBefore(signOut);
      expect(signOut).toHaveBeenCalledWith({ scope: "local" });
      expect(await result).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
