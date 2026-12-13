import "server-only";
import { answererFor, interpreterFor } from "@/adapters/neza/hosted";
import type { Answerer, Interpreter, Usage } from "@/adapters/neza/interpreter";
import { nezaProfile, reserve, settle } from "./budget";
import { answerTopics, hasReviewedAnswer, liveKnowledgeFacts } from "./help";
import { buildKnowledge, knowledgeText, type KnowledgeFacts } from "./knowledge";
import { findOptions } from "./match";
import { recordMetric } from "./metrics";
import { logEvent } from "@/server/log";
import {
  applyInterpretation,
  parseInterpretation,
  type Interpretation,
  type ShopReply,
  type TurnInput,
  type TurnResult,
} from "./turn";
import { checkWritten, shopNeed } from "./written";

export function fallback(criteria: TurnInput["criteria"], code: TurnResult["code"]): TurnResult {
  return { criteria, code, match: null, answers: [], reply: null };
}

export function hasSensitiveText(text: string): boolean {
  const normalized = text.normalize("NFKC");
  return /@|https?:\/\/|www\.|\/(?:orders|order-access|payment)\/|\b(?:pin|otp|password|passcode|mot de passe|order reference|référence de commande|transaction id)\b/i.test(normalized)
    || /(?:\d[ -]?){9,}/.test(normalized);
}

async function answer(input: TurnInput, interpretation: Interpretation, reply: ShopReply | null = null): Promise<TurnResult> {
  let criteria;
  try {
    criteria = applyInterpretation(input.criteria, interpretation);
  } catch {
    return fallback(input.criteria, "CLARIFY");
  }
  const ambiguous = interpretation.unresolved.length > 0;
  // With a written answer or a refusal, only reviewed topic answers are added: a "no
  // reviewed answer yet" fallback beside it would contradict it.
  const topics = [...new Set(interpretation.topics)].filter((t) => reply === null || hasReviewedAnswer(t));
  const [match, answers] = await Promise.all([
    interpretation.products && !ambiguous ? findOptions(criteria) : null,
    answerTopics(topics, input.locale),
  ]);
  if (ambiguous) await recordMetric({ event: "UNRESOLVED_TOPIC", locale: input.locale }).catch(() => undefined);
  // Asking to clarify a search is pointless when Neza has already replied in writing.
  return { criteria, code: ambiguous && reply === null ? "CLARIFY" : "OK", match, answers, reply };
}

/**
 * A provider failure as a fixed code only. The adapters throw fixed codes such as
 * INTERPRETER_HTTP_402; any other message could carry provider or shopper text, so only
 * the error's class name is kept.
 */
export function providerErrorCode(error: unknown): string {
  if (!(error instanceof Error)) return "UNKNOWN";
  if (/^[A-Z][A-Z0-9_]{2,60}$/.test(error.message)) return error.message;
  return /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : "UNKNOWN";
}

function addUsage(a: Usage | null, b: Usage | null): Usage | null {
  return a && b ? { inputUnits: a.inputUnits + b.inputUnits, outputUnits: a.outputUnits + b.outputUnits } : null;
}

export async function resolveTurn(
  input: TurnInput,
  sessionHash: string,
  profile: string | null,
  /** Tests only: replace the profile's interpreter, answerer and shop facts. */
  override?: { interpret?: Interpreter; answer?: Answerer; facts?: () => Promise<KnowledgeFacts> },
): Promise<TurnResult> {
  if (input.kind === "guided") return answer(input, input.interpretation);
  const { locale, question, criteria } = input;
  if (hasSensitiveText(question) || hasSensitiveText(JSON.stringify(criteria))) return fallback({}, "SENSITIVE");
  // No interpreter (unknown profile, or a hosted profile without its key): guided choices.
  const interpret = profile ? (override?.interpret ?? interpreterFor(profile)) : null;
  if (!profile || !interpret) {
    logEvent("warn", "neza.turn.unavailable", { reason: profile ? "NO_INTERPRETER" : "NO_PROFILE" });
    return fallback(criteria, "GUIDED_FALLBACK");
  }
  if (input.disclosureVersion !== nezaProfile(profile)?.disclosureVersion) return fallback(criteria, "NOTICE_CHANGED");
  const hold = await reserve({ sessionHash, turnId: input.turnId, locale }, profile).catch(() => null);
  if (!hold?.ok) {
    if (hold?.code !== "DUPLICATE_TURN") logEvent("warn", "neza.turn.unavailable", { reason: "BUDGET_UNAVAILABLE" });
    return fallback(criteria, hold?.code === "DUPLICATE_TURN" ? hold.code : "GUIDED_FALLBACK");
  }

  // One reservation covers both calls; usage is settled once, as their sum. Unknown usage
  // from either call keeps the full reservation.
  let usage: Usage | null = null;
  let edits: Interpretation | undefined;
  let reply: ShopReply | null = null;
  let wrote = false;
  try {
    const read = await interpret({ locale, question, criteria }, AbortSignal.timeout(4000));
    usage = read.usage;
    const parsed = parseInterpretation(read.interpretation);
    if (parsed.success) edits = parsed.data;
    else logEvent("warn", "neza.turn.unreadable", { step: "interpret" });

    const need = edits ? shopNeed(edits) : null;
    if (need === "health" || need === "order") reply = { kind: "refused", reason: need };
    if (need === "write") {
      reply = { kind: "refused", reason: "not-found" };
      const write = override?.answer ?? answererFor(profile);
      if (write) {
        const items = buildKnowledge(await (override?.facts ?? liveKnowledgeFacts)());
        wrote = true;
        const written = await write({ locale, question, shop: knowledgeText(items) }, AbortSignal.timeout(6000));
        usage = addUsage(usage, written.usage);
        reply = checkWritten(written.reply, items);
      }
    }
  } catch (error) {
    // Provider text can appear in exception messages. Only a fixed fallback reaches the route,
    // and only a fixed code reaches the log.
    logEvent("error", "neza.turn.provider_failed", { step: wrote ? "answer" : "interpret", code: providerErrorCode(error) });
    // A failed or timed-out answer call may still be billed: keep the full reservation.
    if (wrote) usage = null;
  } finally {
    // An uncertain settlement retains the original liability. Never retry a dispatch.
    await settle(hold.reservationId, usage).catch(() => undefined);
  }
  return edits ? answer(input, edits, reply) : fallback(criteria, "GUIDED_FALLBACK");
}
