import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  assertVercelPushTargetSafe,
  resolveHostedMigrateTarget,
} from "../../scripts/lib/ops-target";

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
    expect(() => resolveHostedMigrateTarget(old)).toThrow();
    expect(
      resolveHostedMigrateTarget({ ...old, legacyProdStagingFile: true })
        .target,
    ).toBe("PRODUCTION");
    expect(() =>
      resolveHostedMigrateTarget({
        envFilePath: prod.envFilePath,
        confirm: "STAGING",
      }),
    ).toThrow();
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
    { ...staging, appOrigin: prod.appOrigin },
    { ...staging, confirm: prod.confirm },
    { ...staging, appEnv: prod.appEnv },
    { ...prod, confirm: undefined },
    { ...prod, confirm: staging.confirm },
    { ...prod, appOrigin: staging.appOrigin },
    { ...prod, envFilePath: staging.envFilePath },
    { ...prod, appEnv: undefined },
    { ...staging, appOrigin: undefined },
  ])("rejects mismatched or missing settings %#", (input) => {
    expect(() => assertVercelPushTargetSafe(input)).toThrow();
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
    ).toThrow();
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
