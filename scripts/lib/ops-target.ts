import { win32 } from "node:path";

// Only these operator-facing messages may be logged. Provider errors can contain credentials.
export class OpsError extends Error {}

export type OpsEnvTarget = "PRODUCTION" | "STAGING";

type TargetOptions = {
  envFilePath?: string;
  confirm?: string;
  legacyProdStagingFile?: boolean;
};

const prodFile = ".env.prod.local";
const stagingFile = ".env.staging.local";

export function resolveHostedMigrateTarget(opts: TargetOptions): {
  target: OpsEnvTarget;
  defaultEnvFile: string;
  ownerUrlKeys: readonly string[];
} {
  const defaultEnvFile = opts.envFilePath ?? stagingFile;
  const name = win32.basename(defaultEnvFile).toLowerCase();
  if (/^\.env(?:\.(?:production|development|test))?(?:\.local)?$/.test(name)) {
    throw new OpsError(
      "Next.js automatically loads this filename. Use .env.prod.local or .env.staging.local.",
    );
  }
  if (name !== prodFile && name !== stagingFile) {
    throw new OpsError("Expected .env.prod.local or .env.staging.local.");
  }
  if (opts.legacyProdStagingFile && name !== stagingFile) {
    throw new OpsError(
      "--legacy-prod-staging-file requires .env.staging.local",
    );
  }
  const target =
    name === prodFile || opts.legacyProdStagingFile ? "PRODUCTION" : "STAGING";
  if (opts.confirm !== undefined && opts.confirm !== target) {
    throw new OpsError(
      "--confirm must match the settings file target " + target,
    );
  }
  return {
    target,
    defaultEnvFile,
    ownerUrlKeys:
      target === "PRODUCTION"
        ? ["PRODUCTION_OWNER_DATABASE_URL", "STAGING_OWNER_DATABASE_URL"]
        : ["STAGING_OWNER_DATABASE_URL"],
  };
}

export function assertAppTarget(
  target: OpsEnvTarget,
  appEnv?: string,
  appOrigin?: string,
) {
  const expectedOrigin =
    target === "PRODUCTION"
      ? "https://beautyboxmarket.com"
      : "https://staging.beautyboxmarket.com";
  if (appEnv !== target.toLowerCase() || appOrigin !== expectedOrigin) {
    throw new OpsError("APP_ENV and APP_ORIGIN must match " + target);
  }
}

export const PRIVATE_DB_KEYS = [
  "PRODUCTION_OWNER_DATABASE_URL",
  "STAGING_OWNER_DATABASE_URL",
  "MIGRATION_DATABASE_URL",
  "PRODUCTION_RUNTIME_DB_PASSWORD",
  "STAGING_RUNTIME_DB_PASSWORD",
];

export function assertVercelPushTargetSafe(
  input: TargetOptions & {
    envFilePath: string;
    appEnv?: string;
    appOrigin?: string;
    keysPresent: readonly string[];
  },
): void {
  const { target } = resolveHostedMigrateTarget(input);
  if (target === "PRODUCTION" && input.confirm !== target) {
    throw new OpsError("Production pushes require --confirm PRODUCTION");
  }
  assertAppTarget(target, input.appEnv, input.appOrigin);
  if (input.keysPresent.some((key) => PRIVATE_DB_KEYS.includes(key))) {
    throw new OpsError(
      "Owner, migration and raw database credentials cannot be pushed to Vercel",
    );
  }
}
