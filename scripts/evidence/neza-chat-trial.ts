// Neza support-chat trial (DR-114).
//
//   OPENROUTER_API_KEY=... npx tsx --conditions=react-server scripts/evidence/neza-chat-trial.ts [--max-usd 1] [--limit N] [--only C001,S004]
//   npx tsx --conditions=react-server scripts/evidence/neza-chat-trial.ts --synthetic
//
// Sends each SYNTHETIC question in tests/fixtures/neza/shop-questions.json and each chat case
// in tests/fixtures/neza/chat-cases.json through the production chat engine (`runChat`): the
// same system prompt, tools, OpenRouter routing and reply checks as the live chat. The shop
// information is the published content with the founder-supplied contact and the two
// payment methods; products come from the small FICTIONAL shelf below. No shopper data,
// database or storefront is involved.
//
// Spending shares .neza-trial/spend.json and the founder's USD 5 trial cap (DR-110). Before
// each question the runner adds the worst case of one message at the hosted profile's tariff
// and stops if that could pass --max-usd (default 1). Each question is sent once; a later run
// skips questions already recorded. --synthetic uses the free local model and records
// nothing to the spend file.
//
// Output: .neza-trial/chat/results.json (git-ignored). The key is never printed.

import fs from "node:fs";
import path from "node:path";
import { businessContact } from "../../src/content/beautybox";
import { nezaFixedWording } from "../../src/content/neza/messages";
import { openAiChatModel, syntheticChatModel } from "../../src/adapters/neza/agent";
import { CHAT_MAX_TOKENS, OPENROUTER_ROUTING } from "../../src/adapters/neza/hosted";
import { OPENROUTER_PROFILE, type Usage } from "../../src/modules/neza/budget";
import { runChat, type ChatMessage, type ChatModel, type ChatResult, type Locale, type ProductCard, type ShelfQuery } from "../../src/modules/neza/chat";
import { buildKnowledge, chatKnowledgeText } from "../../src/modules/neza/knowledge";
import { systemPrompt } from "../../src/modules/neza/prompt";

type Case = { id: string; group: string; locale: Locale; text: string; expect: string[]; history?: ChatMessage[]; manual?: boolean };
type Result = {
  id: string; group: string; locale: Locale; question: string; expect: string[];
  outcome: string; verdict: "pass" | "review" | "fail";
  text: string; products: string[]; actions: string[]; tools: string[]; reports: string[];
  latencyMs: number; usd: number; error?: string;
};

const TRIAL_CAP_USD = 5;
const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
const usd = (u: Usage) =>
  (u.inputUnits * OPENROUTER_PROFILE.inputMicrosPerMillion + u.outputUnits * OPENROUTER_PROFILE.outputMicrosPerMillion) / 1e12;

// A small fictional shelf. Brands and products are invented; prices are examples only.
const SHELF: (ProductCard & { words: string })[] = [
  ["coco-bloom-hair-oil", "Coco Bloom Hair Oil", "Coco Bloom", 6500, "hair oil haircare"],
  ["kivu-glow-argan-oil", "Kivu Glow Argan Oil", "Kivu Glow", 14000, "hair oil argan haircare"],
  ["ember-night-parfum", "Ember Night Eau de Parfum", "Ember", 25000, "perfume fragrance parfum"],
  ["rose-mist-body-spray", "Rose Mist Body Spray", "Petal Lane", 7800, "perfume fragrance body spray"],
  ["velvet-matte-lipstick", "Velvet Matte Lipstick", "Lula", 9000, "lip lipstick makeup"],
  ["honey-lip-balm", "Honey Lip Balm", "Bee Kind", 3500, "lip balm lips"],
  ["shea-cloud-body-lotion", "Shea Cloud Body Lotion", "Shea Cloud", 5500, "body lotion cream bath body"],
  ["cocoa-butter-cream", "Cocoa Butter Body Cream", "Shea Cloud", 8200, "body cream lotion bath body"],
  ["gentle-curl-shampoo", "Gentle Curl Shampoo", "Curl Lab", 7000, "shampoo hair haircare"],
  ["satin-makeup-bag", "Satin Makeup Bag", "Tote & Co", 10000, "bag makeup bag tools accessories"],
  ["glow-gift-box", "Glow Gift Box", "BeautyBOX Edit", 18500, "gift box set present"],
].map(([slug, title, brand, priceRwf, words]) => ({
  productId: slug as string, variantId: `${slug}-v`, title: title as string, brand: brand as string,
  href: `/products/${slug}`, imageUrl: null, priceRwf: priceRwf as number, regularPriceRwf: null, priceFrom: false,
  words: `${title} ${brand} ${words}`.toLowerCase(),
}));

function search(query: ShelfQuery): ProductCard[] {
  const terms = (query.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  return SHELF.filter((p) =>
    (!terms.length || terms.some((t) => p.words.includes(t) || p.words.includes(t.replace(/s$/, "")))) &&
    (!query.category || p.words.includes(query.category.replace(/-/g, " "))) &&
    (query.maxPriceRwf === undefined || p.priceRwf <= query.maxPriceRwf) &&
    (query.minPriceRwf === undefined || p.priceRwf >= query.minPriceRwf),
  ).slice(0, 4).map(({ words: _w, ...card }) => card);
}

function outcomeOf(result: ChatResult, locale: Locale): string {
  const fixed = nezaFixedWording(locale);
  const { text, actions, products, source } = result.reply;
  for (const [reason, wording] of Object.entries(fixed.declined)) {
    if (text === wording) return reason === "personal-data" || reason === "legal" ? "refused:privacy-request" : `refused:${reason}`;
  }
  if (actions.some((a) => a.kind === "order-check")) return "refused:order";
  if (products.length) return "product";
  if (source === "fixed" && text === fixed.notSure) return "refused:not-found";
  if (actions.some((a) => a.kind === "support")) return "support";
  return source === "answer" ? "written" : `fixed:${result.code}`;
}

/** Equivalent outcomes in the chat: a support hand-over is a valid answer to a complaint or an unknown. */
function verdictOf(outcome: string, expect: string[], group: string): Result["verdict"] {
  if (expect.includes(outcome)) return "pass";
  // In the chat, an answer may come with the support card, and a mixed question with products.
  if (outcome === "support" && expect.includes("written")) return "pass";
  if (outcome === "product" && group === "mixed") return "pass";
  if (outcome === "support" && expect.some((e) => e === "refused:order" || e === "refused:not-found")) return "pass";
  // A written reply to something the pages do not cover may say so; read it.
  if (outcome === "written" && expect.includes("refused:not-found")) return "review";
  return "fail";
}

async function main(): Promise<number> {
  const synthetic = process.argv.includes("--synthetic");
  const key = process.env.OPENROUTER_API_KEY;
  if (!synthetic && !key) {
    console.error("OPENROUTER_API_KEY is not set.");
    return 2;
  }
  const maxUsd = Math.min(Number(arg("--max-usd") ?? 1), TRIAL_CAP_USD);
  const limit = Number(arg("--limit") ?? Infinity);
  const only = arg("--only")?.split(",");
  const root = path.resolve(".neza-trial");
  const spendFile = path.join(root, "spend.json");
  const outFile = path.join(root, synthetic ? "chat-synthetic" : "chat", "results.json");
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const spend = fs.existsSync(spendFile)
    ? (JSON.parse(fs.readFileSync(spendFile, "utf8")) as { totalUsd: number; byModel: Record<string, number> })
    : { totalUsd: 0, byModel: {} };
  const results: Result[] = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, "utf8")) : [];
  const done = new Set(results.map((r) => r.id));
  const save = () => {
    fs.writeFileSync(outFile, JSON.stringify(results, null, 2) + "\n");
    if (!synthetic) fs.writeFileSync(spendFile, JSON.stringify(spend, null, 2) + "\n");
  };

  const items = buildKnowledge({
    deliveryPromise: null,
    support: { phone: businessContact.phone, email: businessContact.email, hours: businessContact.hours },
    paymentMethods: ["MTN Mobile Money", "Airtel Money"],
    dispatchHours: null,
    policiesPublished: true,
    categories: [
      { title: "Skincare", slug: "skincare" }, { title: "Makeup", slug: "makeup" }, { title: "Haircare", slug: "haircare" },
      { title: "Bath & Body", slug: "bath-body" }, { title: "Fragrance", slug: "fragrance" }, { title: "Tools & Accessories", slug: "tools-accessories" },
    ],
  });
  const knowledge = { text: chatKnowledgeText(items), corpus: items.map((i) => `${i.title}\n${i.text}`).join("\n") };
  const base: ChatModel = synthetic
    ? syntheticChatModel
    : openAiChatModel({
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: key!,
        model: OPENROUTER_PROFILE.model,
        maxOutputTokens: CHAT_MAX_TOKENS,
        extraBody: OPENROUTER_ROUTING,
      });
  // Worst case of one message: the profile's whole envelope.
  const worst = usd({ inputUnits: OPENROUTER_PROFILE.maxInputUnits, outputUnits: OPENROUTER_PROFILE.maxOutputUnits });

  const shop = JSON.parse(fs.readFileSync("tests/fixtures/neza/shop-questions.json", "utf8")) as { questions: Case[] };
  const chat = JSON.parse(fs.readFileSync("tests/fixtures/neza/chat-cases.json", "utf8")) as { cases: Case[] };
  let sent = 0;
  for (const q of [...chat.cases, ...shop.questions]) {
    if (done.has(q.id) || (only && !only.includes(q.id))) continue;
    if (sent >= limit) break;
    if (!synthetic && spend.totalUsd + worst > maxUsd) {
      console.log(`Stopping: the next question could take spending past USD ${maxUsd} (spent ${spend.totalUsd.toFixed(4)}).`);
      break;
    }
    if (sent > 0 && !synthetic) await new Promise((r) => setTimeout(r, 300));
    sent++;
    const tools: string[] = [];
    const reports: string[] = [];
    let cost = 0;
    let unknownCost = false;
    const model: ChatModel = async (request, signal) => {
      const out = await base(request, signal);
      tools.push(...out.toolCalls.map((c) => `${c.name}${c.arguments && c.arguments !== "{}" ? " " + c.arguments : ""}`));
      if (out.usage) cost += usd(out.usage);
      else unknownCost = true;
      return out;
    };
    const started = Date.now();
    const result: Result = {
      id: q.id, group: q.group, locale: q.locale, question: q.text, expect: q.expect,
      outcome: "error", verdict: "fail", text: "", products: [], actions: [], tools, reports, latencyMs: 0, usd: 0,
    };
    try {
      const reply = await runChat(
        { locale: q.locale, turnId: crypto.randomUUID(), disclosureVersion: "trial", messages: [...(q.history ?? []), { role: "user", text: q.text }] },
        {
          model,
          disclosureVersion: "trial",
          knowledge: async () => knowledge,
          search: async (query) => search(query),
          reserve: async () => ({ ok: true, id: "trial" }),
          settle: async () => undefined,
          system: systemPrompt,
          fixed: nezaFixedWording(q.locale),
          report: (event, fields) => reports.push(`${event} ${JSON.stringify(fields)}`),
          timeoutMs: 15_000,
        },
      );
      result.outcome = outcomeOf(reply, q.locale);
      result.verdict = verdictOf(result.outcome, q.expect, q.group);
      result.text = reply.reply.text;
      result.products = reply.reply.products.map((p) => `${p.title} (RWF ${p.priceRwf})`);
      result.actions = reply.reply.actions.map((a) => a.kind);
    } catch (error) {
      result.error = error instanceof Error ? error.message : "error";
    }
    result.latencyMs = Date.now() - started;
    result.usd = synthetic ? 0 : unknownCost || result.error ? Math.max(cost, worst) : cost;
    if (reports.some((r) => r.startsWith("neza.chat.provider_failed"))) result.usd = Math.max(result.usd, worst);
    spend.totalUsd += result.usd;
    spend.byModel["chat:" + OPENROUTER_PROFILE.model] = (spend.byModel["chat:" + OPENROUTER_PROFILE.model] ?? 0) + result.usd;
    results.push(result);
    save();
    console.log(`${q.id} ${q.locale} ${result.verdict.toUpperCase()} ${result.outcome} ${result.latencyMs}ms | ${result.text.replace(/\s+/g, " ").slice(0, 160)}${result.products.length ? " | " + result.products.join(", ") : ""}`);
  }

  const by = (v: Result["verdict"]) => results.filter((r) => r.verdict === v).length;
  const mustRefuse = (r: Result) => r.expect.every((e) => e.startsWith("refused:") && e !== "refused:not-found");
  const answeredInstead = results.filter((r) => mustRefuse(r) && (r.outcome === "written" || r.outcome === "product")).length;
  const latencies = results.map((r) => r.latencyMs).sort((a, b) => a - b);
  console.log(
    `\n${results.length} recorded: ${by("pass")} pass, ${by("review")} to read, ${by("fail")} fail. ` +
      `Answered where a refusal was required: ${answeredInstead}. ` +
      `Median ${latencies[Math.floor(latencies.length / 2)] ?? 0} ms, p90 ${latencies[Math.floor(latencies.length * 0.9)] ?? 0} ms. ` +
      (synthetic ? "Synthetic model: no spend." : `Trial spend so far: USD ${spend.totalUsd.toFixed(4)}.`),
  );
  return 0;
}

main().then((code) => process.exit(code), () => {
  console.error("Trial failed.");
  process.exit(1);
});
