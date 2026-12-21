import { existsSync } from "node:fs";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { readEnvFile } from "./env-file";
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
    dryRun?: boolean;
    keysPresent: readonly string[];
  },
): void {
  const { target } = resolveHostedMigrateTarget(input);
  if (target === "PRODUCTION" && input.confirm !== target) {
    throw new OpsError("Production pushes require --confirm PRODUCTION");
  }
  if (target === "STAGING" && !input.dryRun && input.confirm !== target) {
    throw new OpsError("Staging pushes require --confirm STAGING");
  }
  assertAppTarget(target, input.appEnv, input.appOrigin);
  if (input.keysPresent.some((key) => PRIVATE_DB_KEYS.includes(key))) {
    throw new OpsError(
      "Owner, migration and raw database credentials cannot be pushed to Vercel",
    );
  }
}

export function assertDatabaseProfile(
  target: OpsEnvTarget,
  environment?: string,
) {
  if (environment !== target)
    throw new OpsError("Database deployment profile does not match " + target);
}

export function assertDatabaseUrlNotOwner(
  databaseUrl: string | undefined,
  owners: readonly (string | undefined)[],
) {
  if (!databaseUrl) return;
  const value = databaseUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new OpsError("Invalid DATABASE_URL");
  }
  const candidates = [
    decodeURIComponent(parsed.username),
    ...parsed.searchParams.getAll("user").map((user) => user.trim()),
  ];
  if (
    owners.some((owner) => owner?.trim() === value) ||
    candidates.some((name) => /^postgres(?:\.|$)/i.test(name))
  ) {
    throw new OpsError("DATABASE_URL must use a runtime role");
  }
}

export function readOpsSettings(path: string) {
  if (!existsSync(path))
    throw new OpsError("settings file not found: " + win32.basename(path));
  return readEnvFile(path);
}

export function parseOpsArgs<const T extends ParseArgsOptionsConfig>({
  options,
}: {
  options: T;
}) {
  const args = process.argv.slice(2);
  for (const arg of args) {
    const name = arg.split("=", 1)[0]!;
    if (name.startsWith("-") && !Object.hasOwn(options, name.slice(2))) {
      // Never echo positional arguments or inline values.
      throw new OpsError(
        /^--?[a-zA-Z][\w-]*$/.test(name)
          ? "unknown option: " + name
          : "unknown option",
      );
    }
  }
  try {
    return parseArgs({ args, options });
  } catch {
    throw new OpsError("invalid arguments");
  }
}

export function hasNonTransactionalSql(sql: string): boolean {
  let out = "";
  let i = 0;
  const len = sql.length;
  const isIdentChar = (ch: string | undefined) =>
    ch !== undefined && /[A-Za-z0-9_$]/.test(ch);

  while (i < len) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    // Single-line comment: -- ... \n (or EOF)
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") i += 1;
      out += " ";
      continue;
    }

    // Nested block comment: /* ... */
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      out += " ";
      continue;
    }

    // Escape string literal: E'...' / e'...'
    if ((ch === "E" || ch === "e") && next === "'" && !isIdentChar(sql[i - 1])) {
      i += 2;
      while (i < len) {
        const cur = sql[i]!;
        if (cur === "\\") {
          i += 2;
        } else if (cur === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          i += 1;
        }
      }
      out += " ";
      continue;
    }

    // Single-quoted string literal: '...'
    if (ch === "'") {
      i += 1;
      while (i < len) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          i += 1;
        }
      }
      out += " ";
      continue;
    }

    // Dollar-quoted literal: $tag$...$tag$ or $$...$$
    if (ch === "$" && !isIdentChar(sql[i - 1])) {
      const match = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (match) {
        const tag = match[0];
        const end = sql.indexOf(tag, i + tag.length);
        i = end === -1 ? len : end + tag.length;
        out += " ";
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return /\bCONCURRENTLY\b|\bVACUUM\b/i.test(out);
}

export function opsFailure(error: unknown): string {
  if (error instanceof OpsError) return error.message;
  const code =
    error && typeof error === "object" && "code" in error
      ? error.code
      : undefined;
  return typeof code === "string" && /^[A-Z0-9_]{3,30}$/.test(code)
    ? "failed (" + code + ")"
    : "failed";
}
