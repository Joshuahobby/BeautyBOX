import fs from "node:fs";
import { createECDH } from "node:crypto";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

// Browser tests drive the real application against the TEST database with the fake
// payment/routing adapters. They never touch the dev database or any external service.
const testEnv: Record<string, string> = {};
const envFile = path.resolve(import.meta.dirname, ".env.test");
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const i = line.indexOf("=");
    if (i > 0 && !line.startsWith("#"))
      testEnv[line.slice(0, i)] = line.slice(i + 1);
  }
}

// Throwaway, in-memory test identity. The TEST push transport never contacts
// a provider and browser tests substitute a synthetic PushManager.
const testPair = createECDH("prime256v1");
testPair.generateKeys();

// The port the app is served on (default 3100). Another port lets a run start its own build when
// 3100 is taken; the app's APP_ORIGIN follows it and specs read the origin from baseURL.
const port = Number(process.env.E2E_PORT ?? 3100);
const origin = `http://localhost:${port}`;

export default defineConfig({
  testDir: "tests/e2e",
  globalSetup: "./tests/e2e/global-setup.ts",
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 30_000 },
  retries: 0,
  reporter: [
    ["list"],
    ["html", { open: "never", outputFolder: "playwright-report" }],
  ],
  use: {
    baseURL: origin,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? {
          launchOptions: {
            executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
          },
        }
      : {}),
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    // A production build: realistic, no on-demand compilation, and it doubles as the clean-build check.
    command: `"${process.execPath}" node_modules/next/dist/bin/next build && "${process.execPath}" node_modules/next/dist/bin/next start --port ${port}`,
    // Readiness probe on a page that needs no shop data: the database is seeded only after
    // the server is up (global setup), so a previously failed seed must not block startup.
    url: `${origin}/staff/sign-in`,
    timeout: 900_000,
    reuseExistingServer: true,
    env: {
      ...testEnv,
      APP_ORIGIN: origin,
      DATABASE_SSL: "off",
      // Keep synthetic shop logos and identity documents local even if Next loads hosted storage defaults.
      MEDIA_STORAGE: "local",
      // Nothing is sent: the fake adapter writes to devsim.email_messages, where the vendor
      // onboarding spec reads the e-mailed step-up code (the default is "disabled").
      EMAIL_PROVIDER: "fake",
      // No reviewed Seller Agreement is published yet, so a real server refuses applications. The
      // onboarding journey publishes a synthetic one; the server accepts it only when APP_ENV=test.
      SELLER_AGREEMENT_TEST_FILE: "tests/fixtures/seller-agreement.synthetic.json",
      VAPID_SUBJECT: "mailto:synthetic@example.test",
      VAPID_PUBLIC_KEY: testPair.getPublicKey().toString("base64url"),
      VAPID_PRIVATE_KEY: testPair.getPrivateKey().toString("base64url"),
      GOOGLE_ROUTES_API_KEY: "",
      GOOGLE_PLACES_API_KEY: "",
      GOOGLE_TWO_WHEELER_COVERAGE_APPROVED: "false",
      NEXT_PUBLIC_GOOGLE_MAPS_EMBED_KEY: "test-browser-key",
      NEXT_DIST_DIR: ".next-e2e",
      NEXT_TELEMETRY_DISABLED: "1",
    },
  },
});
