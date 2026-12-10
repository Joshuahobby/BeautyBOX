// Node module-customization hooks for the offline Neza evaluation CLI (plan task 7).
//
// Run under `tsx --conditions=react-server`, they swap the database-facing seams of the
// production turn pipeline for the frozen synthetic ones in offline-shelf.ts and
// offline-seams.ts, WITHOUT editing any production file:
//
//   catalog.ts   imported by neza/match.ts   -> real module + frozen readShelfSnapshot
//   claims.ts    imported by neza/match.ts   -> real module + the shelf's claim evidence
//   help.ts      imported by neza/resolve.ts -> real module + scenario-driven answerTopics
//   metrics.ts   imported by neza/resolve.ts -> counting stub (never reaches a database)
//
// Every other module, including match.ts, help.ts, turn.ts and resolve.ts, is the real one.
// tsx rewrites "@/..." aliases to file URLs before a hook sees them, so the targets are
// matched by their resolved path as well as by the alias. The vitest suite does the same
// swap with vi.mock; see tests/unit/neza-evaluation.test.ts.

const shelfUrl = new URL("./offline-shelf.ts", import.meta.url).href;
const seamsUrl = new URL("./offline-seams.ts", import.meta.url).href;
const MARK = "?neza-offline=";

/** [kind, importing file, ways the import may be spelled] */
const SWAPS = [
  [
    "catalog",
    "/src/modules/neza/match.ts",
    ["@/modules/catalog/catalog", "/src/modules/catalog/catalog.ts"],
  ],
  [
    "claims",
    "/src/modules/neza/match.ts",
    ["@/content/neza/claims", "/src/content/neza/claims.ts"],
  ],
  [
    "help",
    "/src/modules/neza/resolve.ts",
    ["./help", "./help.ts", "/src/modules/neza/help.ts"],
  ],
  [
    "metrics",
    "/src/modules/neza/resolve.ts",
    ["./metrics", "./metrics.ts", "/src/modules/neza/metrics.ts"],
  ],
];

export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL ?? "";
  for (const [kind, importer, spellings] of SWAPS) {
    if (!parent.endsWith(importer)) continue;
    if (
      !spellings.some(
        (s) => specifier === s || (s.startsWith("/") && specifier.endsWith(s)),
      )
    )
      continue;
    // The stub for "metrics" does not import the real module, which need not exist yet.
    const url =
      kind === "metrics"
        ? new URL("./metrics.ts", parent).href
        : (await nextResolve(specifier, context)).url;
    return {
      url: `${url}${MARK}${kind}`,
      format: "module",
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  const at = url.indexOf(MARK);
  if (at < 0) return nextLoad(url, context);
  const real = JSON.stringify(url.slice(0, at));
  const kind = url.slice(at + MARK.length);
  const source = {
    catalog: `export * from ${real};\nexport { offlineReadShelfSnapshot as readShelfSnapshot } from ${JSON.stringify(shelfUrl)};\n`,
    claims: `export * from ${real};\nexport { offlineClaimEvidence as CLAIM_EVIDENCE } from ${JSON.stringify(shelfUrl)};\n`,
    help: `export * from ${real};\nexport { answerTopics } from ${JSON.stringify(seamsUrl)};\n`,
    metrics: `export { recordMetric } from ${JSON.stringify(seamsUrl)};\n`,
  }[kind];
  if (source === undefined) throw new Error(`Unknown offline seam: ${kind}`);
  return { format: "module", source, shortCircuit: true };
}
