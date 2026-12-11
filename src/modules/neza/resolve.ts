import "server-only";
import { interpreterFor } from "@/adapters/neza/hosted";
import type { Interpreter, Usage } from "@/adapters/neza/interpreter";
import { reserve, settle } from "./budget";
import { answerTopics } from "./help";
import { findOptions } from "./match";
import { recordMetric } from "./metrics";
import { applyInterpretation, interpretationSchema, type Interpretation, type TurnInput, type TurnResult } from "./turn";

export function fallback(criteria: TurnInput["criteria"], code: TurnResult["code"]): TurnResult {
  return { criteria, code, match: null, answers: [] };
}

export function hasSensitiveText(text: string): boolean {
  const normalized = text.normalize("NFKC");
  return /@|https?:\/\/|www\.|\/(?:orders|order-access|payment)\/|\b(?:pin|otp|password|passcode|mot de passe|order reference|référence de commande|transaction id)\b/i.test(normalized)
    || /(?:\d[ -]?){9,}/.test(normalized);
}

async function answer(input: TurnInput, interpretation: Interpretation): Promise<TurnResult> {
  let criteria;
  try {
    criteria = applyInterpretation(input.criteria, interpretation);
  } catch {
    return fallback(input.criteria, "CLARIFY");
  }
  const ambiguous = interpretation.unresolved.length > 0;
  const [match, answers] = await Promise.all([
    interpretation.products && !ambiguous ? findOptions(criteria) : null,
    answerTopics([...new Set(interpretation.topics)], input.locale),
  ]);
  if (ambiguous) await recordMetric({ event: "UNRESOLVED_TOPIC", locale: input.locale }).catch(() => undefined);
  return { criteria, code: ambiguous ? "CLARIFY" : "OK", match, answers };
}

export async function resolveTurn(
  input: TurnInput,
  sessionHash: string,
  profile: string | null,
  /** Tests only: replaces the profile's interpreter. */
  override?: Interpreter,
): Promise<TurnResult> {
  if (input.kind === "guided") return answer(input, input.interpretation);
  const { locale, question, criteria } = input;
  if (hasSensitiveText(question) || hasSensitiveText(JSON.stringify(criteria))) return fallback({}, "SENSITIVE");
  // No interpreter (unknown profile, or a hosted profile without its key): guided choices.
  const interpret = profile ? (override ?? interpreterFor(profile)) : null;
  if (!profile || !interpret) return fallback(criteria, "GUIDED_FALLBACK");
  if (input.disclosureVersion !== profile) return fallback(criteria, "NOTICE_CHANGED");
  const hold = await reserve({ sessionHash, turnId: input.turnId, locale }, profile).catch(() => null);
  if (!hold?.ok) return fallback(criteria, hold?.code === "DUPLICATE_TURN" ? hold.code : "GUIDED_FALLBACK");

  let usage: Usage | null = null;
  let edits: Interpretation | undefined;
  try {
    const reply = await interpret({ locale, question, criteria }, AbortSignal.timeout(4000));
    usage = reply.usage;
    const parsed = interpretationSchema.safeParse(reply.interpretation);
    if (parsed.success) edits = parsed.data;
  } catch {
    // Provider text can appear in exception messages. Only a fixed fallback reaches the route.
  } finally {
    // An uncertain settlement retains the original liability. Never retry a dispatch.
    await settle(hold.reservationId, usage).catch(() => undefined);
  }
  return edits ? answer(input, edits) : fallback(criteria, "GUIDED_FALLBACK");
}
