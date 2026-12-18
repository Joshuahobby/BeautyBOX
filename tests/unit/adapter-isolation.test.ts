import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// Each test imports the adapter registry again after vi.resetModules(), so it sees its own environment.
// The first import transforms the whole adapter graph, which can pass the 5 s default under full
// parallel load: it happens once here, with its own limit, and the tests reuse the transformed modules.
// The global limit stays as it is (M2c fix wave, C).
vi.setConfig({ testTimeout: 20_000 });
beforeAll(async () => {
  await import("@/adapters/registry");
}, 60_000);

const saved = { ...process.env };
afterEach(() => {
  for (const key of Object.keys(process.env))
    if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  vi.restoreAllMocks();
  vi.resetModules();
});

async function misconfiguredPayments() {
  vi.resetModules();
  Object.assign(process.env, {
    APP_ENV: "local",
    APP_ORIGIN: "https://shop.example",
    DATABASE_URL: "postgresql://bb_app@localhost:54329/beautybox_test",
    DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    TOKEN_HASH_SECRET: "t".repeat(40),
    WORKER_SECRET: "w".repeat(40),
    PAYMENT_PROVIDER: "pawapay",
    PAWAPAY_MODE: "sandbox",
    PAWAPAY_API_TOKEN: "synthetic-token-not-used",
    PAWAPAY_SIGNING_KEY_ID: "synthetic-key-id",
    PAWAPAY_SIGNING_PRIVATE_KEY: "synthetic-malformed-private-key",
    ROUTING_PROVIDER: "bands",
    SMS_PROVIDER: "disabled",
    EMAIL_PROVIDER: "disabled",
    MEDIA_STORAGE: "local",
    SITE_GATE: "off",
    HOLDING_HOSTS: "",
  });
  return import("@/adapters/registry");
}

describe("adapter isolation", () => {
  it("calculates distance bands without parsing an unrelated payment signing key", async () => {
    const registry = await misconfiguredPayments();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const routing = registry.routingAdapter();
    expect(routing.provider).toBe("BANDS");
    expect(
      await routing.route(
        { lat: -1.968846, lng: 30.102513 },
        { lat: -1.9745, lng: 30.1042 },
      ),
    ).toMatchObject({ kind: "OK" });
    expect(registry.routingAdapter()).toBe(routing);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it("keeps unrelated e-mail, SMS, media and place construction independent", async () => {
    const registry = await misconfiguredPayments();
    expect(registry.emailAdapter()).toBe(registry.emailAdapter());
    expect(registry.smsAdapter()).toBe(registry.smsAdapter());
    expect(registry.mediaStorage()).toBe(registry.mediaStorage());
    expect(registry.placesAdapter()).toBe(registry.placesAdapter());
    expect(() => registry.paymentAdapter()).toThrow();
  });

  it("retains healthy adapter caching and explicit test overrides", async () => {
    const registry = await misconfiguredPayments();
    process.env.PAYMENT_PROVIDER = "fake";
    const { resetServerEnvForTests } = await import("@/server/env");
    resetServerEnvForTests();
    const payment = registry.paymentAdapter();
    expect(payment.provider).toBe("FAKE");
    expect(registry.paymentAdapter()).toBe(payment);
    const routing = registry.routingAdapter();
    const override = {
      provider: "BANDS" as const,
      route: async () => ({ kind: "NO_ROUTE" as const }),
    };
    registry.setAdaptersForTests({ routing: override });
    expect(registry.routingAdapter()).toBe(override);
    registry.setAdaptersForTests({});
    expect(registry.routingAdapter()).toBe(routing);
  });
});
