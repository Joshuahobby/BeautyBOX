// Copies the app's settings from a local settings file into the linked Vercel project
// (DR-044). Values go from the file to the Vercel CLI through standard input: they are never
// printed or passed as arguments. Owner/migration credentials are never sent.
//   vercel login            (the founder, once)
//   vercel link             (once, in this folder: choose the BeautyBOX project)
//   npx tsx -- scripts/ops/vercel-env-push.ts --env-file .env.staging.local --target production --confirm STAGING [--dry-run]
// Then redeploy: settings apply only to new deployments.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { parseOpsArgs, readOpsSettings, opsFailure, assertDatabaseUrlNotOwner, OpsError, resolveHostedMigrateTarget, assertVercelPushTargetSafe, PRIVATE_DB_KEYS } from "../lib/ops-target";
import { envNames, envValue } from "../lib/env-file";

/** What the deployed app reads. Anything else in the file stays on this machine. */
const APP_SETTINGS = [
  "APP_ENV",
  "APP_ORIGIN",
  "DATABASE_URL",
  "DATABASE_POOL_MAX",
  "DATABASE_SSL",
  "DATABASE_SSL_CA",
  "DATA_ENCRYPTION_KEY",
  "TOKEN_HASH_SECRET",
  "WORKER_SECRET",
  "PAYMENT_PROVIDER",
  "PAWAPAY_MODE",
  "PAWAPAY_API_TOKEN",
  "PAWAPAY_SIGNING_PRIVATE_KEY",
  "PAWAPAY_SIGNING_KEY_ID",
  "ROUTING_PROVIDER",
  "GOOGLE_ROUTES_API_KEY",
  "GOOGLE_PLACES_API_KEY",
  "GOOGLE_TWO_WHEELER_COVERAGE_APPROVED",
  "NEXT_PUBLIC_GOOGLE_MAPS_EMBED_KEY",
  "SMS_PROVIDER",
  "EMAIL_PROVIDER",
  "RESEND_API_KEY",
  "EMAIL_FROM",
  "EMAIL_REPLY_TO",
  "DEMO_CATALOG_VISIBLE",
  "BAG_DROP_DISABLED",
  "STAFF_AUTH_PROVIDER",
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
  "SUPABASE_SECRET_KEY",
  "MEDIA_STORAGE",
  "NEXT_PUBLIC_MEDIA_BASE_URL",
  "SUPABASE_PRIVATE_MEDIA_BUCKET",
  "SUPABASE_PUBLIC_MEDIA_BUCKET",
  // Phase 2 M1 vendor onboarding: the bot check, the identity-document flattener and its buckets.
  "TURNSTILE_PROVIDER",
  "NEXT_PUBLIC_TURNSTILE_SITE_KEY",
  "TURNSTILE_SECRET_KEY",
  "PDF_FLATTENER_PROVIDER",
  "PDF_FLATTENER_URL",
  "PDF_FLATTENER_SECRET",
  "SUPABASE_KYC_QUARANTINE_BUCKET",
  "SUPABASE_KYC_REVIEWED_BUCKET",
  // Phase 2 M2b seller Google sign-in switch (DR-162): a plain on/off setting, not a secret.
  "VENDOR_GOOGLE_SIGN_IN",
  // Phase 2 M4a shopper Google sign-in switch (DR-199): a plain on/off setting, not a secret.
  "SHOPPER_GOOGLE_SIGN_IN",
  "SITE_GATE",
  "SITE_ACCESS_CODE_HASH",
  "HOLDING_HOSTS",
  "LAUNCH_LIST",
  "LAUNCH_LIST_CONTACT_EMAIL",
  "VAPID_PUBLIC_KEY",
  "VAPID_PRIVATE_KEY",
  "VAPID_SUBJECT",
] as const;

/** Stored as Vercel "Secret" values (not readable back in the dashboard or CLI). */
const SECRETS = new Set([
  "RESEND_API_KEY",
  "DATABASE_URL",
  "DATA_ENCRYPTION_KEY",
  "TOKEN_HASH_SECRET",
  "WORKER_SECRET",
  "PAWAPAY_API_TOKEN",
  "PAWAPAY_SIGNING_PRIVATE_KEY",
  "GOOGLE_ROUTES_API_KEY",
  "GOOGLE_PLACES_API_KEY",
  "SUPABASE_SECRET_KEY",
  "SITE_ACCESS_CODE_HASH",
  "VAPID_PRIVATE_KEY",
  "TURNSTILE_SECRET_KEY",
  "PDF_FLATTENER_SECRET",
]);

/** Never leave this machine: the database owner, the raw runtime password, local-only switches. */
const NEVER = new Set([...PRIVATE_DB_KEYS, "PAWAPAY_BASE_URL", "NEXT_DIST_DIR", "NODE_ENV"]);

function vercel(args: string[], input?: string) {
  return spawnSync(process.platform === "win32" ? "vercel.cmd" : "vercel", args, { input, encoding: "utf8", shell: process.platform === "win32" });
}

function main() {
  const { values } = parseOpsArgs({
    options: {
      "env-file": { type: "string" },
      confirm: { type: "string" },
      "legacy-prod-staging-file": { type: "boolean" },
      target: { type: "string" },
      "dry-run": { type: "boolean" },
    },
  });
  const options = {
    envFilePath: values["env-file"],
    confirm: values.confirm,
    legacyProdStagingFile: values["legacy-prod-staging-file"],
  };
  const { defaultEnvFile } = resolveHostedMigrateTarget(options);
  const file = readOpsSettings(defaultEnvFile);
  const target = values.target ?? "production";
  if (!["production", "preview", "development"].includes(target)) throw new OpsError("--target must be production, preview or development");
  const dryRun = values["dry-run"];
  assertVercelPushTargetSafe({
    dryRun,
    ...options,
    envFilePath: defaultEnvFile,
    appEnv: envValue(file, "APP_ENV"),
    appOrigin: envValue(file, "APP_ORIGIN"),
    keysPresent: APP_SETTINGS,
  });
  assertDatabaseUrlNotOwner(envValue(file, "DATABASE_URL"), [
    envValue(file, "PRODUCTION_OWNER_DATABASE_URL"),
    envValue(file, "STAGING_OWNER_DATABASE_URL"),
    envValue(file, "MIGRATION_DATABASE_URL"),
  ]);
  if (!dryRun && !fs.existsSync(".vercel/project.json")) throw new OpsError("this folder is not linked to a Vercel project: run `vercel link` first");
  for (const name of NEVER) if ((APP_SETTINGS as readonly string[]).includes(name)) throw new OpsError(`${name} must never be sent`);

  const sent: string[] = [];
  const skipped: string[] = [];
  for (const name of APP_SETTINGS) {
    const value = envValue(file, name);
    if (!value) {
      skipped.push(name);
      continue;
    }
    const described = `${name} (${value.length} chars${SECRETS.has(name) ? ", secret" : ""})`;
    if (dryRun) {
      sent.push(described);
      continue;
    }
    // --force replaces an existing value; the value itself only ever travels on standard input.
    const result = vercel(["env", "add", name, "--environment", target, "--force", "--yes", SECRETS.has(name) ? "--sensitive" : "--no-sensitive"], value);
    if (result.error) throw result.error;
    if (result.status !== 0) throw new OpsError(`could not set ${name}`);
    sent.push(described);
  }
  console.log(`[vercel-env] ${dryRun ? "would set" : "set"} for ${target}: ${sent.join(", ")}`);
  if (skipped.length > 0) console.log(`[vercel-env] not in the file, so not sent: ${skipped.join(", ")}`);
  // A misspelt or newly added setting must not be dropped without a word. Names only.
  const unknown = envNames(file).filter((name) => !(APP_SETTINGS as readonly string[]).includes(name) && !NEVER.has(name));
  if (unknown.length > 0) console.log(`[vercel-env] WARNING: in the file but this script does not know them, so not sent: ${unknown.join(", ")}`);
  if (!dryRun) console.log("[vercel-env] redeploy for the new settings to take effect.");
}

try {
  main();
} catch (error) {
  console.error("[vercel-env]", opsFailure(error));
  process.exit(1);
}
