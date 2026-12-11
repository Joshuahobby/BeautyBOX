// Neza interpreter trial runner (plan task 7, second half; DR-110).
//
//   npx tsx --conditions=react-server scripts/evidence/neza-trial.ts --provider openrouter|nim --list-models
//   npx tsx --conditions=react-server scripts/evidence/neza-trial.ts --provider openrouter|nim --model <id>
//
// Sends each of the 80 SYNTHETIC test requests (40 EN/FR pairs in
// tests/fixtures/neza/paired-requests.json) to a hosted model through the production
// chat-completions adapter, once each, and records what came back. No shopper data, no
// database and no storefront are involved. Score the output offline with:
//
//   npx tsx --conditions=react-server scripts/evidence/neza-evaluate.ts --interpretations <run>/interpretations.json
//
// Spending: the founder capped the trial at USD 5 (DR-110). Only free tiers are used, so
// the runner refuses any OpenRouter model without the ":free" suffix. NVIDIA's API catalog
// trial is free. Nothing here can create a charge.
//
// One dispatch per request: a request that reached the model is never sent again, even if
// the reply was unusable. A rate-limit refusal (HTTP 429) is a request the provider did not
// process; the runner stops there, and a later run resumes with the unsent requests.
//
// Output goes to .neza-trial/ (git-ignored), never test-results/, which Playwright clears.
//
// The API key comes only from OPENROUTER_API_KEY or NVIDIA_API_KEY and is never printed.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chatInterpreter } from "../../src/adapters/neza/chat-interpreter";
import { interpretationSchema, type Criteria, type Locale } from "../../src/modules/neza/turn";

type Provider = "openrouter" | "nim";
const PROVIDERS: Record<Provider, { baseUrl: string; keyVar: string; paceMs: number }> = {
  // OpenRouter free models: about 20 requests a minute and 50 a day without credits.
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", keyVar: "OPENROUTER_API_KEY", paceMs: 3_500 },
  // NVIDIA API catalog trial: about 40 requests a minute.
  nim: { baseUrl: "https://integrate.api.nvidia.com/v1", keyVar: "NVIDIA_API_KEY", paceMs: 1_700 },
};
const LOCALES: Locale[] = ["en", "fr"];
const TIMEOUT_MS = 30_000;
const MAX_OUTPUT_TOKENS = 1_024;

type Pair = { id: string } & Record<Locale, { text: string; priorCriteria: Criteria }>;
type CallRecord = {
  caseId: string;
  locale: Locale;
  outcome: "OK" | "INVALID_OUTPUT" | "NO_JSON" | "TIMEOUT" | "HTTP_ERROR" | "NETWORK_ERROR" | "RATE_LIMITED";
  httpStatus?: number;
  latencyMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  at: string;
};

function arg(argv: string[], name: string): string | undefined {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
}

function readJson<T>(file: string, fallback: T): T {
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as T) : fallback;
}

async function listModels(provider: Provider, key: string) {
  const res = await fetch(PROVIDERS[provider].baseUrl + "/models", {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Model list failed with HTTP ${res.status}.`);
  const body = (await res.json()) as { data: { id: string; context_length?: number }[] };
  const ids = body.data
    .map((m) => m.id)
    .filter((id) => provider !== "openrouter" || id.endsWith(":free"))
    .sort();
  console.log(ids.join("\n"));
}

async function main(argv: string[]): Promise<number> {
  const provider = arg(argv, "--provider") as Provider | undefined;
  if (!provider || !(provider in PROVIDERS)) {
    console.error("Usage: --provider openrouter|nim (--list-models | --model <id>) [--out <dir>] [--json-mode off] [--limit <n>]");
    return 2;
  }
  const { baseUrl, keyVar, paceMs } = PROVIDERS[provider];
  const key = process.env[keyVar];
  if (!key) {
    console.error(`${keyVar} is not set.`);
    return 2;
  }
  if (argv.includes("--list-models")) {
    await listModels(provider, key);
    return 0;
  }
  const model = arg(argv, "--model");
  if (!model) {
    console.error("--model is required.");
    return 2;
  }
  if (provider === "openrouter" && !model.endsWith(":free"))
    throw new Error("Refusing a paid OpenRouter model: the trial uses free models only (DR-110).");

  const root = path.resolve(arg(argv, "--out") ?? ".neza-trial");
  const runDir = path.join(root, `${provider}__${model.replace(/[^a-zA-Z0-9.-]+/g, "_")}`);
  fs.mkdirSync(runDir, { recursive: true });
  const interpretationsFile = path.join(runDir, "interpretations.json");
  const callsFile = path.join(runDir, "calls.json");
  const interpretations = readJson<Record<string, Partial<Record<Locale, unknown>>>>(interpretationsFile, {});
  const calls = readJson<CallRecord[]>(callsFile, []);
  const save = () => {
    fs.writeFileSync(interpretationsFile, JSON.stringify(interpretations, null, 2) + "\n");
    fs.writeFileSync(callsFile, JSON.stringify(calls, null, 2) + "\n");
  };
  const dispatched = new Set(calls.filter((c) => c.outcome !== "RATE_LIMITED").map((c) => `${c.caseId}:${c.locale}`));

  const fixture = JSON.parse(
    fs.readFileSync(path.resolve("tests/fixtures/neza/paired-requests.json"), "utf8"),
  ) as { pairs: Pair[] };
  const interpret = chatInterpreter({
    baseUrl, apiKey: key, model, maxOutputTokens: MAX_OUTPUT_TOKENS, jsonMode: arg(argv, "--json-mode") !== "off",
  });

  const limit = Number(arg(argv, "--limit") ?? Infinity);
  let sent = 0;
  let consecutiveFailures = 0;
  for (const pair of fixture.pairs) {
    for (const locale of LOCALES) {
      if (dispatched.has(`${pair.id}:${locale}`)) continue;
      if (sent >= limit) {
        console.log(`Stopped after --limit ${limit}. Run again to continue.`);
        return 0;
      }
      if (sent > 0) await new Promise((r) => setTimeout(r, paceMs));
      const started = Date.now();
      const record: CallRecord = {
        caseId: pair.id, locale, outcome: "OK", latencyMs: 0, inputTokens: null, outputTokens: null,
        at: new Date().toISOString(),
      };
      try {
        const reply = await interpret(
          { locale, question: pair[locale].text, criteria: pair[locale].priorCriteria },
          AbortSignal.timeout(TIMEOUT_MS),
        );
        record.inputTokens = reply.usage?.inputUnits ?? null;
        record.outputTokens = reply.usage?.outputUnits ?? null;
        if (reply.interpretation === null) record.outcome = "NO_JSON";
        else if (!interpretationSchema.safeParse(reply.interpretation).success) record.outcome = "INVALID_OUTPUT";
        (interpretations[pair.id] ??= {})[locale] = reply.interpretation;
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        const name = error instanceof Error ? error.name : "";
        const status = /^INTERPRETER_HTTP_(\d+)$/.exec(message)?.[1];
        if (status) {
          record.httpStatus = Number(status);
          record.outcome = status === "429" ? "RATE_LIMITED" : "HTTP_ERROR";
        } else record.outcome = name === "TimeoutError" || name === "AbortError" ? "TIMEOUT" : "NETWORK_ERROR";
        if (record.outcome !== "RATE_LIMITED") (interpretations[pair.id] ??= {})[locale] = null;
      }
      record.latencyMs = Date.now() - started;
      calls.push(record);
      sent++;
      save();
      console.log(`${pair.id} ${locale} ${record.outcome} ${record.latencyMs} ms`);
      const unavailable = record.outcome === "TIMEOUT" || record.outcome === "NETWORK_ERROR" ||
        (record.outcome === "HTTP_ERROR" && (record.httpStatus ?? 0) >= 500);
      consecutiveFailures = unavailable ? consecutiveFailures + 1 : 0;
      if (consecutiveFailures >= 5) {
        console.log("Five consecutive provider failures: the model looks unavailable. Stopping.");
        return 4;
      }
      if (record.outcome === "RATE_LIMITED") {
        console.log("Rate limited: stopping. Run again later to send the remaining requests.");
        return 3;
      }
    }
  }
  const done = calls.filter((c) => c.outcome !== "RATE_LIMITED").length;
  console.log(`\n${done}/${fixture.pairs.length * LOCALES.length} requests dispatched. Output: ${runDir}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(2);
    },
  );
}
