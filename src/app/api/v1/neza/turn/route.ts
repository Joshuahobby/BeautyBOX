import { Buffer } from "node:buffer";
import { type NextRequest } from "next/server";
import { requireNezaSettings } from "@/modules/neza/access";
import { recordMetric } from "@/modules/neza/metrics";
import { fallback, resolveTurn } from "@/modules/neza/resolve";
import { turnInputSchema, type TurnResult } from "@/modules/neza/turn";
import { DomainError } from "@/modules/shared/errors";
import { hashToken } from "@/server/crypto";
import { assertSameOrigin, jsonResponse, readJson, withApi } from "@/server/http/api";
import { rateLimit } from "@/server/http/rate-limit";
import { guestFrom } from "@/server/http/session";

export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const settings = await requireNezaSettings();
  const session = await guestFrom(request);
  const input = await readJson(request, turnInputSchema, { maxBytes: 8192 });
  const start = Date.now();
  let result: TurnResult;
  try {
    await rateLimit(input.kind === "typed" ? "nezaTyped" : "nezaGuided", session.id);
  } catch (err) {
    if (input.kind !== "typed" || !(err instanceof DomainError) || err.code !== "RATE_LIMITED") throw err;
    await recordMetric({ locale: input.locale, event: "GUIDED_FALLBACK" }).catch(() => undefined);
    return jsonResponse(fallback(input.criteria, "TYPED_LIMIT"), { requestId: ctx.requestId });
  }
  try {
    const sessionHash = Buffer.from(hashToken(session.id), "base64url").toString("hex");
    result = await resolveTurn(input, sessionHash, settings.nezaProfile);
  } catch {
    // Never pass a question-bearing database, validation or adapter error to the HTTP logger.
    throw new DomainError("PROVIDER_UNAVAILABLE", "Neza is unavailable.");
  }
  if (result.code === "GUIDED_FALLBACK") {
    await recordMetric({ event: "GUIDED_FALLBACK", locale: input.locale }).catch(() => undefined);
  }
  await recordMetric({ event: "TURN_COMPLETED", locale: input.locale, durationMs: Date.now() - start }).catch(() => undefined);
  return jsonResponse(result, { requestId: ctx.requestId });
});
