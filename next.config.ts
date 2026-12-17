import type { NextConfig } from "next";
import {
  PHASE_DEVELOPMENT_SERVER,
  PHASE_PRODUCTION_BUILD,
} from "next/constants";
import { buildPwa } from "./scripts/pwa-build";

// Security headers applied to every response. The Content-Security-Policy with a
// per-request nonce is set in src/proxy.ts; these are the static companions.
const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), payment=(), geolocation=(self)",
  },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
];

// Public source provenance, not a credential. This lets a staging review confirm
// the actual deployed Git revision without relying on a cached screenshot.
const deployedRevision = process.env.VERCEL_GIT_COMMIT_SHA;
if (deployedRevision && /^[a-f0-9]{40}$/i.test(deployedRevision)) {
  securityHeaders.push({
    key: "X-BeautyBOX-Revision",
    value: deployedRevision,
  });
}

const nextConfig: NextConfig = {
  // Browser tests run their own server against the test database in a separate build dir.
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
  reactStrictMode: true,
  poweredByHeader: false,
  serverExternalPackages: ["@prisma/client", "@prisma/adapter-pg", "pg"],
  turbopack: {
    rules: {
      // Imported films become hashed files under /_next/static/media, like images: cached for
      // good, and reachable on every host because the access wall passes /_next/ (DR-044).
      "*.mp4": { type: "asset" },
      "*.webm": { type: "asset" },
    },
  },
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      {
        source: "/shop-worker.js",
        headers: [
          {
            key: "Cache-Control",
            value: "no-cache, no-store, must-revalidate",
          },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
      {
        // The seller app's own worker (scope /vendor), isolated from the shopper worker above.
        source: "/vendor/sw.js",
        headers: [
          {
            key: "Cache-Control",
            value: "no-cache, no-store, must-revalidate",
          },
          { key: "Service-Worker-Allowed", value: "/vendor" },
          {
            key: "Content-Type",
            value: "application/javascript; charset=utf-8",
          },
        ],
      },
      {
        // The proxy (and its per-request CSP) skips /api. Route handlers return JSON, but an
        // unknown /api path still renders the HTML 404 page, so give those a deny-all policy.
        source: "/api/:path*",
        headers: [
          {
            key: "Content-Security-Policy",
            value:
              "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
          },
        ],
      },
      {
        // Private order access: never leak the URL fragment holder via referrer, never index.
        source: "/order-access",
        headers: [
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
          { key: "Cache-Control", value: "private, no-store" },
        ],
      },
      {
        source: "/orders/:path*",
        headers: [
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
        ],
      },
    ];
  },
};

export default function config(phase: string) {
  if (phase === PHASE_DEVELOPMENT_SERVER || phase === PHASE_PRODUCTION_BUILD)
    buildPwa();
  return nextConfig;
}
