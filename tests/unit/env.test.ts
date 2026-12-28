import { afterEach, describe, expect, it } from "vitest";
import { publicSecretProblems } from "@/server/env";
import { resetServerEnvForTests, serverEnv } from "@/server/env";

const saved = { ...process.env };
afterEach(() => {
  for (const k of Object.keys(process.env))
    if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  resetServerEnvForTests();
});

function configure(values: Record<string, string>) {
  Object.assign(process.env, {
    APP_ENV: "local",
    APP_ORIGIN: "https://shop.example",
    DATABASE_URL: "postgres://bb_app@localhost:54329/beautybox_test",
    DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    TOKEN_HASH_SECRET: "t".repeat(40),
    WORKER_SECRET: "w".repeat(40),
    PAYMENT_PROVIDER: "fake",
    ROUTING_PROVIDER: "fake",
    SMS_PROVIDER: "disabled",
    ...values,
  });
  resetServerEnvForTests();
}

it("keeps the bag by default and lets a deployment disable it", () => {
  configure({});
  delete process.env.BAG_DROP_DISABLED;
  expect(serverEnv().BAG_DROP_DISABLED).toBe(false);
  configure({ BAG_DROP_DISABLED: "true" });
  expect(serverEnv().BAG_DROP_DISABLED).toBe(true);
});

const problems = () => {
  try {
    serverEnv();
    return "";
  } catch (error) {
    return String((error as Error).message);
  }
};

// A NEXT_PUBLIC_ variable is built into browser code wherever it is referenced, so the
// server refuses to start if one holds a secret (found while checking the dev setup).
describe("secrets never use the NEXT_PUBLIC_ prefix", () => {
  const jwt = (payload: object) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;

  it("accepts the public Supabase settings and server-only secrets", () => {
    expect(
      publicSecretProblems({
        NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_abc123",
        NEXT_PUBLIC_LEGACY_ANON: jwt({ role: "anon" }),
        SUPABASE_SECRET_KEY: "sb_secret_abc123",
        WORKER_SECRET: "x".repeat(40),
      }),
    ).toEqual([]);
  });

  it("refuses a secret-looking name, a secret-format value or a service-role key under NEXT_PUBLIC_", () => {
    const problems = publicSecretProblems({
      NEXT_PUBLIC_SUPABASE_SECRET_KEY: "anything",
      NEXT_PUBLIC_KEY: "sb_secret_abc123",
      NEXT_PUBLIC_OLD_KEY: jwt({ role: "service_role" }),
      NEXT_PUBLIC_DB_PASSWORD: "pw",
    });
    expect(problems).toHaveLength(4);
    expect(problems.join(" ")).not.toContain("sb_secret_abc123");
    expect(problems.join(" ")).not.toContain("service_role");
  });
});

describe("routing provider selection", () => {
  it("accepts bands without any Google key, locally", () => {
    configure({ ROUTING_PROVIDER: "bands" });
    expect(problems()).toBe("");
    expect(serverEnv().ROUTING_PROVIDER).toBe("bands");
  });

  it("accepts bands in production with no Google key (no billing account needed)", () => {
    configure({
      APP_ENV: "production",
      APP_ORIGIN: "https://beautyboxmarket.com",
      ROUTING_PROVIDER: "bands",
      PAYMENT_PROVIDER: "pawapay",
      PAWAPAY_MODE: "production",
      PAWAPAY_API_TOKEN: "token",
      DATABASE_URL: "postgresql://bb_app@localhost:54329/beautybox_test",
      DATABASE_SSL: "verify",
      DATABASE_SSL_CA: "fake-ca",
      MEDIA_STORAGE: "supabase",
      NEXT_PUBLIC_SUPABASE_URL: "https://ref.supabase.co",
      SUPABASE_SECRET_KEY: "sb_secret_x",
    });
    expect(problems()).toBe("");
  });

  it("still requires a Google key when the provider is google", () => {
    configure({ ROUTING_PROVIDER: "google" });
    expect(problems()).toMatch(/GOOGLE_ROUTES_API_KEY: required/);
    expect(problems()).not.toContain("key");
    configure({ ROUTING_PROVIDER: "google", GOOGLE_ROUTES_API_KEY: "k" });
    expect(problems()).toBe("");
  });

  it("still rejects fake routing in production", () => {
    configure({ APP_ENV: "production", ROUTING_PROVIDER: "fake", APP_ORIGIN: "https://beautyboxmarket.com" });
    expect(problems()).toMatch(/fake routing is forbidden in production/);
  });
});

describe("synthetic Seller Agreement", () => {
  it("is only ever accepted by a test run", () => {
    configure({ SELLER_AGREEMENT_TEST_FILE: "tests/fixtures/seller-agreement.synthetic.json" });
    expect(problems()).toContain("SELLER_AGREEMENT_TEST_FILE: a synthetic agreement is only allowed when APP_ENV=test");
    configure({ APP_ENV: "test", SELLER_AGREEMENT_TEST_FILE: "tests/fixtures/seller-agreement.synthetic.json" });
    expect(problems()).toBe("");
  });
});
