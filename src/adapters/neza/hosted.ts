import "server-only";
import type { ChatModel } from "@/modules/neza/chat";
import { nezaProfile, OPENROUTER_PROFILE, SYNTHETIC_PROFILE } from "@/modules/neza/budget";
import { serverEnv } from "@/server/env";
import { openAiChatModel, syntheticChatModel } from "./agent";

// Which chat model a settings profile dispatches to (DR-111, DR-114). A profile that is not
// approved for this environment, or has no credentials, returns null, and Neza then shows
// how to reach the team instead of a chat box. The simulated model is therefore never
// offered in production.

/** OpenRouter tries these in order within one request and bills only the one that answers. */
export const OPENROUTER_MODELS = [OPENROUTER_PROFILE.model, "google/gemini-3.1-flash-lite"] as const;

/** Request fields that keep shopper text away from training and retention, and keep it fast. */
export const OPENROUTER_ROUTING = {
  models: OPENROUTER_MODELS,
  // deny: no provider that trains on prompts; zdr: only endpoints that keep nothing.
  provider: { data_collection: "deny", zdr: true, sort: "latency" },
  // A support reply needs no long reasoning, and reasoning would add seconds.
  reasoning: { enabled: false },
} as const;

/** Output limit per model call; the profile's envelope covers every call of one message. */
export const CHAT_MAX_TOKENS = 500;

function approved(profileId: string | null): boolean {
  const profile = nezaProfile(profileId);
  return profile !== null && profile.environments.includes(serverEnv().APP_ENV);
}

export function chatModelFor(profileId: string | null): ChatModel | null {
  if (!approved(profileId)) return null;
  if (profileId === SYNTHETIC_PROFILE.id) return syntheticChatModel;
  if (profileId === OPENROUTER_PROFILE.id) {
    const apiKey = serverEnv().OPENROUTER_API_KEY;
    if (!apiKey) return null;
    return openAiChatModel({
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey,
      model: OPENROUTER_PROFILE.model,
      maxOutputTokens: CHAT_MAX_TOKENS,
      extraBody: OPENROUTER_ROUTING,
    });
  }
  return null;
}

/** True when a message could reach a chat model for this profile. */
export function canChat(profileId: string | null): boolean {
  return chatModelFor(profileId) !== null;
}
