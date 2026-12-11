import "server-only";
import type { Interpreter, Usage } from "./interpreter";
import { INTERPRETER_INSTRUCTIONS } from "./instructions";

// One adapter for OpenAI-compatible chat-completions endpoints (OpenRouter, NVIDIA NIM and
// most paid hosts). It makes exactly one bounded request per turn and never retries.
// Validation stays in the resolver: whatever comes back is checked by the strict
// interpretation schema before it can affect a search.

export type ChatInterpreterConfig = {
  /** Base URL ending in /v1, fixed in server configuration. */
  baseUrl: string;
  apiKey: string;
  model: string;
  maxOutputTokens: number;
  /** Send response_format json_object; some providers or models reject it. */
  jsonMode: boolean;
  /**
   * Provider-specific request fields, such as OpenRouter's routing rules
   * ({ provider: { data_collection: "deny", zdr: true } }) or reasoning settings. They can
   * add to the request but never replace the model, messages, output limit or format.
   */
  extraBody?: Record<string, unknown>;
};

/**
 * The last complete top-level JSON object in a reply. Reasoning models may write text
 * or a <think> block first, and some wrap the object in a code fence.
 */
export function extractJsonObject(text: string): unknown {
  const visible = text.replace(/<think>[\s\S]*?<\/think>/g, "");
  let found: unknown = null;
  for (let start = visible.indexOf("{"); start !== -1; start = visible.indexOf("{", start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < visible.length; i++) {
      const ch = visible[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) {
        try {
          found = JSON.parse(visible.slice(start, i + 1));
          start = i; // continue after this object
        } catch {
          // not JSON; try the next opening brace
        }
        break;
      }
    }
  }
  return found;
}

function usageFrom(body: unknown): Usage | null {
  const usage = (body as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } })?.usage;
  const input = usage?.prompt_tokens;
  const output = usage?.completion_tokens;
  return Number.isSafeInteger(input) && Number.isSafeInteger(output)
    ? { inputUnits: input as number, outputUnits: output as number }
    : null;
}

export function chatInterpreter(config: ChatInterpreterConfig, transport: typeof fetch = fetch): Interpreter {
  const url = config.baseUrl.replace(/\/+$/, "") + "/chat/completions";
  return async (turn, signal) => {
    const body = {
      ...config.extraBody,
      model: config.model,
      messages: [
        { role: "system", content: INTERPRETER_INSTRUCTIONS },
        { role: "user", content: JSON.stringify({ locale: turn.locale, question: turn.question, criteria: turn.criteria }) },
      ],
      max_tokens: config.maxOutputTokens,
      temperature: 0,
      stream: false,
      ...(config.jsonMode ? { response_format: { type: "json_object" } } : {}),
    };
    const response = await transport(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify(body),
      signal,
    });
    // Provider error bodies can echo the shopper's text: never read them into an error.
    if (!response.ok) throw new Error(`INTERPRETER_HTTP_${response.status}`);
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new Error("INTERPRETER_BAD_RESPONSE");
    }
    const content = (parsed as { choices?: { message?: { content?: unknown } }[] })?.choices?.[0]?.message?.content;
    return {
      interpretation: typeof content === "string" ? extractJsonObject(content) : null,
      usage: usageFrom(parsed),
    };
  };
}
