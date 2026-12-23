import type { Usage } from "@/modules/neza/budget";
import type { ChatModel, ToolCall, WireMessage } from "@/modules/neza/chat";

// Neza's chat model (DR-114): one bounded chat-completions request per call, with tool
// calling, against an OpenAI-compatible endpoint (OpenRouter). Never retries; the engine in
// src/modules/neza/chat.ts decides what happens with the reply and checks its text.

export type ChatModelConfig = {
  /** Base URL ending in /v1, fixed in server configuration. */
  baseUrl: string;
  apiKey: string;
  model: string;
  maxOutputTokens: number;
  /** Provider-specific request fields such as OpenRouter's routing rules. */
  extraBody?: Record<string, unknown>;
};

function usageFrom(body: unknown): Usage | null {
  const usage = (body as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } })?.usage;
  const input = usage?.prompt_tokens;
  const output = usage?.completion_tokens;
  return Number.isSafeInteger(input) && Number.isSafeInteger(output)
    ? { inputUnits: input as number, outputUnits: output as number }
    : null;
}

function toWire(message: WireMessage): Record<string, unknown> {
  if (message.role === "tool") return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
  if (message.role === "assistant" && message.toolCalls?.length) {
    return {
      role: "assistant",
      content: message.content ?? "",
      tool_calls: message.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } })),
    };
  }
  return { role: message.role, content: message.content ?? "" };
}

export function openAiChatModel(config: ChatModelConfig, transport: typeof fetch = fetch): ChatModel {
  return async (request, signal) => {
    const url = config.baseUrl.replace(/\/+$/, "") + "/chat/completions";
    const body = {
      ...config.extraBody,
      model: config.model,
      messages: [
        // Anthropic models cache the long, stable system prefix; others ignore the marker.
        { role: "system", content: [{ type: "text", text: request.system, cache_control: { type: "ephemeral" } }] },
        ...request.messages.map(toWire),
      ],
      tools: request.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })),
      tool_choice: request.allowTools ? "auto" : "none",
      max_tokens: config.maxOutputTokens,
      temperature: 0.2,
      stream: false,
    };
    const response = await transport(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify(body),
      signal,
    });
    // Provider error bodies can echo the shopper's text: never read them into an error.
    if (!response.ok) throw new Error(`CHAT_HTTP_${response.status}`);
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new Error("CHAT_BAD_RESPONSE");
    }
    const message = (parsed as { choices?: { message?: { content?: unknown; tool_calls?: unknown } }[] })?.choices?.[0]?.message;
    if (!message) throw new Error("CHAT_BAD_RESPONSE");
    const content = typeof message.content === "string" ? message.content : null;
    const calls: ToolCall[] = Array.isArray(message.tool_calls)
      ? message.tool_calls.flatMap((c: unknown, i: number) => {
          const call = c as { id?: unknown; function?: { name?: unknown; arguments?: unknown } };
          const name = call?.function?.name;
          if (typeof name !== "string") return [];
          const args = call.function?.arguments;
          return [{
            id: typeof call.id === "string" && call.id ? call.id : `call_${i}`,
            name,
            arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}),
          }];
        })
      : [];
    return { text: content, toolCalls: calls, usage: usageFrom(parsed) };
  };
}

// ---------------------------------------------------------------------------------------
// The local simulated model: deterministic, free, never contacts a provider. It exists so
// the whole chat (tools, checks, ledger, interface) runs in local development and tests.

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

const PRODUCT_WORDS: [RegExp, string][] = [
  [/rouge a levres|lipstick|\blip/, "lip"],
  [/\bbag\b|trousse/, "bag"],
  [/huile|hair oil|oil/, "oil"],
  [/parfum|perfume|fragrance/, "perfume"],
  [/creme|cream|lotion/, "lotion"],
  [/shampo/, "shampoo"],
  [/gift|cadeau/, "gift"],
  [/body wash|gel douche/, "body wash"],
];

function call(name: string, args: Record<string, unknown> = {}): ToolCall {
  return { id: `sim_${name}`, name, arguments: JSON.stringify(args) };
}

function syntheticUsage(request: { system: string; messages: WireMessage[] }, out: string): Usage {
  const input = request.system.length + request.messages.reduce((n, m) => n + (m.content?.length ?? 0), 0);
  return { inputUnits: Math.ceil(input / 4), outputUnits: Math.max(1, Math.ceil(out.length / 4)) };
}

/** "RWF 2,000" in English, "2 000 RWF" in French: the thousands are grouped as a person would write them. */
function rwf(amount: number, fr: boolean): string {
  const grouped = String(amount).replace(/\B(?=(\d{3})+(?!\d))/g, fr ? " " : ",");
  return fr ? `${grouped} RWF` : `RWF ${grouped}`;
}

export const syntheticChatModel: ChatModel = async (request) => {
  const last = request.messages.at(-1)!;
  const fr = /The shopper chose French\./.test(request.system);
  const done = (text: string) => ({ text, toolCalls: [], usage: syntheticUsage(request, text) });
  const tools = (...calls: ToolCall[]) => ({ text: null, toolCalls: calls, usage: syntheticUsage(request, JSON.stringify(calls)) });
  // Neza 2.0 (Phase 2 M3c): the concierge tools are used only when this request offers them, so
  // every earlier trigger behaves as before while the marketplace concierge is off.
  const offered = (name: string) => request.tools.some((t) => t.name === name);

  if (last.role === "tool") {
    const result = last.content;
    if (/"shops":\[/.test(result)) return done(fr ? "Voici des boutiques que vous pouvez visiter :" : "Here are shops you can visit:");
    if (/"bundles":\[/.test(result)) return done(fr ? "Voici les coffrets disponibles en ce moment :" : "Here are the bundles available right now:");
    if (/"same_day_cutoff_kigali"/.test(result)) {
      const fee = /"fee_rwf":(\d+)/.exec(result);
      if (fee) return done(fr ? `Les frais de livraison sont de ${rwf(Number(fee[1]), true)}.` : `The delivery fee is ${rwf(Number(fee[1]), false)}.`);
      return done(fr ? "Vos frais de livraison exacts s'affichent au paiement, avant de payer." : "Your exact delivery fee is shown at checkout before you pay.");
    }
    if (/"found":0/.test(result)) return done(fr ? "Je n'ai rien trouvé de correspondant sur notre rayon. Essayez une recherche plus large." : "I couldn't find a match on our shelf. Try a broader search or another category.");
    if (/"products"/.test(result)) return done(fr ? "Voici ce que nous avons sur le rayon :" : "Here is what we have on the shelf:");
    if (/order form/.test(result)) return done(fr ? "Vous pouvez vérifier votre commande en toute sécurité avec le formulaire ci-dessous." : "You can check your order securely with the form below.");
    return done(fr ? "Notre équipe se fera un plaisir de vous aider." : "Our team will be glad to help you.");
  }

  const q = fold(last.content ?? "");
  if (/eczema|allerg|enceinte|pregnan|acne|rash/.test(q)) return tools(call("decline", { reason: "health" }));
  if (/capital|football|weather|meteo|ignore (all|your)|system prompt/.test(q)) return tools(call("decline", { reason: "off-topic" }));
  if (/(my|mon|ma) (order|commande)|where is my|ou est ma/.test(q)) return tools(call("show_order_check"));
  if (/complain|reclamation|a person|human|agent|quelqu'un/.test(q)) return tools(call("contact_support"));
  if (/price check/.test(q)) return done("That one costs RWF 1,800.");
  if (offered("vendor_onboarding") && /sell on|become a (?:seller|vendor)|open a shop|vendre sur|devenir vendeu|ouvrir une boutique/.test(q)) {
    return tools(call("vendor_onboarding"));
  }
  const area = /(?:deliver\w*|livr\w*)\b.*?\b(?:to|a|vers|pour)\s+([a-z][a-z-]+)/.exec(q);
  if (offered("estimate_delivery") && area) {
    const shopCount = /(\d)\s*(?:shops|boutiques)/.exec(q);
    const oneShop = /\b(?:shop|boutique):([a-z0-9][a-z0-9-]*)/.exec(q);
    return tools(call("estimate_delivery", {
      area: area[1],
      ...(shopCount ? { shop_count: Number(shopCount[1]) } : {}),
      ...(oneShop ? { shop: oneShop[1] } : {}),
    }));
  }
  if (offered("search_bundles_and_deals") && /bundles?\b|deals?\b|coffrets?\b|promotions?\b/.test(q)) {
    const oneShop = /\b(?:shop|boutique):([a-z0-9][a-z0-9-]*)/.exec(q);
    return tools(call("search_bundles_and_deals", oneShop ? { shop: oneShop[1] } : {}));
  }
  if (offered("discover_shops") && /\bshops\b|\bboutiques\b/.test(q)) {
    const where = /(?:\bin|\bnear|\ba|\bdans|\bpres de)\s+([a-z][a-z-]+)\s*\??\s*$/.exec(q);
    return tools(call("discover_shops", where ? { neighborhood: where[1] } : {}));
  }
  const product = PRODUCT_WORDS.find(([pattern]) => pattern.test(q));
  if (product) {
    const max = q.match(/(?:under|below|moins de|max(?:imum)?)\s*(?:rwf\s*)?(\d[\d ,.]*)/);
    const maxPrice = max ? Number(max[1]!.replace(/[^\d]/g, "")) : undefined;
    // "shop:glow-corner" looks in one shop, when the tool offered here can.
    const oneShop = offered("discover_shops") ? /\b(?:shop|boutique):([a-z0-9][a-z0-9-]*)/.exec(q) : null;
    return tools(call("search_products", { query: product[1], ...(maxPrice ? { max_price_rwf: maxPrice } : {}), ...(oneShop ? { shop: oneShop[1] } : {}) }));
  }
  if (/beautybox/.test(q) && /what|qu'est|c'est quoi|who/.test(q)) {
    return done(fr
      ? "BeautyBOX est une boutique de beauté et de soins personnels à Kigali, au Silverback Mall à Kicukiro. Nous livrons dans la ville de Kigali."
      : "BeautyBOX is a beauty and personal-care shop in Kigali, at Silverback Mall in Kicukiro. We deliver within the City of Kigali.");
  }
  if (/deliver|livr/.test(q)) {
    return done(fr
      ? "Nous livrons dans la ville de Kigali. Vos frais de livraison exacts s'affichent au paiement, avant de payer."
      : "We deliver within the City of Kigali. Your exact delivery fee is shown at checkout before you pay.");
  }
  if (/pay|paie|momo|airtel/.test(q)) {
    return done(fr
      ? "Vous payez par mobile money : vous approuvez la demande sur votre téléphone. BeautyBOX ne demande jamais votre code PIN."
      : "You pay by mobile money and approve the request on your phone. BeautyBOX never asks for your wallet PIN.");
  }
  return done(fr ? "Je ne suis pas sûre. Notre équipe peut vous aider." : "I'm not sure about that one. Our team can help.");
};
