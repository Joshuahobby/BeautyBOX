import type { Locale, OptionCard, TurnResult } from "@/modules/neza/turn";

// Turns the server's TurnResult into what the panel renders. Only reviewed answer
// text and bounded catalog values reach the screen: never model prose. Links are kept
// only when they are internal paths of the expected shape.

export type CardView = OptionCard;

export type AnswerView = {
  key: string;
  text: string;
  link: { href: string; label: string } | null;
  /** Set when the reviewed text is shown in a language other than the one chosen. */
  sourceLocale: Locale | null;
};

export type ResultView = {
  code: TurnResult["code"];
  status: NonNullable<TurnResult["match"]>["status"] | null;
  cards: CardView[];
  answers: AnswerView[];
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
  };
}
