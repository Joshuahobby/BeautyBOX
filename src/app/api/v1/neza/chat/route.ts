import { Buffer } from "node:buffer";
import { type NextRequest } from "next/server";
import { requireNezaSettings } from "@/modules/neza/access";
import { chatInputSchema, type ChatResult } from "@/modules/neza/chat";
import { recordMetric } from "@/modules/neza/metrics";
import { handleChat } from "@/modules/neza/service";
import { DomainError } from "@/modules/shared/errors";
import { hashToken } from "@/server/crypto";
import { assertSameOrigin, jsonResponse, readJson, withApi } from "@/server/http/api";
import { rateLimit } from "@/server/http/rate-limit";
import { guestFrom } from "@/server/http/session";

// CC-47 (DR-114): one shopper message to Neza's support chat. The browser sends the recent
// conversation (it keeps it; BeautyBOX stores no message text) and gets one checked reply.

export const maxDuration = 30;

export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const settings = await requireNezaSettings();
  const session = await guestFrom(request);
  const input = await readJson(request, chatInputSchema, { maxBytes: 24_576 });
  await rateLimit("nezaChat", session.id);
  const start = Date.now();
  let result: ChatResult;
  try {
    const sessionHash = Buffer.from(hashToken(session.id), "base64url").toString("hex");
    // Neza 2.0 (Phase 2 M3c): the marketplace concierge tools and counters follow the staff switch.
    result = await handleChat(input, sessionHash, settings.nezaProfile, {
      marketplaceConcierge: Boolean(settings.nezaMarketplaceEnabled),
    });
  } catch {
    // Never pass a message-bearing database, validation or adapter error to the HTTP logger.
    throw new DomainError("PROVIDER_UNAVAILABLE", "Neza is unavailable.");
  }
  const event =
    result.code !== "OK" ? "MESSAGE_UNAVAILABLE" : result.reply.source === "answer" ? "MESSAGE_ANSWERED" : "MESSAGE_FIXED";
  await recordMetric({ event, locale: input.locale, durationMs: Date.now() - start }).catch(() => undefined);
  return jsonResponse(result, { requestId: ctx.requestId });
});
