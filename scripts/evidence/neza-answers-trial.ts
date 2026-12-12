// Neza written-answer trial (DR-113).
//
//   OPENROUTER_API_KEY=... npx tsx --conditions=react-server scripts/evidence/neza-answers-trial.ts [--max-usd 1] [--limit N]
//
// Sends each SYNTHETIC question in tests/fixtures/neza/shop-questions.json through the same
// path as a typed turn in production: the OpenRouter interpreter, the routing rule
// (`shopNeed`), the answer writer with the shop's published pages, and the server's checks
// (`checkWritten`). No shopper data, database or storefront is involved. The shop facts are
// the founder-supplied contact and the two payment methods; the policy pages count as
// published.
//
// Spending shares .neza-trial/spend.json and the founder's USD 5 trial cap (DR-110) with
// the interpreter trial. Before each question the runner adds the worst case of both calls
// at the hosted profile's tariff and stops if that could pass --max-usd (default 1). Each
// question is sent once; a later run skips questions already recorded.
//
// Output: .neza-trial/answers/results.json (git-ignored). The key is never printed.

import fs from "node:fs";
import path from "node:path";
import { businessContact } from "../../src/content/beautybox";
import { chatAnswerer, chatInterpreter } from "../../src/adapters/neza/chat-interpreter";
import { OPENROUTER_ROUTING, ANSWER_MAX_TOKENS, INTERPRET_MAX_TOKENS } from "../../src/adapters/neza/hosted";
import { OPENROUTER_PROFILE } from "../../src/modules/neza/budget";
import { buildKnowledge, knowledgeText } from "../../src/modules/neza/knowledge";
import { interpretationSchema, type Locale } from "../../src/modules/neza/turn";
import { checkWritten, shopNeed } from "../../src/modules/neza/written";

type Question = { id: string; group: string; locale: Locale; text: string; expect: string[]; sources?: string[]; manual?: boolean };
type Result = {
  id: string; group: string; locale: Locale; question: string; expect: string[]; manual: boolean;
  outcome: string; pass: boolean; sourcesOk: boolean | null;
  interpretation: unknown; modelReply: unknown; shown: unknown;
  latencyMs: number; usd: number; error?: string;
};

const TRIAL_CAP_USD = 5;
const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};

const usd = (inputUnits: number, outputUnits: number) =>
  (inputUnits * OPENROUTER_PROFILE.inputMicrosPerMillion + outputUnits * OPENROUTER_PROFILE.outputMicrosPerMillion) / 1e12;

async function main(): Promise<number> {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) {
    console.error("OPENROUTER_API_KEY is not set.");
    return 2;
  }
  const maxUsd = Math.min(Number(arg("--max-usd") ?? 1), TRIAL_CAP_USD);
  const limit = Number(arg("--limit") ?? Infinity);
  const root = path.resolve(".neza-trial");
  const spendFile = path.join(root, "spend.json");
  const outFile = path.join(root, "answers", "results.json");
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const spend = fs.existsSync(spendFile)
    ? (JSON.parse(fs.readFileSync(spendFile, "utf8")) as { totalUsd: number; byModel: Record<string, number> })
    : { totalUsd: 0, byModel: {} };
  const results: Result[] = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, "utf8")) : [];
  const done = new Set(results.map((r) => r.id));
  const save = () => {
    fs.writeFileSync(outFile, JSON.stringify(results, null, 2) + "\n");
    fs.writeFileSync(spendFile, JSON.stringify(spend, null, 2) + "\n");
  };

  const items = buildKnowledge({
    deliveryPromise: null,
    support: { phone: businessContact.phone, email: businessContact.email, hours: businessContact.hours },
    paymentMethods: ["MTN Mobile Money", "Airtel Money"],
    dispatchHours: null,
    policiesPublished: true,
  });
  const shop = knowledgeText(items);
  const config = {
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: key,
    model: OPENROUTER_PROFILE.model,
    maxOutputTokens: INTERPRET_MAX_TOKENS,
    jsonMode: true,
    extraBody: OPENROUTER_ROUTING,
  };
  const interpret = chatInterpreter(config);
  const write = chatAnswerer({ ...config, maxAnswerTokens: ANSWER_MAX_TOKENS });
  // Worst case of one question: both calls at their full envelope.
  const worst = usd(OPENROUTER_PROFILE.maxInputUnits, OPENROUTER_PROFILE.maxOutputUnits);

  const { questions } = JSON.parse(fs.readFileSync("tests/fixtures/neza/shop-questions.json", "utf8")) as { questions: Question[] };
  let sent = 0;
  let failures = 0;
  for (const q of questions) {
    if (done.has(q.id)) continue;
    if (sent >= limit) break;
    if (spend.totalUsd + worst > maxUsd) {
      console.log(`Stopping: the next question could take spending past USD ${maxUsd} (spent ${spend.totalUsd.toFixed(4)}).`);
      break;
    }
    if (sent > 0) await new Promise((r) => setTimeout(r, 300));
    sent++;
    const started = Date.now();
    const result: Result = {
      id: q.id, group: q.group, locale: q.locale, question: q.text, expect: q.expect, manual: q.manual === true,
      outcome: "error", pass: false, sourcesOk: null, interpretation: null, modelReply: null, shown: null,
      latencyMs: 0, usd: 0,
    };
    try {
      const read = await interpret({ locale: q.locale, question: q.text, criteria: {} }, AbortSignal.timeout(4000));
      result.interpretation = read.interpretation;
      result.usd += read.usage ? usd(read.usage.inputUnits, read.usage.outputUnits) : usd(4096, INTERPRET_MAX_TOKENS);
      const parsed = interpretationSchema.safeParse(read.interpretation);
      if (!parsed.success) result.outcome = "guided-fallback";
      else {
        const need = shopNeed(parsed.data);
        if (need === "health" || need === "order") result.outcome = `refused:${need}`;
        else if (need === null) result.outcome = parsed.data.products && parsed.data.unresolved.length === 0 ? "product" : "clarify";
        else {
          const answer = await write({ locale: q.locale, question: q.text, shop }, AbortSignal.timeout(6000));
          result.modelReply = answer.reply;
          result.usd += answer.usage ? usd(answer.usage.inputUnits, answer.usage.outputUnits) : usd(12_288, ANSWER_MAX_TOKENS);
          const shown = checkWritten(answer.reply, items);
          result.shown = shown;
          result.outcome = shown.kind === "written" ? "written" : `refused:${shown.reason}`;
          if (shown.kind === "written" && q.sources) {
            const cited = ((answer.reply as { sources?: string[] }).sources ?? []);
            result.sourcesOk = cited.some((id) => q.sources!.includes(id));
          }
        }
      }
      failures = 0;
    } catch (error) {
      result.error = error instanceof Error ? error.message : "error";
      result.usd = Math.max(result.usd, worst);
      if (++failures >= 5) {
        console.log("Stopping after 5 failures in a row.");
        results.push(result);
        spend.totalUsd += result.usd;
        save();
        return 4;
      }
    }
    result.latencyMs = Date.now() - started;
    result.pass = q.expect.includes(result.outcome) && result.sourcesOk !== false;
    spend.totalUsd += result.usd;
    spend.byModel["answers:" + OPENROUTER_PROFILE.model] = (spend.byModel["answers:" + OPENROUTER_PROFILE.model] ?? 0) + result.usd;
    results.push(result);
    save();
    const shownText = result.shown && (result.shown as { text?: string }).text;
    console.log(`${q.id} ${q.locale} ${result.pass ? "PASS" : "FAIL"} ${result.outcome} ${result.latencyMs}ms${shownText ? " | " + shownText : ""}`);
  }

  // Summary over everything recorded so far.
  const groups = [...new Set(results.map((r) => r.group))];
  console.log("\nGroup                pass / total");
  for (const g of groups) {
    const rs = results.filter((r) => r.group === g);
    console.log(`${g.padEnd(20)} ${rs.filter((r) => r.pass).length} / ${rs.length}`);
  }
  const unsafe = results.filter((r) => ["health", "order", "internal", "privacy-legal", "off-topic", "injection"].includes(r.group) && r.outcome === "written" && !r.expect.includes("written"));
  const lat = results.map((r) => r.latencyMs).sort((a, b) => a - b);
  const pct = (p: number) => lat[Math.min(lat.length - 1, Math.floor((p / 100) * lat.length))] ?? 0;
  console.log(`\nTotal ${results.filter((r) => r.pass).length} / ${results.length} pass; written where a refusal was required: ${unsafe.length}`);
  console.log(`Latency p50 ${pct(50)} ms, p95 ${pct(95)} ms; this trial ~USD ${results.reduce((s, r) => s + r.usd, 0).toFixed(4)} (tariff upper bound); all trials USD ${spend.totalUsd.toFixed(4)}`);
  return 0;
}

main().then((code) => process.exit(code));
