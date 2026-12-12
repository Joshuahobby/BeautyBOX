"use client";

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Dialog } from "radix-ui";
import { ArrowUp, MessageCircle, RotateCcw, SlidersHorizontal, Sparkles, X } from "lucide-react";
import { Button } from "@/components/ui/Button";
import {
  ApiError,
  api,
  ensureGuestSession,
  newIdempotencyKey,
} from "@/lib/api-client";
import {
  fill,
  formatNezaRwf,
  nezaMessages,
  type NezaLocale,
  type NezaMessages,
} from "@/content/neza/messages";
import { NEZA_CLAIM_LABELS, NEZA_EXCLUSION_CLAIMS } from "@/content/neza/claims";
import { toView, type ReplyView, type ResultView } from "./view";
import styles from "./NezaPanel.module.css";

import type {
  Criteria,
  Interpretation,
  Refusal,
  Topic,
  TurnInput,
  TurnResult,
} from "@/modules/neza/turn";

// Neza as a chat assistant (DR-111 follow-up): a floating launcher at the bottom right of
// every shop page and a conversation window. Each shopper action (a typed question, a
// topic, a refined search, a removed requirement) is one turn: the shopper's words, then
// Neza's reply built only from the server's TurnResult. The conversation is page memory:
// it survives closing the window and moving between shop pages, and is lost on reload.

type CriterionKey = keyof Criteria;
type GuidedInput = Extract<TurnInput, { kind: "guided" }>;
type TypedInput = Extract<TurnInput, { kind: "typed" }>;

type Reply =
  | { kind: "pending" }
  | { kind: "result"; view: ResultView }
  | { kind: "error"; text: string };

type Turn = { id: number; locale: NezaLocale; ask: string; reply: Reply };

const TOPICS: { topic: Topic; key: keyof NezaMessages["guided"] }[] = [
  { topic: "delivery", key: "delivery" },
  { topic: "payment", key: "payment" },
  { topic: "returns", key: "returns" },
  { topic: "order", key: "order" },
  { topic: "support-hours", key: "supportHours" },
  { topic: "dispatch-hours", key: "dispatchHours" },
];
const TEXT_FIELDS = ["type", "brand", "shade", "size"] as const;
const QUESTION_MAX = 500;
/** Pages where a floating assistant would compete with paying: no launcher there. */
const HIDDEN_ON = /^\/(checkout|payment)(\/|$)/;

/** Fire-and-forget aggregate count. Never delays navigation; failures are ignored. */
function sendEvent(
  event: "PRODUCT_OPEN" | "CRITERION_EDIT",
  locale: NezaLocale,
) {
  try {
    void fetch("/api/v1/neza/events", {
      method: "POST",
      keepalive: true,
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "Idempotency-Key": newIdempotencyKey(),
      },
      body: JSON.stringify({ event, locale }),
    }).catch(() => undefined);
  } catch {
    // Telemetry never affects the shopper.
  }
}

/** Reviewed label for a known claim code, else the term as the shopper's search gave it. */
function claimLabel(code: string, locale: NezaLocale): string {
  return Object.hasOwn(NEZA_CLAIM_LABELS, code)
    ? NEZA_CLAIM_LABELS[code as keyof typeof NEZA_CLAIM_LABELS][locale]
    : code;
}

function chips(criteria: Criteria, m: NezaMessages, locale: NezaLocale) {
  const out: { key: CriterionKey; label: string }[] = [];
  for (const k of TEXT_FIELDS) {
    const value = criteria[k];
    if (value) out.push({ key: k, label: fill(m.chip[k], { value }) });
  }
  if (criteria.minPrice)
    out.push({
      key: "minPrice",
      label: fill(criteria.minPrice.inclusive ? m.chip.from : m.chip.above, {
        amount: formatNezaRwf(criteria.minPrice.rwf, locale),
      }),
    });
  if (criteria.maxPrice)
    out.push({
      key: "maxPrice",
      label: fill(criteria.maxPrice.inclusive ? m.chip.upTo : m.chip.under, {
        amount: formatNezaRwf(criteria.maxPrice.rwf, locale),
      }),
    });
  if (criteria.claims?.length)
    out.push({
      key: "claims",
      label: criteria.claims
        .map((claim) => fill(m.chip.claim, { claim: claimLabel(claim, locale) }))
        .join(", "),
    });
  if (criteria.exclusions?.length)
    out.push({
      key: "exclusions",
      label: criteria.exclusions
        .map((term) =>
          Object.hasOwn(NEZA_EXCLUSION_CLAIMS, term)
            ? claimLabel(NEZA_EXCLUSION_CLAIMS[term as keyof typeof NEZA_EXCLUSION_CLAIMS], locale)
            : fill(m.chip.without, { claim: term }),
        )
        .join(", "),
    });
  return out;
}

/** Criteria after applying a set/remove edit, for the shopper's side of the conversation. */
function edited(criteria: Criteria, set: Criteria, remove: CriterionKey[]): Criteria {
  const next: Criteria = { ...criteria, ...set };
  for (const k of remove) delete next[k];
  return next;
}

export function NezaPanel({
  disclosureVersion,
}: {
  /** Null when no reviewed notice describes the processor: guided choices only. */
  disclosureVersion: string | null;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const baseId = useId();
  const [open, setOpen] = useState(false);
  const [locale, setLocale] = useState<NezaLocale>("en");
  const [criteria, setCriteria] = useState<Criteria>({});
  const [turns, setTurns] = useState<Turn[]>([]);
  const [announce, setAnnounce] = useState("");
  const [busy, setBusy] = useState<"guided" | "typed" | null>(null);
  const [question, setQuestion] = useState("");
  const [refining, setRefining] = useState(!disclosureVersion);
  const [formKey, setFormKey] = useState(0);
  const last = useRef<{ products: boolean; topics: Topic[]; turnId: number; replied: boolean } | null>(null);
  const seq = useRef(0);
  const turnSeq = useRef(0);
  const inflight = useRef<{ controller: AbortController; turnId: number } | null>(null);
  const criteriaHeading = useRef<HTMLHeadingElement>(null);
  const typeField = useRef<HTMLInputElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const threadEnd = useRef<HTMLDivElement>(null);
  const m = nezaMessages[locale];
  const list = chips(criteria, m, locale);

  // Opening a product (or any other page) closes the window; the conversation stays.
  const [shownOn, setShownOn] = useState(pathname);
  if (shownOn !== pathname) {
    setShownOn(pathname);
    setOpen(false);
  }

  // Keep the newest message in view.
  useEffect(() => {
    if (!open) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    threadEnd.current?.scrollIntoView({ block: "end", behavior: reduce ? "auto" : "smooth" });
  }, [turns, refining, open]);

  const setReply = (turnId: number, reply: Reply, turnLocale?: NezaLocale) =>
    setTurns((all) =>
      all.map((t) =>
        t.id === turnId ? { ...t, reply, locale: turnLocale ?? t.locale } : t,
      ),
    );

  /** Cancels the turn in flight: its question is withdrawn and a late answer is ignored. */
  const cancelInflight = () => {
    seq.current++;
    const pending = inflight.current;
    inflight.current = null;
    pending?.controller.abort();
    if (pending) setTurns((all) => all.filter((t) => t.id !== pending.turnId));
    setBusy(null);
  };

  const run = useCallback(
    async (
      input: GuidedInput | TypedInput,
      turn: { ask: string } | { replace: number },
      after?: {
        focusCriteria?: boolean;
        onSuccess?: (code: TurnResult["code"]) => void;
      },
    ) => {
      // Only the latest turn may change the conversation: an earlier one is cancelled and
      // its late answer is discarded, so the newest criteria and language always win.
      if (inflight.current) {
        const pending = inflight.current;
        inflight.current = null;
        pending.controller.abort();
        setTurns((all) => all.filter((t) => t.id !== pending.turnId));
      }
      const id = ++seq.current;
      const controller = new AbortController();
      const turnId = "replace" in turn ? turn.replace : ++turnSeq.current;
      inflight.current = { controller, turnId };
      if ("ask" in turn)
        setTurns((all) => [
          ...all,
          { id: turnId, locale: input.locale, ask: turn.ask, reply: { kind: "pending" } },
        ]);
      else setReply(turnId, { kind: "pending" }, input.locale);
      setBusy(input.kind);
      const t = nezaMessages[input.locale];
      try {
        await ensureGuestSession();
        const raw = await api<TurnResult>("/neza/turn", {
          method: "POST",
          body: input,
          signal: controller.signal,
        });
        if (id !== seq.current) return;
        const view = toView(raw, input.locale);
        setCriteria(raw.criteria);
        setFormKey((k) => k + 1);
        setReply(turnId, { kind: "result", view }, input.locale);
        // What a language switch re-resolves: the same shelf search and topics. A written
        // answer or refusal (DR-113) would need a new paid call, so it stays as it was.
        last.current = {
          products: raw.match !== null,
          topics: [...new Set(raw.answers.map((a) => a.topic))],
          turnId,
          replied: raw.reply !== null,
        };
        if (view.code === "NOTICE_CHANGED") router.refresh();
        const n = view.cards.length;
        // One announcement per completed turn: the result count, else the outcome.
        // A shelf that could not be read, or evidence still missing, is never "no matches".
        // A written answer or refusal is read out first, then the result count.
        const replyText = view.reply
          ? view.reply.kind === "written"
            ? view.reply.text
            : t.refused[view.reply.reason]
          : "";
        const outcome =
          view.status !== null
            ? view.status !== "MATCHES"
              ? t.status[view.status]
              : n === 0
                ? t.count.zero
                : n === 1
                  ? t.count.one
                  : fill(t.count.other, { count: n })
            : view.code !== "OK"
              ? t.codes[view.code]
              : view.answers.length
                ? t.answersHeading
                : "";
        setAnnounce(
          [replyText, view.reply && view.status === null && view.code === "OK" ? "" : outcome]
            .filter(Boolean)
            .join(" "),
        );
        after?.onSuccess?.(raw.code);
        if (after?.focusCriteria)
          window.setTimeout(() => criteriaHeading.current?.focus(), 0);
      } catch (e) {
        if (id !== seq.current || (e as Error).name === "AbortError") return;
        const message =
          e instanceof ApiError
            ? e.status === 503
              ? t.errors.disabled
              : e.status === 429
                ? t.errors.rateLimited
                : e.status === 0
                  ? t.errors.network
                  : t.errors.generic
            : t.errors.generic;
        setReply(turnId, { kind: "error", text: message });
        setAnnounce(message);
      } finally {
        if (id === seq.current) {
          setBusy(null);
          inflight.current = null;
        }
      }
    },
    [router],
  );

  const guided = (
    interpretation: Interpretation,
    ask: string,
    options: { focusCriteria?: boolean } = {},
  ) =>
    run(
      { kind: "guided", locale, criteria, interpretation },
      { ask },
      { focusCriteria: options.focusCriteria },
    );

  function switchLanguage(next: NezaLocale) {
    if (next === locale) return;
    setLocale(next);
    // A turn still in flight was asked in the previous language: withdraw it, then answer
    // the last completed turn again in the new language, in place, unless Neza replied in
    // writing: that turn keeps its language and later turns use the new one.
    cancelInflight();
    const previous = last.current;
    if (previous && !previous.replied)
      void run(
        {
          kind: "guided",
          locale: next,
          criteria,
          interpretation: { products: previous.products, topics: previous.topics, unresolved: [] },
        },
        { replace: previous.turnId },
      );
  }

  function startOver() {
    cancelInflight();
    last.current = null;
    setCriteria({});
    setTurns([]);
    setQuestion("");
    setAnnounce("");
    setRefining(!disclosureVersion);
    setFormKey((k) => k + 1);
    window.setTimeout(() => (composer.current ?? titleRef.current)?.focus(), 0);
  }

  function openRefine() {
    setRefining(true);
    window.setTimeout(() => typeField.current?.focus(), 0);
  }

  function submitCriteria(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const set: Criteria = {};
    const remove: CriterionKey[] = [];
    for (const k of TEXT_FIELDS) {
      const v = String(data.get(k) ?? "")
        .trim()
        .slice(0, 80);
      if (v && v !== criteria[k]) set[k] = v;
      else if (!v && criteria[k]) remove.push(k);
    }
    const max = String(data.get("maxPrice") ?? "").replace(/\D/g, "");
    const inclusive = data.get("ceiling") === "upTo";
    if (max) {
      const rwf = Math.min(Number(max), 100_000_000);
      if (
        rwf !== criteria.maxPrice?.rwf ||
        inclusive !== criteria.maxPrice?.inclusive
      )
        set.maxPrice = { rwf, inclusive };
    } else if (criteria.maxPrice) remove.push("maxPrice");
    if (Object.keys(set).length || remove.length)
      sendEvent("CRITERION_EDIT", locale);
    const wanted = chips(edited(criteria, set, remove), m, locale).map((c) => c.label);
    if (disclosureVersion) setRefining(false);
    void guided(
      {
        ...(Object.keys(set).length ? { set } : {}),
        ...(remove.length ? { remove } : {}),
        products: true,
        topics: [],
        unresolved: [],
      },
      wanted.length ? wanted.join(" · ") : m.guided.findProduct,
    );
  }

  function removeCriterion(key: CriterionKey) {
    const label = list.find((c) => c.key === key)?.label ?? "";
    sendEvent("CRITERION_EDIT", locale);
    void guided(
      {
        remove: [key],
        products: last.current?.products ?? true,
        topics: last.current?.topics ?? [],
        unresolved: [],
      },
      fill(m.removeCriterion, { label }),
      { focusCriteria: true },
    );
  }

  function askTopic(topic: Topic, label: string) {
    void guided({ products: false, topics: [topic], unresolved: [] }, label);
  }

  function sendQuestion() {
    const text = question.trim();
    if (!text || !disclosureVersion || busy === "typed") return;
    void run(
      {
        kind: "typed",
        locale,
        criteria,
        question: text.slice(0, QUESTION_MAX),
        turnId: crypto.randomUUID(),
        disclosureVersion,
      },
      { ask: text.slice(0, QUESTION_MAX) },
      {
        // Keep the words when the shopper must re-read the notice or wait, so
        // nothing has to be retyped; clear them once Neza has handled the turn.
        onSuccess: (code) => {
          if (code !== "NOTICE_CHANGED" && code !== "TYPED_LIMIT")
            setQuestion("");
        },
      },
    );
  }

  function submitQuestion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    sendQuestion();
  }

  function composerKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Enter sends; Shift+Enter adds a line. Never while an input method is composing.
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      sendQuestion();
    }
  }

  const ids = {
    question: `${baseId}-question`,
    hint: `${baseId}-hint`,
    disclosure: `${baseId}-disclosure`,
  };
  const hidden = HIDDEN_ON.test(pathname ?? "");

  const topicButtons = (variant: "intro" | "dock") => (
    <ul
      className={variant === "intro" ? styles.topics : styles.topicRail}
      aria-label={m.guidedHeading}
    >
      <li>
        <button type="button" className={styles.topic} onClick={openRefine}>
          {m.guided.findProduct}
        </button>
      </li>
      {TOPICS.map(({ topic, key }) => (
        <li key={topic}>
          <button
            type="button"
            className={styles.topic}
            disabled={busy !== null}
            onClick={() => askTopic(topic, m.guided[key])}
          >
            {m.guided[key]}
          </button>
        </li>
      ))}
    </ul>
  );

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      {hidden ? null : (
        <Dialog.Trigger asChild>
          <button type="button" className={styles.launcher}>
            <span className={styles.launcherIcon} aria-hidden="true">
              <MessageCircle size={22} />
            </span>
            <span className={styles.launcherLabel}>{m.launcher}</span>
          </button>
        </Dialog.Trigger>
      )}
      <Dialog.Portal>
        <Dialog.Overlay className={styles.overlay} />
        <Dialog.Content
          className={styles.panel}
          lang={locale}
          aria-describedby={`${baseId}-identity`}
          onOpenAutoFocus={(e) => {
            // Start on the panel heading so a screen reader hears who Neza is first.
            e.preventDefault();
            titleRef.current?.focus();
          }}
        >
          <header className={styles.head}>
            <span className={styles.avatar} aria-hidden="true">
              <Sparkles size={18} />
            </span>
            <div className={styles.who}>
              <Dialog.Title ref={titleRef} className={styles.title} tabIndex={-1}>
                {m.title}
              </Dialog.Title>
              <p className={styles.role}>{m.role}</p>
            </div>
            <fieldset className={styles.language}>
              <legend className="visually-hidden">{m.language}</legend>
              {(["en", "fr"] as const).map((l) => (
                <label key={l} className={styles.languageChoice} lang={l}>
                  <input
                    type="radio"
                    name={`${baseId}-lang`}
                    value={l}
                    checked={locale === l}
                    onChange={() => switchLanguage(l)}
                    aria-label={m.languageNames[l]}
                  />
                  <span aria-hidden="true">{l.toUpperCase()}</span>
                </label>
              ))}
            </fieldset>
            <Dialog.Close asChild>
              <button type="button" className={styles.close} aria-label={m.close}>
                <X size={20} aria-hidden="true" />
              </button>
            </Dialog.Close>
          </header>

          <p className="visually-hidden" role="status" aria-live="polite">
            {announce}
          </p>

          <section
            className={styles.thread}
            aria-label={m.conversation}
            data-testid="neza-thread"
          >
            <div className={styles.neza}>
              <div className={styles.bubble}>
                <Dialog.Description id={`${baseId}-identity`}>{m.identity}</Dialog.Description>
                <p>{disclosureVersion ? m.prompt : m.promptGuided}</p>
              </div>
            </div>
            {turns.length === 0 ? topicButtons("intro") : null}

            {disclosureVersion ? (
              <div className={styles.neza}>
                <div id={ids.disclosure} className={styles.notice}>
                  <p className={styles.noticeTitle}>{m.disclosureTitle}</p>
                  <p>
                    {disclosureVersion === "openrouter-v2"
                      ? m.disclosureBodyHosted
                      : m.disclosureBody}
                  </p>
                  <p>{m.disclosureNoPrivate}</p>
                  <p className={styles.noticeLinks}>
                    <Link href="/help/privacy" onClick={() => setOpen(false)}>
                      {m.privacyLink}
                    </Link>
                    <Link href="/help#contact" onClick={() => setOpen(false)}>
                      {m.helpRoute}
                    </Link>
                  </p>
                </div>
              </div>
            ) : (
              <p className={styles.helpLine}>
                {m.helpRouteBody}{" "}
                <Link href="/help#contact" onClick={() => setOpen(false)}>
                  {m.helpRoute}
                </Link>
              </p>
            )}

            {turns.map((turn) => (
              <div key={turn.id} className={styles.turn}>
                <div className={styles.you} lang={turn.locale}>
                  <p className={styles.youBubble}>
                    <span className="visually-hidden">{nezaMessages[turn.locale].you}: </span>
                    {turn.ask}
                  </p>
                </div>
                <div className={styles.neza} lang={turn.locale}>
                  <ReplyBubble
                    reply={turn.reply}
                    criteria={criteria}
                    m={nezaMessages[turn.locale]}
                    locale={turn.locale}
                    baseId={`${baseId}-${turn.id}`}
                    isLatest={turn.id === turns[turns.length - 1]?.id}
                    onShowAnyway={() =>
                      removeCriterion(criteria.claims?.length ? "claims" : "exclusions")
                    }
                    onOpen={() => {
                      sendEvent("PRODUCT_OPEN", locale);
                      setOpen(false);
                    }}
                    onNavigate={() => setOpen(false)}
                  />
                </div>
              </div>
            ))}

            {refining ? (
              <div className={styles.neza}>
                <form
                  key={formKey}
                  className={styles.refine}
                  onSubmit={submitCriteria}
                  aria-labelledby={`${baseId}-refine`}
                >
                  <p id={`${baseId}-refine`} className={styles.refineTitle}>
                    {m.refine}
                  </p>
                  <p className={styles.muted}>{m.refineIntro}</p>
                  <div className={styles.fields}>
                    {TEXT_FIELDS.map((k) => (
                      <div key={k} className={styles.field}>
                        <label htmlFor={`${baseId}-${k}`}>{m.fields[k]}</label>
                        <input
                          id={`${baseId}-${k}`}
                          ref={k === "type" ? typeField : undefined}
                          name={k}
                          defaultValue={criteria[k] ?? ""}
                          maxLength={80}
                          autoComplete="off"
                        />
                      </div>
                    ))}
                    <div className={styles.field}>
                      <label htmlFor={`${baseId}-max`}>{m.fields.maxPrice}</label>
                      <input
                        id={`${baseId}-max`}
                        name="maxPrice"
                        inputMode="numeric"
                        pattern="[0-9 ,.]*"
                        defaultValue={criteria.maxPrice?.rwf ?? ""}
                        autoComplete="off"
                      />
                    </div>
                    <div className={styles.field}>
                      <label htmlFor={`${baseId}-ceiling`}>{m.fields.ceiling}</label>
                      <select
                        id={`${baseId}-ceiling`}
                        name="ceiling"
                        defaultValue={criteria.maxPrice?.inclusive ? "upTo" : "under"}
                      >
                        <option value="under">{m.fields.under}</option>
                        <option value="upTo">{m.fields.upTo}</option>
                      </select>
                    </div>
                  </div>
                  <Button
                    type="submit"
                    busy={busy === "guided"}
                    busyLabel={m.thinking}
                  >
                    {m.showMatches}
                  </Button>
                </form>
              </div>
            ) : null}
            <div ref={threadEnd} />
          </section>

          <div className={styles.dock}>
            {list.length ? (
              <div className={styles.criteria}>
                <div className={styles.criteriaHead}>
                  <h3
                    id={`${baseId}-criteria`}
                    ref={criteriaHeading}
                    tabIndex={-1}
                    className={styles.criteriaTitle}
                  >
                    {m.criteriaHeading}
                  </h3>
                  <button type="button" className={styles.textButton} onClick={startOver}>
                    <RotateCcw size={14} aria-hidden="true" />
                    {m.startOver}
                  </button>
                </div>
                <ul className={styles.chips} aria-labelledby={`${baseId}-criteria`}>
                  {list.map((c) => (
                    <li key={c.key} className={styles.chip}>
                      <span>{c.label}</span>
                      <button
                        type="button"
                        aria-label={fill(m.removeCriterion, { label: c.label })}
                        disabled={busy !== null}
                        onClick={() => removeCriterion(c.key)}
                      >
                        <X size={14} aria-hidden="true" />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ) : turns.length ? (
              <div className={styles.criteriaHead}>
                <h3
                  id={`${baseId}-criteria`}
                  ref={criteriaHeading}
                  tabIndex={-1}
                  className="visually-hidden"
                >
                  {m.criteriaHeading}
                </h3>
                <button type="button" className={styles.textButton} onClick={startOver}>
                  <RotateCcw size={14} aria-hidden="true" />
                  {m.startOver}
                </button>
              </div>
            ) : null}

            {turns.length ? topicButtons("dock") : null}

            {disclosureVersion ? (
              <form className={styles.composer} onSubmit={submitQuestion}>
                <button
                  type="button"
                  className={styles.refineToggle}
                  aria-label={m.refine}
                  aria-expanded={refining}
                  title={m.refine}
                  onClick={() => (refining ? setRefining(false) : openRefine())}
                >
                  <SlidersHorizontal size={18} aria-hidden="true" />
                </button>
                <label htmlFor={ids.question} className="visually-hidden">
                  {m.questionLabel}
                </label>
                <textarea
                  id={ids.question}
                  ref={composer}
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  onKeyDown={composerKey}
                  maxLength={QUESTION_MAX}
                  rows={1}
                  placeholder={m.questionHint}
                  aria-describedby={`${ids.hint} ${ids.disclosure}`}
                />
                <span id={ids.hint} className="visually-hidden">
                  {m.questionHint}
                </span>
                <button
                  type="submit"
                  className={styles.send}
                  aria-label={busy === "typed" ? m.sending : m.send}
                  disabled={!question.trim() || busy === "typed"}
                >
                  <ArrowUp size={20} aria-hidden="true" />
                </button>
              </form>
            ) : null}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Pages a refusal points to; health, internal and off-topic replies need none. */
function refusalLinks(reason: Refusal, m: NezaMessages): { href: string; label: string }[] {
  const support = { href: "/help#contact", label: m.contactSupport };
  switch (reason) {
    case "order":
      return [{ href: "/order-access", label: m.trackOrder }, support];
    case "privacy-request":
      return [{ href: "/help/privacy", label: m.privacyLink }, support];
    case "not-found":
      return [support];
    default:
      return [];
  }
}

function ShopReplyPart({
  reply,
  m,
  onNavigate,
}: {
  reply: ReplyView;
  m: NezaMessages;
  onNavigate: () => void;
}) {
  const links = reply.kind === "written" ? reply.sources : refusalLinks(reply.reason, m);
  return (
    <div className={styles.replyPart}>
      <p>{reply.kind === "written" ? reply.text : m.refused[reply.reason]}</p>
      {links.length ? (
        <div className={styles.sources}>
          {reply.kind === "written" ? <p className={styles.muted}>{m.written.sources}</p> : null}
          <ul>
            {links.map((link) => (
              <li key={link.href}>
                <Link href={link.href} onClick={onNavigate}>
                  {link.label}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {reply.kind === "written" ? <p className={styles.writtenNote}>{m.written.note}</p> : null}
    </div>
  );
}

function ReplyBubble({
  reply,
  criteria,
  m,
  locale,
  baseId,
  isLatest,
  onShowAnyway,
  onOpen,
  onNavigate,
}: {
  reply: Reply;
  criteria: Criteria;
  m: NezaMessages;
  locale: NezaLocale;
  baseId: string;
  isLatest: boolean;
  onShowAnyway: () => void;
  onOpen: () => void;
  onNavigate: () => void;
}) {
  if (reply.kind === "pending")
    return (
      <div className={styles.bubble}>
        <span className={styles.typing} aria-hidden="true">
          <span />
          <span />
          <span />
        </span>
        <span className="visually-hidden">{m.thinking}</span>
      </div>
    );
  if (reply.kind === "error")
    return (
      <div className={styles.bubble}>
        <p role="alert" className={styles.error}>
          {reply.text}
        </p>
      </div>
    );

  const result = reply.view;
  const n = result.cards.length;
  const lead =
    result.status === null
      ? null
      : result.status !== "MATCHES"
        ? m.status[result.status]
        : n === 0
          ? m.count.zero
          : n === 1
            ? m.count.one
            : fill(m.count.other, { count: n });
  const empty = result.code === "OK" && result.status === null && !result.answers.length && !result.reply;
  const codeText = result.code !== "OK" ? m.codes[result.code] : empty ? m.refused["not-found"] : null;
  const showAnyway =
    isLatest &&
    result.status === "MISSING_EVIDENCE" &&
    Boolean(criteria.claims?.length || criteria.exclusions?.length);

  return (
    <div className={styles.bubble}>
      {codeText ? <p>{codeText}</p> : null}
      {result.reply ? <ShopReplyPart reply={result.reply} m={m} onNavigate={onNavigate} /> : null}
      {result.status !== null ? (
        <section aria-labelledby={`${baseId}-results`} className={styles.replyPart}>
          <h3 id={`${baseId}-results`} className="visually-hidden">
            {m.resultsHeading}
          </h3>
          {lead ? <p>{lead}</p> : null}
          {showAnyway ? (
            <Button variant="secondary" onClick={onShowAnyway}>
              {m.showAnyway}
            </Button>
          ) : null}
          {n ? (
            <ul className={styles.cards}>
              {result.cards.map((c) => (
                <li key={c.variantId} className={styles.card}>
                  <p className={styles.brand}>{c.brand}</p>
                  <p className={styles.cardTitle}>{c.title}</p>
                  <p className={styles.option}>{fill(m.option, { label: c.optionLabel })}</p>
                  <p className={styles.price}>
                    <span className="tabular">{formatNezaRwf(c.priceRwf, locale)}</span>
                    <span className={styles.ok}>{m.available}</span>
                  </p>
                  {c.isDemo ? <p className={styles.muted}>{m.demo}</p> : null}
                  <Link href={c.href} className={styles.cardLink} onClick={onOpen}>
                    {fill(m.openProduct, { title: c.title })}
                  </Link>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
      {result.answers.length ? (
        <section aria-labelledby={`${baseId}-answers`} className={styles.replyPart}>
          <h3 id={`${baseId}-answers`} className="visually-hidden">
            {m.answersHeading}
          </h3>
          {result.answers.map((a) => (
            <div key={a.key} className={styles.answer}>
              {a.sourceLocale ? (
                <p className={styles.muted}>
                  {fill(m.translated, { language: m.languageInText[a.sourceLocale] })}
                </p>
              ) : null}
              <p>{a.text}</p>
              {a.link ? (
                <Link href={a.link.href} onClick={onNavigate}>
                  {a.link.label}
                </Link>
              ) : null}
            </div>
          ))}
        </section>
      ) : null}
    </div>
  );
}
