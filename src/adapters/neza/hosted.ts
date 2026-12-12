import "server-only";
import { nezaProfile, OPENROUTER_PROFILE, SYNTHETIC_PROFILE } from "@/modules/neza/budget";
import { serverEnv } from "@/server/env";
import { chatInterpreter } from "./chat-interpreter";
import { interpretSynthetic, type Interpreter } from "./interpreter";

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

export function interpreterFor(profileId: string | null): Interpreter | null {
  const profile = nezaProfile(profileId);
  if (!profile || !profile.environments.includes(serverEnv().APP_ENV)) return null;
  if (profileId === SYNTHETIC_PROFILE.id) return interpretSynthetic;
  if (profileId === OPENROUTER_PROFILE.id) {
    const apiKey = serverEnv().OPENROUTER_API_KEY;
    if (!apiKey) return null;
    return chatInterpreter({
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey,
      model: OPENROUTER_PROFILE.model,
      maxOutputTokens: OPENROUTER_PROFILE.maxOutputUnits,
      jsonMode: true,
      extraBody: OPENROUTER_ROUTING,
    });
  }
  return null;
}

/** True when a typed question could reach an interpreter for this profile. */
export function canInterpret(profileId: string | null): boolean {
  return interpreterFor(profileId) !== null;
}
