import { defineConfig } from "@playwright/test";
import base from "./playwright.bands.config";
const server = base.webServer;
if (!server || Array.isArray(server))
  throw new Error("Expected one local test server");

// Deliberately invalid synthetic signing configuration: no provider request is possible.
export default defineConfig({
  ...base,
  testMatch: "checkout-payment-isolation.spec.ts",
  metadata: { paymentIsolation: true },
  webServer: {
    ...server,
    env: {
      ...server.env,
      PAYMENT_PROVIDER: "pawapay",
      PAWAPAY_MODE: "sandbox",
      PAWAPAY_API_TOKEN: "synthetic-token-not-used",
      PAWAPAY_SIGNING_KEY_ID: "synthetic-key-id",
      PAWAPAY_SIGNING_PRIVATE_KEY: "synthetic-malformed-private-key",
    },
  },
});
