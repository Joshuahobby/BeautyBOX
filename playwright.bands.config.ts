import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

const server = base.webServer;
if (!server || Array.isArray(server)) {
  throw new Error("Expected one local test server");
}

// Real local distance-band quotes, no Google or live payment providers.
export default defineConfig({
  ...base,
  testMatch: [
    "checkout-location-picker.spec.ts",
    "checkout-bands.spec.ts",
    "about-story.spec.ts",
  ],
  metadata: { bandsPricing: true },
  webServer: {
    ...server,
    env: {
      ...server!.env,
      ROUTING_PROVIDER: "bands",
      GOOGLE_PLACES_API_KEY: "",
    },
  },
});
