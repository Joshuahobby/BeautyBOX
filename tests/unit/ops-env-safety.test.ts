import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  assertAppTarget,
  assertDatabaseProfile,
  assertDatabaseUrlNotOwner,
  hasNonTransactionalSql,
  opsFailure,
  assertVercelPushTargetSafe,
  resolveHostedMigrateTarget,
} from "../../scripts/lib/ops-target";
import { envNames, envValue } from "../../scripts/lib/env-file";

// Many tests here start an ops script in a child process through tsx/cli: a new Node process and a cold
// TypeScript compile each time, which can pass the 5 s default under full parallel load. This file gets
// its own limit; the global one stays as it is (M2c fix wave, C).
vi.setConfig({ testTimeout: 30_000 });

const staging = {
  envFilePath: ".env.staging.local",
  appEnv: "staging",
  appOrigin: "https://staging.beautyboxmarket.com",
  confirm: "STAGING",
  keysPresent: [],
};
const prod = {
  ...staging,
  envFilePath: ".env.prod.local",
  appEnv: "production",
  appOrigin: "https://beautyboxmarket.com",
  confirm: "PRODUCTION",
};

describe("hosted migrations", () => {
  it("prefers production credentials and keeps staging isolated", () => {
    expect(
      resolveHostedMigrateTarget({ envFilePath: prod.envFilePath }),
    ).toEqual({
      target: "PRODUCTION",
      defaultEnvFile: prod.envFilePath,
      ownerUrlKeys: [
        "PRODUCTION_OWNER_DATABASE_URL",
        "STAGING_OWNER_DATABASE_URL",
      ],
    });
    const isolated = resolveHostedMigrateTarget({
      envFilePath: staging.envFilePath,
    });
    expect(isolated.target).toBe("STAGING");
    expect(isolated.ownerUrlKeys).toEqual(["STAGING_OWNER_DATABASE_URL"]);
    expect(resolveHostedMigrateTarget({})).toEqual(isolated);
  });

  it("requires explicit legacy mode for production in the old staging file", () => {
    const old = {
      envFilePath: "C:\\repo\\.ENV.STAGING.LOCAL",
      confirm: "PRODUCTION",
    };
    expect(() => resolveHostedMigrateTarget(old)).toThrow(
      /--confirm must match the settings file target STAGING/,
    );
    expect(
      resolveHostedMigrateTarget({ ...old, legacyProdStagingFile: true })
        .target,
    ).toBe("PRODUCTION");
    expect(() =>
      resolveHostedMigrateTarget({
        envFilePath: prod.envFilePath,
        confirm: "STAGING",
      }),
    ).toThrow(/--confirm must match the settings file target PRODUCTION/);
  });
});

describe("Vercel settings", () => {
  it("accepts both matching profiles independently of the project's production slot", () => {
    assertVercelPushTargetSafe(staging);
    assertVercelPushTargetSafe(prod);
    assertVercelPushTargetSafe({
      ...prod,
      envFilePath: staging.envFilePath,
      legacyProdStagingFile: true,
    });
  });

  it.each([
    [
      { ...staging, appOrigin: prod.appOrigin },
      /APP_ENV and APP_ORIGIN must match STAGING/,
    ],
    [
      { ...staging, confirm: prod.confirm },
      /--confirm must match the settings file target STAGING/,
    ],
    [
      { ...staging, appEnv: prod.appEnv },
      /APP_ENV and APP_ORIGIN must match STAGING/,
    ],
    [{ ...prod, confirm: undefined }, /require --confirm PRODUCTION/],
    [
      { ...prod, confirm: undefined, dryRun: true },
      /require --confirm PRODUCTION/,
    ],
    [{ ...staging, confirm: undefined }, /require --confirm STAGING/],
    [
      { ...prod, confirm: staging.confirm },
      /--confirm must match the settings file target PRODUCTION/,
    ],
    [
      { ...prod, appOrigin: staging.appOrigin },
      /APP_ENV and APP_ORIGIN must match PRODUCTION/,
    ],
    [
      { ...prod, envFilePath: staging.envFilePath },
      /--confirm must match the settings file target STAGING/,
    ],
    [
      { ...prod, appEnv: undefined },
      /APP_ENV and APP_ORIGIN must match PRODUCTION/,
    ],
    [
      { ...staging, appOrigin: undefined },
      /APP_ENV and APP_ORIGIN must match STAGING/,
    ],
  ] as const)("rejects mismatched or missing settings %#", (input, reason) => {
    expect(() => assertVercelPushTargetSafe(input)).toThrow(reason);
  });

  it.each([
    "PRODUCTION_OWNER_DATABASE_URL",
    "STAGING_OWNER_DATABASE_URL",
    "MIGRATION_DATABASE_URL",
    "PRODUCTION_RUNTIME_DB_PASSWORD",
    "STAGING_RUNTIME_DB_PASSWORD",
  ])("blocks %s", (key) => {
    expect(() =>
      assertVercelPushTargetSafe({
        ...prod,
        keysPresent: ["DATABASE_URL", key],
      }),
    ).toThrow(/raw database credentials cannot be pushed/);
  });
});

it.each([
  ".env",
  ".env.local",
  ".env.production",
  ".env.production.local",
  ".env.development",
  ".env.development.local",
  ".env.test",
  ".env.test.local",
  "./.env.production.local",
  "C:\\repo\\.env.production.local",
  ".ENV.PRODUCTION.LOCAL",
  "./configs/.EnV.Test",
  "C:\\repo\\.eNv.Development.Local",
])("rejects Next.js file %s before considering overrides", (envFilePath) => {
  for (const legacyProdStagingFile of [false, true]) {
    const input = { ...prod, envFilePath, legacyProdStagingFile };
    expect(() => resolveHostedMigrateTarget(input)).toThrow(/Next\.js/);
    expect(() => assertVercelPushTargetSafe(input)).toThrow(/Next\.js/);
  }
});

it.each([
  "hosted:migrate",
  "staging:env-push",
  "prod:migrate",
  "staging:migrate",
  "prod:env-push",
])(
  "%s leaves --env-file for the script to validate before any file access",
  (name) => {
    const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
    const [, ...args] = scripts[name].split(" ");
    // Replace any preset path so even a broken launcher only sees a nonexistent fixture.
    const path = "./missing-ops-fixture/.ENV.PRODUCTION.LOCAL";
    if (args.includes("--env-file"))
      args[args.indexOf("--env-file") + 1] = path;
    else args.push("--env-file", path);
    const result = spawnSync(
      process.execPath,
      [
        createRequire(import.meta.url).resolve("tsx/cli"),
        ...args,
        "--confirm",
        "PRODUCTION",
        "--legacy-prod-staging-file",
      ],
      { encoding: "utf8" },
    );
    expect(result.stdout + result.stderr).toContain(
      "Next.js automatically loads",
    );
    expect(result.status).toBe(1);
  },
);

it("limits legacy mode to the staging file", () => {
  const options = { ...prod, legacyProdStagingFile: true };
  expect(() => resolveHostedMigrateTarget(options)).toThrow(
    /legacy-prod-staging-file requires .env.staging.local/,
  );
  expect(() => assertVercelPushTargetSafe(options)).toThrow(
    /legacy-prod-staging-file requires .env.staging.local/,
  );
});

it("checks the application and database independently before migrating", () => {
  assertAppTarget("STAGING", staging.appEnv, staging.appOrigin);
  assertDatabaseProfile("PRODUCTION", "PRODUCTION");
  expect(() =>
    assertAppTarget("STAGING", staging.appEnv, prod.appOrigin),
  ).toThrow(/APP_ENV and APP_ORIGIN must match STAGING/);
  expect(() => assertDatabaseProfile("STAGING", "PRODUCTION")).toThrow(
    /deployment profile does not match STAGING/,
  );
  expect(() => assertDatabaseProfile("PRODUCTION", undefined)).toThrow(
    /deployment profile does not match PRODUCTION/,
  );
});

const owner = "postgres://admin:owner-marker@example.invalid/db";
it.each([
  owner,
  "postgres://POSTGRES@example.invalid/db",
  "postgres://Postgres.ref@example.invalid/db",
  "postgres://%70ostgres@example.invalid/db",
])("rejects owner credentials %#", (url) => {
  expect(() => assertDatabaseUrlNotOwner(" " + url, [owner + " "])).toThrow(
    /^DATABASE_URL must use a runtime role$/,
  );
});

it("only reports short diagnostic codes", () => {
  for (const code of ["28P01", "42P01", "ETIMEDOUT", "ECONNREFUSED"]) {
    expect(opsFailure({ code, message: owner })).toBe("failed (" + code + ")");
  }
  for (const code of [owner, "X".repeat(31), 123, undefined]) {
    expect(opsFailure({ code, message: owner })).toBe("failed");
  }
});

function offline(script: string, args: string[], settings?: string) {
  const cwd = mkdtempSync(join(tmpdir(), "bb-ops-"));
  try {
    if (settings) writeFileSync(join(cwd, staging.envFilePath), settings);
    // No Vercel project link or executable in the fixture, even on regression.
    const result = spawnSync(
      process.execPath,
      [
        createRequire(import.meta.url).resolve("tsx/cli"),
        "--",
        resolve("scripts/ops", script + ".ts"),
        ...args,
      ],
      { cwd, encoding: "utf8", env: { ...process.env, PATH: cwd } },
    );
    const output = result.stdout + result.stderr;
    expect(output).not.toMatch(
      /owner-marker|runtime-marker|OWNER_DATABASE_URL|MIGRATION_DATABASE_URL|example\.invalid/,
    );
    return { status: result.status, output };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

it.each(["hosted-migrate", "vercel-env-push"])(
  "reports safe argument and file errors for %s",
  (script) => {
    const flags = script === "vercel-env-push" ? ["--dry-run"] : [];
    expect(offline(script, [...flags, "--aply=owner-marker"])).toEqual({
      status: 1,
      output: expect.stringContaining("unknown option: --aply"),
    });
    expect(offline(script, flags)).toEqual({
      status: 1,
      output: expect.stringContaining(
        "settings file not found: .env.staging.local",
      ),
    });
  },
);

const settings = [
  "APP_ENV=staging",
  "APP_ORIGIN=" + staging.appOrigin,
  "STAGING_OWNER_DATABASE_URL=" + owner,
].join("\n");
it("allows an unconfirmed staging preview only", () => {
  const file =
    settings +
    "\nDATABASE_URL=postgres://runtime:runtime-marker@example.invalid/db";
  expect(offline("vercel-env-push", [], file)).toEqual({
    status: 1,
    output: expect.stringContaining("require --confirm STAGING"),
  });
  expect(offline("vercel-env-push", ["--dry-run"], file)).toEqual({
    status: 0,
    output: expect.stringMatching(/would set .*DATABASE_URL/),
  });
});

it.each([
  "PRODUCTION_OWNER_DATABASE_URL",
  "STAGING_OWNER_DATABASE_URL",
  "MIGRATION_DATABASE_URL",
])("refuses a runtime copy of %s before preview", (key) => {
  const file =
    settings.replace("STAGING_OWNER_DATABASE_URL", key) +
    "\nDATABASE_URL=" +
    owner;
  expect(offline("vercel-env-push", ["--dry-run"], file)).toEqual({
    status: 1,
    output: expect.stringContaining("DATABASE_URL must use a runtime role"),
  });
});

it.each(["postgres", "postgres.projref"])(
  "refuses query-param ?user=%s in DATABASE_URL before preview",
  (userParam) => {
    const queryUrl = `postgres://runtime:secret@example.invalid/db?user=${userParam}`;
    expect(() => assertDatabaseUrlNotOwner(queryUrl, [])).toThrow(
      /DATABASE_URL must use a runtime role/,
    );
    const file = settings + "\nDATABASE_URL=" + queryUrl;
    expect(offline("vercel-env-push", ["--dry-run"], file)).toEqual({
      status: 1,
      output: expect.stringContaining("DATABASE_URL must use a runtime role"),
    });
  },
);

it("refuses mismatched APP_ORIGIN before connecting in hosted-migrate", () => {
  const mismatched = [
    "APP_ENV=staging",
    "APP_ORIGIN=" + prod.appOrigin,
    "STAGING_OWNER_DATABASE_URL=" + owner,
  ].join("\n");
  expect(offline("hosted-migrate", [], mismatched)).toEqual({
    status: 1,
    output: expect.stringContaining("APP_ENV and APP_ORIGIN must match STAGING"),
  });
});

it("keeps .env.prod.example safe for serverEnv pre-push validation", () => {
  const text = readFileSync(resolve(".env.prod.example"), "utf8");
  expect(text).toContain("SUPABASE_PRIVATE_MEDIA_BUCKET=private-media");
  expect(text).toContain("SUPABASE_PUBLIC_MEDIA_BUCKET=product-photos");
  expect(text).not.toMatch(/^EMAIL_FROM=\s*$/m);
  expect(text).not.toMatch(/^SUPABASE_(PRIVATE|PUBLIC)_BUCKET=/m);
});

const runtimeUrl = "DATABASE_URL=postgres://runtime:runtime-marker@example.invalid/db";
const vendorSettings = {
  TURNSTILE_PROVIDER: "cloudflare",
  NEXT_PUBLIC_TURNSTILE_SITE_KEY: "site-marker-public",
  TURNSTILE_SECRET_KEY: "turnstile-marker-secret",
  PDF_FLATTENER_PROVIDER: "http",
  PDF_FLATTENER_URL: "https://flattener-marker.invalid/render",
  PDF_FLATTENER_SECRET: "flattener-marker-secret",
  SUPABASE_KYC_QUARANTINE_BUCKET: "quarantine-marker",
  SUPABASE_KYC_REVIEWED_BUCKET: "reviewed-marker",
};

it("pushes the eight vendor onboarding settings without printing a value", () => {
  const file = [
    settings,
    runtimeUrl,
    ...Object.entries(vendorSettings).map(([name, value]) => `${name}=${value}`),
  ].join("\n");
  const { status, output } = offline("vercel-env-push", ["--dry-run"], file);
  expect(status).toBe(0);
  const wouldSet = output.split("\n").find((line) => line.includes("would set")) ?? "";
  const secret = ["TURNSTILE_SECRET_KEY", "PDF_FLATTENER_SECRET"];
  for (const [name, value] of Object.entries(vendorSettings)) {
    const marked = secret.includes(name) ? ", secret" : "";
    expect(wouldSet).toContain(`${name} (${value.length} chars${marked})`);
    expect(output).not.toContain(value);
  }
  expect(output).not.toContain("does not know");
});

it.each(["VENDOR_GOOGLE_SIGN_IN", "SHOPPER_GOOGLE_SIGN_IN"])("pushes the Google sign-in switch %s as a plain setting, not a secret", (name) => {
  const file = [settings, runtimeUrl, `${name}=on`].join("\n");
  const { status, output } = offline("vercel-env-push", ["--dry-run"], file);
  expect(status).toBe(0);
  const wouldSet = output.split("\n").find((line) => line.includes("would set")) ?? "";
  expect(wouldSet).toContain(`${name} (2 chars)`);
  expect(wouldSet).not.toContain(`${name} (2 chars, secret)`);
  expect(output).not.toContain("does not know");
});

it("names, without their values, settings it does not know and therefore does not send", () => {
  const file = [
    settings,
    runtimeUrl,
    "TURNSTILE_SECRET=typo-marker-value",
    "OPENROUTER_API_KEY=unmapped-marker-value",
    "PRODUCTION_RUNTIME_DB_PASSWORD=password-marker-value",
    "# COMMENTED_OUT=comment-marker-value",
  ].join("\n");
  const { status, output } = offline("vercel-env-push", ["--dry-run"], file);
  expect(status).toBe(0);
  const warning = output.split("\n").find((line) => line.includes("does not know")) ?? "";
  expect(warning).toContain("so not sent: TURNSTILE_SECRET, OPENROUTER_API_KEY");
  // Credentials that are deliberately kept on this machine are not reported as unknown.
  expect(warning).not.toContain("RUNTIME_DB_PASSWORD");
  expect(warning).not.toContain("COMMENTED_OUT");
  expect(output).not.toMatch(/marker-value/);
});

describe("settings the env push does not know", () => {
  const file = {
    path: ".env.test",
    lines: ["# note=1", "APP_ENV=production", "resend_api_key=secret-value", "export TURNSTILE_SECRET_KEY=other-value", "Mixed_Case = x", "not a setting"],
  };

  it("are all named, in any case and with export, and never with their values", () => {
    expect(envNames(file)).toEqual(["APP_ENV", "resend_api_key", "export TURNSTILE_SECRET_KEY", "Mixed_Case"]);
    expect(envNames(file).join(" ")).not.toMatch(/secret-value|other-value/);
    // Reading a known setting is unchanged: a lower-case or exported line does not set it.
    expect(envValue(file, "TURNSTILE_SECRET_KEY")).toBeUndefined();
  });
});

describe("hasNonTransactionalSql", () => {
  it("detects real CONCURRENTLY and VACUUM statements", () => {
    expect(hasNonTransactionalSql("CREATE UNIQUE INDEX CONCURRENTLY idx ON commerce.orders (id);")).toBe(true);
    expect(hasNonTransactionalSql("DROP INDEX CONCURRENTLY idx;")).toBe(true);
    expect(hasNonTransactionalSql("VACUUM ANALYZE commerce.orders;")).toBe(true);
  });

  it("ignores CONCURRENTLY and VACUUM inside comments and literals", () => {
    expect(hasNonTransactionalSql("-- No CONCURRENTLY; safe in a transaction\nSELECT 1;")).toBe(false);
    expect(hasNonTransactionalSql("/* outer /* VACUUM */ CONCURRENTLY */ SELECT 1;")).toBe(false);
    expect(hasNonTransactionalSql("SELECT 'VACUUM';")).toBe(false);
    expect(hasNonTransactionalSql("SELECT E'don\\'t CONCURRENTLY';")).toBe(false);
    expect(hasNonTransactionalSql("DO $$ BEGIN -- CONCURRENTLY\n RETURN; END $$;")).toBe(false);
  });

  it("accepts both M3a migration files", () => {
    const core = readFileSync(
      resolve("prisma/migrations/20261221000000_phase2_m3a_financial_core/migration.sql"),
      "utf8",
    );
    const backfill = readFileSync(
      resolve("prisma/migrations/20261221000100_phase2_m3a_slice_backfill/migration.sql"),
      "utf8",
    );
    expect(hasNonTransactionalSql(core)).toBe(false);
    expect(hasNonTransactionalSql(backfill)).toBe(false);
  });
});
