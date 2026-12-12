import type { Locale, OptionCard, Refusal, TurnResult } from "@/modules/neza/turn";

// Turns the server's TurnResult into what the panel renders: reviewed answer text,
// bounded catalog values and, for a shop question, Neza's written answer after the
// server's checks (DR-113). Links are kept only when they are internal paths of the
// expected shape.

export type CardView = OptionCard;

export type AnswerView = {
  key: string;
  text: string;
  link: { href: string; label: string } | null;
  /** Set when the reviewed text is shown in a language other than the one chosen. */
  sourceLocale: Locale | null;
};

export type ReplyView =
  | { kind: "written"; text: string; sources: { href: string; label: string }[] }
  | { kind: "refused"; reason: Refusal };

export type ResultView = {
  code: TurnResult["code"];
  status: NonNullable<TurnResult["match"]>["status"] | null;
  cards: CardView[];
  answers: AnswerView[];
  reply: ReplyView | null;
};

const PRODUCT_HREF = /^\/products\/[A-Za-z0-9%._~-]+\?option=[A-Za-z0-9%._~-]+$/;
const INTERNAL_HREF = /^\/(?!\/)[A-Za-z0-9/_#?=&.~%-]*$/;

export function toView(result: TurnResult, locale: Locale): ResultView {
  return {
    code: result.code,
    status: result.match?.status ?? null,
    cards: (result.match?.cards ?? [])
      .filter((c) => PRODUCT_HREF.test(c.href))
      .slice(0, 3),
    answers: result.answers.map((a, i) => ({
      key: `${a.topic}-${i}`,
      text: a.text,
      link: INTERNAL_HREF.test(a.href) ? { href: a.href, label: a.linkLabel } : null,
      sourceLocale: a.sourceLocale && a.sourceLocale !== locale ? a.sourceLocale : null,
    })),
    reply: replyView(result.reply),
  };
}

function replyView(reply: TurnResult["reply"]): ReplyView | null {
  if (!reply) return null;
  if (reply.kind === "refused") return reply;
  const sources = reply.sources.filter((s) => INTERNAL_HREF.test(s.href));
  // A written answer without a usable source link is not shown.
  return sources.length ? { kind: "written", text: reply.text, sources } : { kind: "refused", reason: "not-found" };
}
