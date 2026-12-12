import "server-only";
import { nezaProfile, OPENROUTER_PROFILE, SYNTHETIC_PROFILE } from "@/modules/neza/budget";
import { serverEnv } from "@/server/env";
import { chatAnswerer, chatInterpreter, type ChatInterpreterConfig } from "./chat-interpreter";
import { answerSynthetic, interpretSynthetic, type Answerer, type Interpreter } from "./interpreter";

// Which interpreter a settings profile dispatches to (DR-111). A profile that is not
// approved for this environment, or has no credentials, returns null, and Neza then offers
// guided choices only. The simulated assistant is therefore never offered in production.

/** OpenRouter tries these in order within one request and bills only the one that answers. */
export const OPENROUTER_MODELS = [OPENROUTER_PROFILE.model, "google/gemini-3.1-flash-lite"] as const;

/** Request fields that keep shopper text away from training and retention, and keep it fast. */
export const OPENROUTER_ROUTING = {
  models: OPENROUTER_MODELS,
  // deny: no provider that trains on prompts; zdr: only endpoints that keep nothing.
  provider: { data_collection: "deny", zdr: true, sort: "latency" },
  // Reading a request needs no reasoning, and reasoning would add seconds.
  reasoning: { enabled: false },
} as const;

/** Output limits per call; the profile's envelope covers one call of each. */
export const INTERPRET_MAX_TOKENS = 512;
export const ANSWER_MAX_TOKENS = 512;

function openRouterConfig(): ChatInterpreterConfig | null {
  const apiKey = serverEnv().OPENROUTER_API_KEY;
  if (!apiKey) return null;
  return {
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey,
    model: OPENROUTER_PROFILE.model,
    maxOutputTokens: INTERPRET_MAX_TOKENS,
    jsonMode: true,
    extraBody: OPENROUTER_ROUTING,
  };
}

function approved(profileId: string | null): boolean {
  const profile = nezaProfile(profileId);
  return profile !== null && profile.environments.includes(serverEnv().APP_ENV);
}

export function interpreterFor(profileId: string | null): Interpreter | null {
  if (!approved(profileId)) return null;
  if (profileId === SYNTHETIC_PROFILE.id) return interpretSynthetic;
  if (profileId === OPENROUTER_PROFILE.id) {
    const config = openRouterConfig();
    return config ? chatInterpreter(config) : null;
  }
  return null;
}

/** Writes answers to shop questions from the published pages (DR-113); same rules as above. */
export function answererFor(profileId: string | null): Answerer | null {
  if (!approved(profileId)) return null;
  if (profileId === SYNTHETIC_PROFILE.id) return answerSynthetic;
  if (profileId === OPENROUTER_PROFILE.id) {
    const config = openRouterConfig();
    return config ? chatAnswerer({ ...config, maxAnswerTokens: ANSWER_MAX_TOKENS }) : null;
  }
  return null;
}

/** True when a typed question could reach an interpreter for this profile. */
export function canInterpret(profileId: string | null): boolean {
  return interpreterFor(profileId) !== null;
}
