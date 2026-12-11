// Neza interpreter trial runner (plan task 7, second half; DR-110).
//
//   npx tsx --conditions=react-server scripts/evidence/neza-trial.ts --provider openrouter|nim --list-models
//   npx tsx --conditions=react-server scripts/evidence/neza-trial.ts --provider openrouter|nim --model <id>
//   npx tsx --conditions=react-server scripts/evidence/neza-trial.ts --provider openrouter --model <paid id> --max-usd 1 [--reasoning off|low]
//
// Sends each of the 80 SYNTHETIC test requests (40 EN/FR pairs in
// tests/fixtures/neza/paired-requests.json) to a hosted model through the production
// chat-completions adapter, once each, and records what came back. No shopper data, no
// database and no storefront are involved. Score the output offline with:
//
//   npx tsx --conditions=react-server scripts/evidence/neza-evaluate.ts --interpretations <run>/interpretations.json
//
// Spending: the founder capped the trial at USD 5 (DR-110) and chose OpenRouter as the paid
// route (DR-111). A paid OpenRouter model needs --max-usd. Before every call the runner
// prices the worst case (instructions, the request and the full output limit) from
// OpenRouter's published price list, and stops if it could take the total over the cap.
// Spending across all paid runs is kept in .neza-trial/spend.json, and no cap above
// USD 5 is accepted. Paid calls only go to endpoints that neither train on nor keep the
// text: provider.data_collection "deny" and zdr true. Free models and NVIDIA's trial cost
// nothing.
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
/** Worst-case prompt size: the instructions are about 850 tokens and every request is short. */
const MAX_INPUT_TOKENS = 2_000;
const TRIAL_CAP_USD = 5;
const PAID_PACE_MS = 500;

type Pair = { id: string } & Record<Locale, { text: string; priorCriteria: Criteria }>;
type CallRecord = {
  caseId: string;
  locale: Locale;
  outcome: "OK" | "INVALID_OUTPUT" | "NO_JSON" | "TIMEOUT" | "HTTP_ERROR" | "NETWORK_ERROR" | "RATE_LIMITED";
  httpStatus?: number;
  latencyMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  /** Paid OpenRouter calls only: estimated from the published price, worst case if usage is unknown. */
  costUsd?: number;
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

type Price = { inputUsdPerToken: number; outputUsdPerToken: number };

async function openRouterPrice(model: string): Promise<Price> {
  const res = await fetch("https://openrouter.ai/api/v1/models", { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Price list failed with HTTP ${res.status}.`);
  const body = (await res.json()) as { data: { id: string; pricing?: { prompt?: string; completion?: string } }[] };
  const found = body.data.find((m) => m.id === model);
  const input = Number(found?.pricing?.prompt);
  const output = Number(found?.pricing?.completion);
  if (!found || !(input >= 0) || !(output >= 0)) throw new Error(`No published price for ${model}.`);
  return { inputUsdPerToken: input, outputUsdPerToken: output };
}

const costUsd = (price: Price, input: number, output: number) =>
  input * price.inputUsdPerToken + output * price.outputUsdPerToken;

async function main(argv: string[]): Promise<number> {
  const provider = arg(argv, "--provider") as Provider | undefined;
  if (!provider || !(provider in PROVIDERS)) {
    console.error("Usage: --provider openrouter|nim (--list-models | --model <id>) [--out <dir>] [--json-mode off] [--limit <n>] [--max-usd <n>] [--reasoning off|low|medium]");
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
  const paid = provider === "openrouter" && !model.endsWith(":free");
  const maxUsd = Number(arg(argv, "--max-usd"));
  if (paid && !(maxUsd > 0 && maxUsd <= TRIAL_CAP_USD))
    throw new Error(`A paid OpenRouter model needs --max-usd between 0 and ${TRIAL_CAP_USD} (DR-110, DR-111).`);
  const price = paid ? await openRouterPrice(model) : null;
  const worstCaseUsd = price ? costUsd(price, MAX_INPUT_TOKENS, MAX_OUTPUT_TOKENS) : 0;
  const reasoning = arg(argv, "--reasoning");
  const extraBody: Record<string, unknown> = {
    ...(paid ? { provider: { data_collection: "deny", zdr: true, sort: "latency" } } : {}),
    ...(reasoning ? { reasoning: reasoning === "off" ? { enabled: false } : { effort: reasoning, exclude: true } } : {}),
  };

  const root = path.resolve(arg(argv, "--out") ?? ".neza-trial");
  const spendFile = path.resolve(".neza-trial", "spend.json");
  fs.mkdirSync(path.dirname(spendFile), { recursive: true });
  const spend = readJson<{ totalUsd: number; byModel: Record<string, number> }>(spendFile, { totalUsd: 0, byModel: {} });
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
    extraBody,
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
      if (paid && spend.totalUsd + worstCaseUsd > Math.min(maxUsd, TRIAL_CAP_USD)) {
        console.log(`Stopping: the next call could take spending past USD ${maxUsd} (spent ${spend.totalUsd.toFixed(4)}).`);
        return 5;
      }
      if (sent > 0) await new Promise((r) => setTimeout(r, paid ? PAID_PACE_MS : paceMs));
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
      if (paid && price && record.outcome !== "RATE_LIMITED") {
        // Unknown usage counts at the worst case, like the production ledger.
        const known = record.inputTokens !== null && record.outputTokens !== null;
        const usd = known ? costUsd(price, record.inputTokens!, record.outputTokens!) : worstCaseUsd;
        record.costUsd = usd;
        spend.totalUsd += usd;
        spend.byModel[model] = (spend.byModel[model] ?? 0) + usd;
        fs.writeFileSync(spendFile, JSON.stringify(spend, null, 2) + "\n");
      }
      calls.push(record);
      sent++;
      save();
      console.log(`${pair.id} ${locale} ${record.outcome} ${record.latencyMs} ms`);
      // Timeouts and 5xx mean the model is unavailable; a repeated 4xx means the request
      // settings are refused (for example no endpoint that meets the data rules).
      const unavailable = record.outcome === "TIMEOUT" || record.outcome === "NETWORK_ERROR" || record.outcome === "HTTP_ERROR";
      consecutiveFailures = unavailable ? consecutiveFailures + 1 : 0;
      if (consecutiveFailures >= 5) {
        console.log("Five consecutive provider failures: the model is unavailable or refuses these settings. Stopping.");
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
  if (paid) console.log(`Paid trial spending so far: USD ${spend.totalUsd.toFixed(4)} of ${TRIAL_CAP_USD}.`);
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
