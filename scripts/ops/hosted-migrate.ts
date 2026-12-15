// npm run prod:migrate or npm run staging:migrate checks pending migrations.
// Add --apply --confirm PRODUCTION or --apply --confirm STAGING for the matching profile.
// The old live staging file requires --legacy-prod-staging-file even for read-only checks.
//
// Use this instead of `npm run staging:bootstrap` for a database that already serves the shop.
// It changes nothing but the migrations themselves: no roles, passwords, deployment profile,
// settings or data. Safety checks, all before anything is written:
//  - TLS is verified against DATABASE_SSL_CA; without the certificate it stops.
//  - Every migration the database has recorded must exist locally with the same checksum, and
//    none may be unfinished. So a branch that is behind `main`, an edited migration or a
//    half-applied one stops the run.
//  - --apply needs --confirm with the database's own deployment profile (for example
//    PRODUCTION), so it cannot be pointed at the wrong database by accident.
//  - A migration that cannot run inside a transaction (CREATE INDEX CONCURRENTLY, VACUUM) stops
//    the run.
// Each migration runs in its own transaction, the way `prisma migrate deploy` records it (a
// `_prisma_migrations` row with the file's SHA-256 checksum, then `finished_at`), with a
// 5-second lock timeout and a 60-second statement timeout. A failure rolls that migration back
// completely and stops. The owner login goes through the pooler on port 6543, because the
// session pooler on port 5432 refuses it from the operator's machine (13 December 2026).
// Output is names, counts and yes/no only: never a secret.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { parseArgs } from "node:util";
import { OpsError, resolveHostedMigrateTarget, assertAppTarget } from "../lib/ops-target";
import { envValue, readEnvFile } from "../lib/env-file";

const MIGRATIONS = path.resolve("prisma", "migrations");

function say(message: string) {
  console.log(`[hosted-migrate] ${message}`);
}

function localMigrations() {
  return fs
    .readdirSync(MIGRATIONS, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(MIGRATIONS, d.name, "migration.sql")))
    .map((d) => {
      const bytes = fs.readFileSync(path.join(MIGRATIONS, d.name, "migration.sql"));
      return { name: d.name, sql: bytes.toString("utf8"), checksum: createHash("sha256").update(bytes).digest("hex") };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function main() {
  const { values } = parseArgs({
    options: {
      "env-file": { type: "string" },
      confirm: { type: "string" },
      "legacy-prod-staging-file": { type: "boolean" },
      apply: { type: "boolean" },
    },
  });
  const options = {
    envFilePath: values["env-file"],
    confirm: values.confirm,
    legacyProdStagingFile: values["legacy-prod-staging-file"],
  };
  const resolved = resolveHostedMigrateTarget(options);
  const file = readEnvFile(resolved.defaultEnvFile);
  assertAppTarget(resolved.target, envValue(file, "APP_ENV"), envValue(file, "APP_ORIGIN"));
  const owner = resolved.ownerUrlKeys.map((key) => envValue(file, key)).find(Boolean);
  const ca = envValue(file, "DATABASE_SSL_CA");
  if (!owner) throw new OpsError("Owner database URL is missing from the settings file");
  if (!ca) throw new OpsError("DATABASE_SSL_CA is missing: the database certificate must be verified");
  const url = new URL(owner);
  if (!url.hostname.endsWith(".pooler.supabase.com")) throw new OpsError("Owner database URL must be the Supabase pooler URL");
  if (!url.password) throw new OpsError("Owner database URL has no password");
  url.port = "6543";
  url.search = "";

  const client = new pg.Client({
    connectionString: url.toString(),
    ssl: { rejectUnauthorized: true, ca: ca.replace(/\\n/g, "\n") },
    connectionTimeoutMillis: 20_000,
  });
  await client.connect();
  try {
    const profile = await client.query<{ environment: string }>("SELECT environment FROM commerce.deployment_profile WHERE id = 1");
    const environment = profile.rows[0]?.environment ?? "UNKNOWN";
    if (environment !== resolved.target) throw new OpsError("Database deployment profile does not match " + resolved.target);
    say("deployment profile " + environment);

    const recorded = await client.query<{ migration_name: string; checksum: string; finished_at: Date | null; rolled_back_at: Date | null }>(
      "SELECT migration_name, checksum, finished_at, rolled_back_at FROM public._prisma_migrations ORDER BY migration_name",
    );
    const local = localMigrations();
    const byName = new Map(local.map((m) => [m.name, m]));
    const problems: string[] = [];
    for (const row of recorded.rows) {
      if (row.rolled_back_at) continue;
      const mine = byName.get(row.migration_name);
      if (!mine) problems.push(`${row.migration_name} is on the database but not in this checkout (update the branch from main)`);
      else if (mine.checksum !== row.checksum) problems.push(`${row.migration_name} differs from the applied version (a migration must never be edited)`);
      if (!row.finished_at) problems.push(`${row.migration_name} started but never finished: resolve it by hand first`);
    }
    if (problems.length) {
      for (const p of problems) say(`STOP: ${p}`);
      process.exitCode = 1;
      return;
    }
    const applied = new Set(recorded.rows.filter((r) => r.finished_at && !r.rolled_back_at).map((r) => r.migration_name));
    const pending = local.filter((m) => !applied.has(m.name));
    say(`${applied.size} applied; ${pending.length} pending${pending.length ? ": " + pending.map((m) => m.name).join(", ") : ""}`);
    const unsafe = pending.filter((m) => /\bCONCURRENTLY\b|\bVACUUM\b/i.test(m.sql));
    if (unsafe.length) {
      say(`STOP: cannot run inside a transaction: ${unsafe.map((m) => m.name).join(", ")}. Apply those by hand.`);
      process.exitCode = 1;
      return;
    }
    if (!pending.length) return;
    if (!values.apply) {
      say("read-only run: nothing changed. To apply, add --apply --confirm " + environment);
      return;
    }
    if (values.confirm !== environment) {
      say(`STOP: --confirm must name this database's profile (${environment})`);
      process.exitCode = 1;
      return;
    }
    for (const m of pending) {
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL lock_timeout = '5s'");
        await client.query("SET LOCAL statement_timeout = '60s'");
        const id = randomUUID();
        await client.query(
          "INSERT INTO public._prisma_migrations (id, checksum, migration_name, started_at, applied_steps_count) VALUES ($1, $2, $3, now(), 0)",
          [id, m.checksum, m.name],
        );
        await client.query(m.sql);
        await client.query("UPDATE public._prisma_migrations SET finished_at = now(), applied_steps_count = 1 WHERE id = $1", [id]);
        await client.query("COMMIT");
        say(`applied ${m.name}`);
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        const code = (error as { code?: string }).code ?? "UNKNOWN";
        say(`STOP: ${m.name} failed (database code ${code}) and was rolled back completely; nothing after it ran`);
        process.exitCode = 1;
        return;
      }
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  // pg errors can contain the connection string: print only a code or a fixed message.
  say("failed: " + (error instanceof OpsError ? error.message : "check arguments, settings file and database connection"));
  process.exit(1);
});
