"use client";

import { useCallback, useId, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Dialog } from "radix-ui";
import { MessageCircleQuestionMark, RotateCcw, X } from "lucide-react";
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
import { toView, type ResultView } from "./view";
import styles from "./NezaPanel.module.css";

import type {
  Criteria,
  Interpretation,
  Topic,
  TurnInput,
  TurnResult,
} from "@/modules/neza/turn";

type CriterionKey = keyof Criteria;
type GuidedInput = Extract<TurnInput, { kind: "guided" }>;
type TypedInput = Extract<TurnInput, { kind: "typed" }>;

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

export function NezaPanel({
  disclosureVersion,
  placement,
}: {
  /** Null when no reviewed notice describes the processor: guided choices only. */
  disclosureVersion: string | null;
  placement: "shop" | "help";
}) {
  const router = useRouter();
  const baseId = useId();
  // Page memory only: kept while the dialog closes and reopens, lost on reload.
  const [open, setOpen] = useState(false);
  const [locale, setLocale] = useState<NezaLocale>("en");
  const [criteria, setCriteria] = useState<Criteria>({});
  const [result, setResult] = useState<ResultView | null>(null);
  const [announce, setAnnounce] = useState("");
  const [busy, setBusy] = useState<"guided" | "typed" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [question, setQuestion] = useState("");
  const [formKey, setFormKey] = useState(0);
  const last = useRef<{ products: boolean; topics: Topic[] } | null>(null);
  const seq = useRef(0);
  const inflight = useRef<AbortController | null>(null);
  const criteriaHeading = useRef<HTMLHeadingElement>(null);
  const typeField = useRef<HTMLInputElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const m = nezaMessages[locale];

  const run = useCallback(
    async (
      input: GuidedInput | TypedInput,
      after?: {
        focusCriteria?: boolean;
        onSuccess?: (code: TurnResult["code"]) => void;
      },
    ) => {
      // Only the latest turn may change the panel: an earlier one is aborted and its
      // late answer is discarded, so the newest criteria and language always win.
      const id = ++seq.current;
      inflight.current?.abort();
      const controller = new AbortController();
      inflight.current = controller;
      setBusy(input.kind);
      setError(null);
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
        setResult(view);
        // What a language switch re-resolves: the same shelf search and topics.
        last.current = {
          products: raw.match !== null,
          topics: [...new Set(raw.answers.map((a) => a.topic))],
        };
        if (view.code === "NOTICE_CHANGED") router.refresh();
        const n = view.cards.length;
        // One announcement per completed turn: the result count, else the outcome.
        // A shelf that could not be read, or evidence still missing, is never "no matches".
        setAnnounce(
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
                : "",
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
        setError(message);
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
    options: { locale?: NezaLocale; focusCriteria?: boolean } = {},
  ) =>
    run(
      {
        kind: "guided",
        locale: options.locale ?? locale,
        criteria,
        interpretation,
      },
      { focusCriteria: options.focusCriteria },
    );

  function switchLanguage(next: NezaLocale) {
    if (next === locale) return;
    setLocale(next);
    // An answer still in flight was asked for in the previous language: drop it and
    // re-resolve the same confirmed criteria and topics locally in the new language.
    seq.current++;
    inflight.current?.abort();
    inflight.current = null;
    setBusy(null);
    setError(null);
    if (last.current)
      void run({
        kind: "guided",
        locale: next,
        criteria,
        interpretation: { ...last.current, unresolved: [] },
      });
  }

  function startOver() {
    seq.current++;
    inflight.current?.abort();
    inflight.current = null;
    last.current = null;
    setBusy(null);
    setError(null);
    setCriteria({});
    setResult(null);
    setQuestion("");
    setAnnounce("");
    setFormKey((k) => k + 1);
    window.setTimeout(() => criteriaHeading.current?.focus(), 0);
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
    void guided({
      ...(Object.keys(set).length ? { set } : {}),
      ...(remove.length ? { remove } : {}),
      products: true,
      topics: [],
      unresolved: [],
    });
  }

  function removeCriterion(key: CriterionKey) {
    sendEvent("CRITERION_EDIT", locale);
    void guided(
      {
        remove: [key],
        products: last.current?.products ?? true,
        topics: last.current?.topics ?? [],
        unresolved: [],
      },
      { focusCriteria: true },
    );
  }

  function submitQuestion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = question.trim();
    if (!text || !disclosureVersion) return;
    void run(
      {
        kind: "typed",
        locale,
        criteria,
        question: text.slice(0, QUESTION_MAX),
        turnId: crypto.randomUUID(),
        disclosureVersion,
      },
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

  const list = chips(criteria, m, locale);
  const showAnyway =
    result?.status === "MISSING_EVIDENCE" &&
    (criteria.claims?.length || criteria.exclusions?.length);
  const ids = {
    question: `${baseId}-question`,
    hint: `${baseId}-hint`,
    disclosure: `${baseId}-disclosure`,
  };

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <Button
          variant="secondary"
          className={styles.launcher}
          data-placement={placement}
        >
          <MessageCircleQuestionMark size={18} aria-hidden="true" />
          {nezaMessages.en.launcher}
        </Button>
      </Dialog.Trigger>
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
          <div className={styles.head}>
            <Dialog.Title ref={titleRef} className={styles.title} tabIndex={-1}>
              {m.title}
            </Dialog.Title>
            <div className={styles.headActions}>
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
                    />
                    <span>{m.languageNames[l]}</span>
                  </label>
                ))}
              </fieldset>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className={styles.close}
                  aria-label={m.close}
                >
                  <X size={22} aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>
          </div>
          <Dialog.Description
            id={`${baseId}-identity`}
            className={styles.identity}
          >
            {m.identity}
          </Dialog.Description>

          <div className={styles.scroll}>
            <p className="visually-hidden" role="status" aria-live="polite">
              {announce}
            </p>

            <section
              aria-labelledby={`${baseId}-guided`}
              className={styles.section}
            >
              <h3 id={`${baseId}-guided`} className={styles.sectionTitle}>
                {m.guidedHeading}
              </h3>
              <ul className={styles.guided}>
                <li>
                  <button
                    type="button"
                    className={styles.guidedChoice}
                    onClick={() => typeField.current?.focus()}
                  >
                    {m.guided.findProduct}
                  </button>
                </li>
                {TOPICS.map(({ topic, key }) => (
                  <li key={topic}>
                    <button
                      type="button"
                      className={styles.guidedChoice}
                      disabled={busy !== null}
                      onClick={() =>
                        void guided({
                          products: false,
                          topics: [topic],
                          unresolved: [],
                        })
                      }
                    >
                      {m.guided[key]}
                    </button>
                  </li>
                ))}
              </ul>
            </section>

            <section
              aria-labelledby={`${baseId}-criteria`}
              className={styles.section}
            >
              <div className={styles.sectionHead}>
                <h3
                  id={`${baseId}-criteria`}
                  ref={criteriaHeading}
                  tabIndex={-1}
                  className={styles.sectionTitle}
                >
                  {m.criteriaHeading}
                </h3>
                {list.length || result ? (
                  <button
                    type="button"
                    className={styles.textButton}
                    onClick={startOver}
                  >
                    <RotateCcw size={15} aria-hidden="true" />
                    {m.startOver}
                  </button>
                ) : null}
              </div>
              {list.length ? (
                <ul className={styles.chips}>
                  {list.map((c) => (
                    <li key={c.key} className={styles.chip}>
                      <span>{c.label}</span>
                      <button
                        type="button"
                        aria-label={fill(m.removeCriterion, { label: c.label })}
                        disabled={busy !== null}
                        onClick={() => removeCriterion(c.key)}
                      >
                        <X size={15} aria-hidden="true" />
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className={styles.muted}>{m.criteriaEmpty}</p>
              )}
              <form
                key={formKey}
                className={styles.criteriaForm}
                onSubmit={submitCriteria}
              >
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
                  <label htmlFor={`${baseId}-ceiling`}>
                    {m.fields.ceiling}
                  </label>
                  <select
                    id={`${baseId}-ceiling`}
                    name="ceiling"
                    defaultValue={
                      criteria.maxPrice?.inclusive ? "upTo" : "under"
                    }
                  >
                    <option value="under">{m.fields.under}</option>
                    <option value="upTo">{m.fields.upTo}</option>
                  </select>
                </div>
                <Button
                  type="submit"
                  className={styles.wide}
                  busy={busy === "guided"}
                  busyLabel={m.thinking}
                >
                  {m.showMatches}
                </Button>
              </form>
            </section>

            {error ? (
              <p role="alert" className={styles.error}>
                {error}
              </p>
            ) : null}

            {result ? (
              <ResultBlock
                result={result}
                m={m}
                locale={locale}
                baseId={baseId}
                showAnyway={Boolean(showAnyway)}
                onShowAnyway={() =>
                  removeCriterion(
                    criteria.claims?.length ? "claims" : "exclusions",
                  )
                }
                onOpen={() => sendEvent("PRODUCT_OPEN", locale)}
              />
            ) : null}

            {disclosureVersion ? (
              <section
                aria-labelledby={`${baseId}-ask`}
                className={styles.section}
              >
                <h3 id={`${baseId}-ask`} className={styles.sectionTitle}>
                  {m.askHeading}
                </h3>
                <div id={ids.disclosure} className={styles.disclosure}>
                  <p className={styles.disclosureTitle}>{m.disclosureTitle}</p>
                  <p>
                    {disclosureVersion === "openrouter-v1"
                      ? m.disclosureBodyHosted
                      : m.disclosureBody}
                  </p>
                  <p>{m.disclosureNoPrivate}</p>
                  <Link href="/help/privacy">{m.privacyLink}</Link>
                </div>
                <form className={styles.ask} onSubmit={submitQuestion}>
                  <label htmlFor={ids.question}>{m.questionLabel}</label>
                  <textarea
                    id={ids.question}
                    value={question}
                    onChange={(e) => setQuestion(e.target.value)}
                    maxLength={QUESTION_MAX}
                    rows={2}
                    aria-describedby={`${ids.hint} ${ids.disclosure}`}
                  />
                  <p id={ids.hint} className={styles.muted}>
                    {m.questionHint}
                  </p>
                  <Button
                    type="submit"
                    variant="primary"
                    disabled={!question.trim()}
                    busy={busy === "typed"}
                    busyLabel={m.sending}
                  >
                    {m.send}
                  </Button>
                </form>
              </section>
            ) : null}

            <div className={styles.helpRoute}>
              <p>{m.helpRouteBody}</p>
              <Link href="/help#contact">{m.helpRoute}</Link>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function ResultBlock({
  result,
  m,
  locale,
  baseId,
  showAnyway,
  onShowAnyway,
  onOpen,
}: {
  result: ResultView;
  m: NezaMessages;
  locale: NezaLocale;
  baseId: string;
  showAnyway: boolean;
  onShowAnyway: () => void;
  onOpen: () => void;
}) {
  const statusText =
    result.status && result.status !== "MATCHES"
      ? m.status[result.status]
      : null;
  const codeText = result.code !== "OK" ? m.codes[result.code] : null;
  return (
    <>
      {codeText ? <p className={styles.notice}>{codeText}</p> : null}
      {result.status !== null ? (
        <section
          aria-labelledby={`${baseId}-results`}
          className={styles.section}
        >
          <h3 id={`${baseId}-results`} className={styles.sectionTitle}>
            {m.resultsHeading}
          </h3>
          {statusText ? <p className={styles.notice}>{statusText}</p> : null}
          {showAnyway ? (
            <Button variant="secondary" onClick={onShowAnyway}>
              {m.showAnyway}
            </Button>
          ) : null}
          {result.cards.length ? (
            <ul className={styles.cards}>
              {result.cards.map((c) => (
                <li key={c.variantId} className={styles.card}>
                  <p className={styles.brand}>{c.brand}</p>
                  <p className={styles.cardTitle}>{c.title}</p>
                  <p>{fill(m.option, { label: c.optionLabel })}</p>
                  <p className={styles.price}>
                    <span className="tabular">
                      {formatNezaRwf(c.priceRwf, locale)}
                    </span>
                    <span className={styles.ok}>{m.available}</span>
                  </p>
                  {c.isDemo ? <p className={styles.muted}>{m.demo}</p> : null}
                  <Link
                    href={c.href}
                    className={styles.cardLink}
                    onClick={onOpen}
                  >
                    {fill(m.openProduct, { title: c.title })}
                  </Link>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
      {result.answers.length ? (
        <section
          aria-labelledby={`${baseId}-answers`}
          className={styles.section}
        >
          <h3 id={`${baseId}-answers`} className={styles.sectionTitle}>
            {m.answersHeading}
          </h3>
          {result.answers.map((a) => (
            <article key={a.key} className={styles.answer}>
              {a.sourceLocale ? (
                <p className={styles.muted}>
                  {fill(m.translated, {
                    language: m.languageInText[a.sourceLocale],
                  })}
                </p>
              ) : null}
              <p>{a.text}</p>
              {a.link ? <Link href={a.link.href}>{a.link.label}</Link> : null}
            </article>
          ))}
        </section>
      ) : null}
    </>
  );
}
