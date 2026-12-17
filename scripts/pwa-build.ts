import { buildSync } from "esbuild";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

export const bundle = (entry: string, define: Record<string, string> = {}) =>
  buildSync({
    entryPoints: [entry],
    bundle: true,
    format: "iife",
    write: false,
    target: "es2022",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"', ...define },
  }).outputFiles[0]!.contents;

// Keep the Next production bundler unchanged. A warm launch needs no React or RSC cache.
export function buildPwa() {
  const js = bundle("src/pwa/offline.ts");
  const css = readFileSync("src/pwa/offline.css");
  const hash = createHash("sha256")
    .update(process.env.VERCEL_GIT_COMMIT_SHA ?? "local")
    .update(js)
    .update(css)
    .update(readFileSync("src/app/icon.svg"))
    .digest("hex")
    .slice(0, 16);
  const base = "public/pwa/offline-" + hash;
  writeFileSync(base + ".js", js);
  writeFileSync(base + ".css", css);
  writeFileSync(
    "public/shop-worker.js",
    bundle("src/pwa/worker.ts", { __SHELL__: JSON.stringify(hash) }),
  );
  buildVendorPwa();
}

// The seller app (scope /vendor) has its own worker and offline screen, with no shopper names.
function buildVendorPwa() {
  const js = bundle("src/pwa/vendor-offline.ts");
  const css = readFileSync("src/pwa/vendor-offline.css");
  const hash = createHash("sha256")
    .update(process.env.VERCEL_GIT_COMMIT_SHA ?? "local")
    .update("vendor")
    .update(js)
    .update(css)
    .update(readFileSync("src/pwa/vendor-policy.ts"))
    .digest("hex")
    .slice(0, 16);
  const base = "public/pwa/vendor-offline-" + hash;
  writeFileSync(base + ".js", js);
  writeFileSync(base + ".css", css);
  mkdirSync("public/vendor", { recursive: true });
  writeFileSync(
    "public/vendor/sw.js",
    bundle("src/pwa/vendor-worker.ts", { __VENDOR_SHELL__: JSON.stringify(hash) }),
  );
}
