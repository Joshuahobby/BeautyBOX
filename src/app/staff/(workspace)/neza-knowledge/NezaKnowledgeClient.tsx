"use client";

import { useRef, useState, type FormEvent } from "react";
import { AlertDialog, Dialog } from "radix-ui";
import { Plus } from "lucide-react";
import { announceStaff } from "@/components/staff/StaffAnnouncer";
import { StatusPill } from "@/components/staff/StatusPill";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextAreaField, TextField } from "@/components/ui/TextField";
import { api, ApiError, isDefiniteRejection, newIdempotencyKey } from "@/lib/api-client";
import { formatKigaliDateTime } from "@/messages";
import type { Locale } from "@/modules/neza/chat";
import type { KnowledgeCounters, KnowledgeEntryView } from "@/modules/neza/knowledge-admin";
import {
  KNOWLEDGE_TEXT_MESSAGES,
  NEZA_KNOWLEDGE_LIMITS,
  NEZA_KNOWLEDGE_STATUSES,
  NEZA_KNOWLEDGE_TOPICS,
  knowledgeHrefSchema,
  knowledgeTextProblem,
  normalizeKnowledgeBody,
  type NezaKnowledgeStatus,
  type NezaKnowledgeTopic,
} from "@/modules/neza/knowledge-schemas";
import type { MetricEvent } from "@/modules/neza/metrics";
import { hasSensitiveIdentifier, SENSITIVE_REASON_MESSAGE } from "@/modules/shared/sensitive-text";
import staff from "@/components/staff/Staff.module.css";
import vendors from "@/components/staff/Vendors.module.css";
import fields from "@/components/ui/Field.module.css";
import styles from "./NezaKnowledge.module.css";

// Staff → Neza knowledge (Phase 2 M3c, CC-56). What the screen offers and sends is decided by the
// helpers below, which are plain functions and tested on their own. Every check here is a courtesy:
// the staff API checks the role, the version and the words again, whatever this screen sent.

// ---------------------------------------------------------------- labels

const LOCALES = ["en", "fr"] as const satisfies readonly Locale[];

export const LOCALE_LABEL: Record<Locale, string> = { en: "English", fr: "French" };

export const TOPIC_LABEL: Record<NezaKnowledgeTopic, string> = {
  DELIVERY: "Delivery",
  PAYMENT: "Payment",
  RETURNS: "Returns",
  MARKETPLACE: "Marketplace",
  SHOPS: "Shops",
  SELLERS: "Sellers",
  POLICY: "Policies",
  FAQ: "Common questions",
};

export const STATUS_LABEL: Record<NezaKnowledgeStatus, string> = { DRAFT: "Draft", PUBLISHED: "Published", ARCHIVED: "Archived" };

/** What staff may do with an entry now: an archived entry is published again before it is edited. */
export function entryActions(entry: Pick<KnowledgeEntryView, "status">): { edit: boolean; publish: "Publish" | "Publish again" | null; archive: boolean } {
  return {
    edit: entry.status !== "ARCHIVED",
    publish: entry.status === "DRAFT" ? "Publish" : entry.status === "ARCHIVED" ? "Publish again" : null,
    archive: entry.status !== "ARCHIVED",
  };
}

export const otherLocale = (locale: Locale): Locale => (locale === "en" ? "fr" : "en");

/** True when the list on screen already holds this short name in this language. */
export function hasVersion(items: readonly Pick<KnowledgeEntryView, "slug" | "locale">[], slug: string, locale: Locale): boolean {
  return items.some((item) => item.slug === slug && item.locale === locale);
}

// ---------------------------------------------------------------- list

export type KnowledgeFilters = { locale: Locale | ""; status: NezaKnowledgeStatus | ""; topic: NezaKnowledgeTopic | "" };
export const NO_FILTERS: KnowledgeFilters = { locale: "", status: "", topic: "" };

/** GET /staff/neza-knowledge with the chosen filters. Only the filters the API knows are sent. */
export function knowledgeListPath(filters: KnowledgeFilters, cursor: string | null = null): string {
  const params = new URLSearchParams();
  if (filters.locale) params.set("locale", filters.locale);
  if (filters.status) params.set("status", filters.status);
  if (filters.topic) params.set("topic", filters.topic);
  if (cursor) params.set("cursor", cursor);
  const query = params.toString();
  return "/staff/neza-knowledge" + (query ? "?" + query : "");
}

export function matchesFilters(entry: Pick<KnowledgeEntryView, "locale" | "status" | "topic">, filters: KnowledgeFilters): boolean {
  return (!filters.locale || entry.locale === filters.locale) && (!filters.status || entry.status === filters.status) && (!filters.topic || entry.topic === filters.topic);
}

/**
 * The list after an entry was created or changed: the entry leads it, as the latest change does on
 * the server, or leaves it when it no longer matches the filters (a draft published while the list
 * shows drafts, for example).
 */
export function applyEntry(items: readonly KnowledgeEntryView[], entry: KnowledgeEntryView, filters: KnowledgeFilters): KnowledgeEntryView[] {
  const rest = items.filter((item) => item.id !== entry.id);
  return matchesFilters(entry, filters) ? [entry, ...rest] : rest;
}

/** The next page added to the list. An entry that moved between two reads is kept once, as first read. */
export function mergePage(items: readonly KnowledgeEntryView[], page: readonly KnowledgeEntryView[]): KnowledgeEntryView[] {
  const seen = new Set(items.map((item) => item.id));
  return [...items, ...page.filter((item) => !seen.has(item.id))];
}

export function entryCountLabel(count: number, more: boolean): string {
  if (count === 0) return "No entries";
  return `${more ? "First " : ""}${count} ${count === 1 ? "entry" : "entries"}`;
}

// ---------------------------------------------------------------- counters

export const COUNTER_DAYS = [7, 14, 30, 90] as const;
export type CounterDays = (typeof COUNTER_DAYS)[number];

const DAY_MS = 86_400_000;
const utcDay = (date: Date) => date.toISOString().slice(0, 10);

/** The last `days` UTC days, the day of `now` included. */
export function counterRange(days: CounterDays, now: Date): { from: string; to: string } {
  return { from: utcDay(new Date(now.getTime() - (days - 1) * DAY_MS)), to: utcDay(now) };
}

export function countersPath(days: CounterDays, now: Date): string {
  const { from, to } = counterRange(days, now);
  return `/staff/neza-knowledge/counters?from=${from}&to=${to}`;
}

/** How many days a counter answer covers, both days included; null when it is not one of the choices. */
export function daysCovered(counters: Pick<KnowledgeCounters, "from" | "to">): CounterDays | null {
  const span = Math.round((Date.parse(`${counters.to}T00:00:00Z`) - Date.parse(`${counters.from}T00:00:00Z`)) / DAY_MS) + 1;
  return COUNTER_DAYS.find((days) => days === span) ?? null;
}

/** The counters staff read first, in this order. The API counts each as zero when nothing happened. */
export const SUMMARY_EVENTS = [
  "MESSAGE_ANSWERED",
  "MESSAGE_FIXED",
  "NOT_SURE",
  "HANDOVER",
  "ZERO_MATCH_CATEGORY",
  "VENDOR_ONBOARDING",
  "MESSAGE_UNAVAILABLE",
  "PRODUCT_OPEN",
  "ORDER_CHECK",
  "PERSON_OPEN",
] as const satisfies readonly MetricEvent[];

export const EVENT_LABEL: Record<MetricEvent, string> = {
  MESSAGE_ANSWERED: "Answered by Neza",
  MESSAGE_FIXED: "Answered with fixed wording",
  MESSAGE_UNAVAILABLE: "Neza was unavailable",
  PRODUCT_OPEN: "Products opened from the chat",
  ORDER_CHECK: "Order checks",
  PERSON_OPEN: "Contact details opened",
  NOT_SURE: "Neza was not sure",
  HANDOVER: "Handed over to the team",
  ZERO_MATCH_CATEGORY: "Searches with no match",
  VENDOR_ONBOARDING: "Questions about selling",
  CRITERION_EDIT: "Search changes (earlier pilot)",
  GUIDED_FALLBACK: "Guided fallbacks (earlier pilot)",
  UNRESOLVED_TOPIC: "Unanswered topics (earlier pilot)",
  TURN_COMPLETED: "Turns completed (earlier pilot)",
};

const plainCode = (code: string) => {
  const words = code.toLowerCase().replace(/[_-]+/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : "Other";
};

/**
 * One line per counter, a zero where nothing was counted. The earlier pilot's counters are listed
 * only for a range in which they were counted.
 */
export function counterSummary(counters: Pick<KnowledgeCounters, "totals"> | null): { event: string; label: string; count: number }[] {
  const counted = new Map<string, number>();
  for (const total of counters?.totals ?? []) {
    if (Number.isFinite(total.count) && total.count > 0) counted.set(total.event, (counted.get(total.event) ?? 0) + Math.trunc(total.count));
  }
  const first: readonly string[] = SUMMARY_EVENTS;
  const others = [...counted.keys()].filter((event) => !first.includes(event)).sort();
  return [...first, ...others].map((event) => ({
    event,
    label: (EVENT_LABEL as Record<string, string | undefined>)[event] ?? plainCode(event),
    count: counted.get(event) ?? 0,
  }));
}

/** The category codes shoppers searched most without a match, the most searched first. */
export function topNoMatchCategories(counters: Pick<KnowledgeCounters, "items"> | null, limit = 5): { topic: string; label: string; count: number }[] {
  const byTopic = new Map<string, number>();
  for (const item of counters?.items ?? []) {
    if (item.event === "ZERO_MATCH_CATEGORY" && item.topic && item.count > 0) byTopic.set(item.topic, (byTopic.get(item.topic) ?? 0) + item.count);
  }
  return [...byTopic.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, Math.max(0, limit))
    .map(([topic, count]) => ({ topic, label: plainCode(topic), count }));
}

const countFormat = new Intl.NumberFormat("en-US");
export const formatCount = (count: number) => countFormat.format(count);

const utcDayFormat = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" });
/** "2026-12-23" as "23 Dec 2026". */
export function formatUtcDay(day: string): string {
  const at = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(at.getTime()) ? day : utcDayFormat.format(at);
}

// ---------------------------------------------------------------- forms

export type KnowledgeForm = {
  slug: string;
  locale: Locale;
  topic: NezaKnowledgeTopic;
  title: string;
  body: string;
  ctaHref: string;
  ctaLabel: string;
  reason: string;
};

export function newKnowledgeForm(preset: Partial<KnowledgeForm> = {}): KnowledgeForm {
  return { slug: "", locale: "en", topic: "FAQ", title: "", body: "", ctaHref: "", ctaLabel: "", reason: "", ...preset };
}

export function formOf(entry: KnowledgeEntryView): KnowledgeForm {
  return {
    slug: entry.slug,
    locale: entry.locale,
    topic: entry.topic,
    title: entry.title,
    body: entry.body,
    ctaHref: entry.ctaHref ?? "",
    ctaLabel: entry.ctaLabel ?? "",
    reason: "",
  };
}

const { slug: SLUG, title: TITLE, body: BODY, ctaHref: HREF, ctaLabel: LABEL, reason: REASON } = NEZA_KNOWLEDGE_LIMITS;
const SLUG_SHAPE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Why a reason cannot be sent, or null. The audit trail keeps it, so it holds no personal details. */
export function reasonProblem(value: string): string | null {
  const reason = value.trim();
  if (reason.length < REASON.min) return "Give a reason for the change.";
  if (reason.length > REASON.max) return `Keep the reason to ${REASON.max} characters or fewer.`;
  return hasSensitiveIdentifier(reason) ? SENSITIVE_REASON_MESSAGE : null;
}

function lengthProblem(text: string, limits: { min: number; max: number }): string | null {
  if (text.length < limits.min) return text.length === 0 ? "Required." : `Write at least ${limits.min} characters.`;
  return text.length > limits.max ? `Keep this to ${formatCount(limits.max)} characters or fewer.` : null;
}

/** What is wrong with an entry's details, by field. The same limits and text rules as the staff API. */
export function knowledgeFormErrors(form: KnowledgeForm, mode: "create" | "edit"): Record<string, string> {
  const errors: Record<string, string> = {};
  const put = (field: string, problem: string | null) => {
    if (problem) errors[field] = problem;
  };
  if (mode === "create") {
    const slug = form.slug.trim();
    put("slug", lengthProblem(slug, SLUG) ?? (SLUG_SHAPE.test(slug) ? null : "Use lowercase letters, numbers and single hyphens, such as delivery-times."));
  }
  const title = form.title.trim();
  put("title", lengthProblem(title, TITLE) ?? knowledgeTextProblem(title));
  const body = normalizeKnowledgeBody(form.body);
  put("body", lengthProblem(body, BODY) ?? knowledgeTextProblem(body, { multiline: true }));
  const href = form.ctaHref.trim();
  const label = form.ctaLabel.trim();
  if (href && !knowledgeHrefSchema.safeParse(href).success) {
    put("ctaHref", href.length > HREF.max ? `Keep the link to ${HREF.max} characters or fewer.` : "Use the address of a page on this site, starting with one slash, such as /help/delivery.");
  }
  if (label) put("ctaLabel", lengthProblem(label, LABEL) ?? knowledgeTextProblem(label));
  if (Boolean(href) !== Boolean(label)) put(href ? "ctaLabel" : "ctaHref", KNOWLEDGE_TEXT_MESSAGES.ctaPair);
  if (mode === "edit") put("reason", reasonProblem(form.reason));
  return errors;
}

export type KnowledgeTarget =
  | { mode: "create"; preset?: Partial<KnowledgeForm> }
  | { mode: "edit" | "publish" | "archive"; entry: KnowledgeEntryView };

export type KnowledgeRequest = { path: string; method: "POST" | "PATCH"; body: Record<string, unknown> };

/**
 * The request a dialog sends, or what must be corrected first. A change always carries the version
 * of the entry as it was opened, never a newer one, so a change made meanwhile is refused (409)
 * instead of being overwritten. An edit sends only the details that changed.
 */
export function buildKnowledgeRequest(target: KnowledgeTarget, form: KnowledgeForm): { ok: true; request: KnowledgeRequest } | { ok: false; errors: Record<string, string> } {
  if (target.mode === "publish" || target.mode === "archive") {
    const problem = reasonProblem(form.reason);
    if (problem) return { ok: false, errors: { reason: problem } };
    return {
      ok: true,
      request: {
        path: `/staff/neza-knowledge/${target.entry.id}/${target.mode}`,
        method: "POST",
        body: { expectedVersion: target.entry.version, reason: form.reason.trim() },
      },
    };
  }
  const errors = knowledgeFormErrors(form, target.mode);
  if (Object.keys(errors).length) return { ok: false, errors };
  const title = form.title.trim();
  const body = normalizeKnowledgeBody(form.body);
  const ctaHref = form.ctaHref.trim() || null;
  const ctaLabel = form.ctaLabel.trim() || null;
  if (target.mode === "create") {
    return {
      ok: true,
      request: { path: "/staff/neza-knowledge", method: "POST", body: { slug: form.slug.trim(), locale: form.locale, topic: form.topic, title, body, ctaHref, ctaLabel } },
    };
  }
  const { entry } = target;
  const changes: Record<string, unknown> = {};
  if (form.topic !== entry.topic) changes.topic = form.topic;
  if (title !== entry.title) changes.title = title;
  if (body !== entry.body) changes.body = body;
  if (ctaHref !== entry.ctaHref) changes.ctaHref = ctaHref;
  if (ctaLabel !== entry.ctaLabel) changes.ctaLabel = ctaLabel;
  if (Object.keys(changes).length === 0) return { ok: false, errors: { form: "Change at least one detail before saving." } };
  return {
    ok: true,
    request: { path: `/staff/neza-knowledge/${entry.id}`, method: "PATCH", body: { expectedVersion: entry.version, reason: form.reason.trim(), ...changes } },
  };
}

export const CONFLICT_GUIDANCE = "Someone changed this entry after you opened it, so nothing was saved. Reload the entries to see the latest version, then make your change again.";
const UNCERTAIN_GUIDANCE = "We could not confirm whether that was saved. Send it again to check: the same request is sent, so nothing is saved twice.";

export type KnowledgeFailure = {
  message: string;
  /** 409 VERSION_CONFLICT: the entry on screen is out of date, and sending again cannot succeed. */
  conflict: boolean;
  /** No clear answer: the request may have been applied, so the same request (and key) is sent again. */
  uncertain: boolean;
  fieldErrors: Record<string, string>;
};

/** What to tell staff after a refused or unanswered request. */
export function describeKnowledgeFailure(error: unknown): KnowledgeFailure {
  if (!(error instanceof ApiError)) return { message: "Something went wrong. Please try again.", conflict: false, uncertain: true, fieldErrors: {} };
  if (error.code === "VERSION_CONFLICT") return { message: CONFLICT_GUIDANCE, conflict: true, uncertain: false, fieldErrors: {} };
  if (!isDefiniteRejection(error)) return { message: UNCERTAIN_GUIDANCE, conflict: false, uncertain: true, fieldErrors: {} };
  return { message: error.message, conflict: false, uncertain: false, fieldErrors: Object.fromEntries(error.fieldErrors.map((field) => [field.field, field.message])) };
}

// ---------------------------------------------------------------- dialog

const FRAME = {
  dialog: { Root: Dialog.Root, Portal: Dialog.Portal, Overlay: Dialog.Overlay, Content: Dialog.Content, Title: Dialog.Title, Close: Dialog.Close },
  alert: { Root: AlertDialog.Root, Portal: AlertDialog.Portal, Overlay: AlertDialog.Overlay, Content: AlertDialog.Content, Title: AlertDialog.Title, Close: AlertDialog.Cancel },
} as const;

const DIALOG_COPY = {
  create: { title: "New entry", confirm: "Save draft", done: "Draft saved" },
  edit: { title: "Edit entry", confirm: "Save changes", done: "Changes saved" },
  publish: { title: "Publish this entry", confirm: "Publish", done: "Published" },
  archive: { title: "Archive this entry", confirm: "Archive", done: "Archived" },
} as const;

const FIELD_ORDER = ["slug", "title", "body", "ctaHref", "ctaLabel", "reason"] as const;

function KnowledgeDialog({
  target,
  onClose,
  onDone,
}: {
  target: KnowledgeTarget;
  /** `stale` is true when the list may no longer match the server (a conflict, or a save with no clear answer). */
  onClose: (stale: boolean) => void;
  onDone: (entry: KnowledgeEntryView, message: string) => void;
}) {
  const [form, setForm] = useState<KnowledgeForm>(() => (target.mode === "create" ? newKnowledgeForm(target.preset) : formOf(target.entry)));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<Pick<KnowledgeFailure, "message" | "conflict" | "uncertain"> | null>(null);
  const [busy, setBusy] = useState(false);
  // One request and one key per intent: kept while the outcome is unknown, so a retry cannot apply twice.
  const intent = useRef<(KnowledgeRequest & { key: string }) | null>(null);
  const set = <K extends keyof KnowledgeForm>(key: K, value: KnowledgeForm[K]) => setForm((current) => ({ ...current, [key]: value }));

  const copy = DIALOG_COPY[target.mode];
  const entry = target.mode === "create" ? null : target.entry;
  const transition = target.mode === "publish" || target.mode === "archive";
  const Frame = FRAME[transition ? "alert" : "dialog"];
  const conflict = failure?.conflict ?? false;
  const uncertain = failure?.uncertain ?? false;
  const locked = busy || conflict || uncertain;
  const bodyLength = normalizeKnowledgeBody(form.body).length;

  function focusFirst(fieldErrors: Record<string, string>) {
    const first = FIELD_ORDER.find((field) => fieldErrors[field]);
    if (first) requestAnimationFrame(() => document.getElementById(`nk-${first}`)?.focus());
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || conflict) return;
    let request = intent.current;
    if (!request) {
      const built = buildKnowledgeRequest(target, form);
      if (!built.ok) {
        setErrors(built.errors);
        setFailure(null);
        focusFirst(built.errors);
        return;
      }
      request = intent.current = { ...built.request, key: newIdempotencyKey() };
    }
    setBusy(true);
    setErrors({});
    setFailure(null);
    try {
      const saved = await api<KnowledgeEntryView>(request.path, { method: request.method, idempotencyKey: request.key, body: request.body });
      intent.current = null;
      onDone(saved, `${copy.done}: ${saved.title} (${LOCALE_LABEL[saved.locale]}).`);
    } catch (error) {
      const described = describeKnowledgeFailure(error);
      if (!described.uncertain) intent.current = null;
      setFailure(described);
      setErrors(described.fieldErrors);
      focusFirst(described.fieldErrors);
      setBusy(false);
    }
  }

  return (
    <Frame.Root
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose(conflict || uncertain);
      }}
    >
      <Frame.Portal>
        <Frame.Overlay className={staff.dialogOverlay} />
        <Frame.Content className={staff.dialog} aria-describedby="nk-summary">
          <Frame.Title className="section-title">{copy.title}</Frame.Title>
          <div id="nk-summary" className={styles.summary}>
            {target.mode === "create" ? (
              <p>Neza does not read a draft. Publish it when the words are ready.</p>
            ) : (
              <dl className={styles.facts}>
                <dt>Title</dt>
                <dd lang={entry!.locale}>{entry!.title}</dd>
                <dt>Language</dt>
                <dd>{LOCALE_LABEL[entry!.locale]}</dd>
                <dt>Short name</dt>
                <dd>{entry!.slug}</dd>
                <dt>Status</dt>
                <dd>{STATUS_LABEL[entry!.status]}</dd>
              </dl>
            )}
            {target.mode === "edit" && entry!.status === "PUBLISHED" ? <p>This entry is published: Neza uses your changes as soon as you save.</p> : null}
            {target.mode === "publish" ? <p>Neza may answer shoppers from this entry as soon as it is published.</p> : null}
            {target.mode === "archive" ? <p>Neza stops answering from this entry at once. You can publish it again later.</p> : null}
          </div>

          <form className={staff.formGrid} onSubmit={submit} noValidate>
            {transition ? null : (
              <>
                {target.mode === "create" ? (
                  <>
                    <div className={fields.field}>
                      <label htmlFor="nk-locale" className={fields.label}>
                        Language
                      </label>
                      <select id="nk-locale" className={`${staff.selectField} ${styles.select}`} value={form.locale} disabled={locked} onChange={(e) => set("locale", e.target.value === "fr" ? "fr" : "en")}>
                        {LOCALES.map((locale) => (
                          <option key={locale} value={locale}>
                            {LOCALE_LABEL[locale]}
                          </option>
                        ))}
                      </select>
                    </div>
                    <TextField
                      id="nk-slug"
                      label="Short name"
                      value={form.slug}
                      onChange={(e) => set("slug", e.target.value)}
                      error={errors.slug}
                      help="Lowercase letters, numbers and hyphens, such as delivery-times. The English and French versions of one answer share it. It cannot be changed later."
                      maxLength={SLUG.max}
                      autoCapitalize="none"
                      autoComplete="off"
                      spellCheck={false}
                      disabled={locked}
                    />
                  </>
                ) : null}
                <div className={fields.field}>
                  <label htmlFor="nk-topic" className={fields.label}>
                    Topic
                  </label>
                  <select
                    id="nk-topic"
                    className={`${staff.selectField} ${styles.select}`}
                    value={form.topic}
                    disabled={locked}
                    onChange={(e) => set("topic", NEZA_KNOWLEDGE_TOPICS.find((topic) => topic === e.target.value) ?? form.topic)}
                  >
                    {NEZA_KNOWLEDGE_TOPICS.map((topic) => (
                      <option key={topic} value={topic}>
                        {TOPIC_LABEL[topic]}
                      </option>
                    ))}
                  </select>
                </div>
                <TextField id="nk-title" label="Title" lang={form.locale} value={form.title} onChange={(e) => set("title", e.target.value)} error={errors.title} maxLength={TITLE.max} autoComplete="off" disabled={locked} />
                <TextAreaField
                  id="nk-body"
                  label={`What Neza may say, in ${LOCALE_LABEL[form.locale]}`}
                  lang={form.locale}
                  rows={8}
                  value={form.body}
                  onChange={(e) => set("body", e.target.value)}
                  error={errors.body}
                  help={`${formatCount(bodyLength)} of ${formatCount(BODY.max)} characters. Plain words only: no web addresses, markup, phone numbers or other personal details.`}
                  disabled={locked}
                />
                <TextField
                  id="nk-ctaHref"
                  label="Button link"
                  optional
                  value={form.ctaHref}
                  onChange={(e) => set("ctaHref", e.target.value)}
                  error={errors.ctaHref}
                  help="A page on this site, such as /help/delivery. Give a link and a label together, or neither."
                  maxLength={HREF.max}
                  autoCapitalize="none"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={locked}
                />
                <TextField id="nk-ctaLabel" label="Button label" optional lang={form.locale} value={form.ctaLabel} onChange={(e) => set("ctaLabel", e.target.value)} error={errors.ctaLabel} maxLength={LABEL.max} autoComplete="off" disabled={locked} />
              </>
            )}
            {target.mode === "create" ? null : (
              <TextAreaField
                id="nk-reason"
                label="Reason for this change"
                rows={2}
                value={form.reason}
                onChange={(e) => set("reason", e.target.value)}
                error={errors.reason}
                help="Kept with the record of the change. Do not include names, phone numbers or other personal details."
                maxLength={REASON.max}
                disabled={locked}
              />
            )}
            {errors.form ? <Notice tone="warning" title={errors.form} role="alert" /> : null}
            {failure ? (
              <Notice
                tone={failure.uncertain ? "warning" : "danger"}
                title={failure.message}
                role="alert"
                actions={
                  conflict ? (
                    <Button variant="secondary" onClick={() => onClose(true)}>
                      Reload the entries
                    </Button>
                  ) : null
                }
              />
            ) : null}
            <div className={styles.dialogActions}>
              <Frame.Close asChild>
                <Button variant="secondary" disabled={busy}>
                  {conflict || uncertain ? "Close" : "Cancel"}
                </Button>
              </Frame.Close>
              <Button type="submit" busy={busy} disabled={conflict}>
                {uncertain ? "Send again to check" : copy.confirm}
              </Button>
            </div>
          </form>
        </Frame.Content>
      </Frame.Portal>
    </Frame.Root>
  );
}

// ---------------------------------------------------------------- screen

const STATUS_PILL = {
  DRAFT: { tone: "plain", icon: undefined },
  PUBLISHED: { tone: "ok", icon: undefined },
  ARCHIVED: { tone: "plain", icon: "locked" },
} as const;

function Status({ status }: { status: NezaKnowledgeStatus }) {
  const pill = STATUS_PILL[status];
  return (
    <StatusPill tone={pill.tone} icon={pill.icon}>
      {STATUS_LABEL[status]}
    </StatusPill>
  );
}

type OpenDialog = { id: number; target: KnowledgeTarget };

export function NezaKnowledgeClient({
  initialEntries,
  initialCursor,
  initialCounters,
}: {
  initialEntries: KnowledgeEntryView[];
  initialCursor: string | null;
  initialCounters: KnowledgeCounters;
}) {
  const [filters, setFilters] = useState<KnowledgeFilters>(NO_FILTERS);
  const [items, setItems] = useState(initialEntries);
  const [cursor, setCursor] = useState(initialCursor);
  const [loading, setLoading] = useState<"list" | "more" | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [counters, setCounters] = useState(initialCounters);
  const [days, setDays] = useState<CounterDays | null>(() => daysCovered(initialCounters));
  const [countersBusy, setCountersBusy] = useState(false);
  const [countersError, setCountersError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  // Only the latest read of each kind may change the screen.
  const listRun = useRef(0);
  const countersRun = useRef(0);
  const dialogId = useRef(0);

  async function load(next: KnowledgeFilters, after: string | null) {
    const run = ++listRun.current;
    setLoading(after ? "more" : "list");
    setListError(null);
    try {
      const page = await api<{ items: KnowledgeEntryView[]; nextCursor: string | null }>(knowledgeListPath(next, after));
      if (listRun.current !== run) return;
      setItems((current) => (after ? mergePage(current, page.items) : page.items));
      setCursor(page.nextCursor);
      setLoading(null);
      announceStaff(after ? `${page.items.length} more ${page.items.length === 1 ? "entry" : "entries"} loaded.` : `${entryCountLabel(page.items.length, Boolean(page.nextCursor))} shown.`);
    } catch (error) {
      if (listRun.current !== run) return;
      setLoading(null);
      setListError(error instanceof ApiError ? error.message : "The entries could not be loaded. Please try again.");
    }
  }

  function changeFilters(change: Partial<KnowledgeFilters>) {
    const next = { ...filters, ...change };
    setFilters(next);
    setSaved(null);
    void load(next, null);
  }

  async function showDays(next: CounterDays) {
    const run = ++countersRun.current;
    setDays(next);
    setCountersBusy(true);
    setCountersError(null);
    try {
      const result = await api<KnowledgeCounters>(countersPath(next, new Date()));
      if (countersRun.current !== run) return;
      setCounters(result);
      setCountersBusy(false);
      announceStaff(`Counters for the last ${next} days shown.`);
    } catch (error) {
      if (countersRun.current !== run) return;
      setCountersBusy(false);
      setDays(daysCovered(counters));
      setCountersError(error instanceof ApiError ? error.message : "The counters could not be loaded. Please try again.");
    }
  }

  const open = (target: KnowledgeTarget) => setDialog({ id: ++dialogId.current, target });

  function done(entry: KnowledgeEntryView, message: string) {
    setDialog(null);
    setSaved(message);
    announceStaff(message);
    // The entry now leads the server's order. When it marked where the next page starts, read again from the top.
    if (entry.id === cursor) void load(filters, null);
    else setItems((current) => applyEntry(current, entry, filters));
  }

  function closeDialog(stale: boolean) {
    setDialog(null);
    if (stale) void load(filters, null);
  }

  const summary = counterSummary(counters);
  const noMatch = topNoMatchCategories(counters);
  const filtered = Boolean(filters.locale || filters.status || filters.topic);

  const actionsFor = (entry: KnowledgeEntryView) => {
    const can = entryActions(entry);
    const name = `${entry.title} (${LOCALE_LABEL[entry.locale]})`;
    const other = otherLocale(entry.locale);
    return (
      <div className={styles.actions}>
        {can.edit ? (
          <Button variant="secondary" className={staff.compactBtn} aria-label={`Edit ${name}`} onClick={() => open({ mode: "edit", entry })}>
            Edit
          </Button>
        ) : null}
        {can.publish ? (
          <Button variant="secondary" className={staff.compactBtn} aria-label={`${can.publish} ${name}`} onClick={() => open({ mode: "publish", entry })}>
            {can.publish}
          </Button>
        ) : null}
        {can.archive ? (
          <Button variant="quiet" className={staff.compactBtn} aria-label={`Archive ${name}`} onClick={() => open({ mode: "archive", entry })}>
            Archive
          </Button>
        ) : null}
        {can.edit && !hasVersion(items, entry.slug, other) ? (
          <Button
            variant="quiet"
            className={staff.compactBtn}
            aria-label={`Add a ${LOCALE_LABEL[other]} version of ${name}`}
            onClick={() => open({ mode: "create", preset: { slug: entry.slug, locale: other, topic: entry.topic, ctaHref: entry.ctaHref ?? "" } })}
          >
            Add {LOCALE_LABEL[other]}
          </Button>
        ) : null}
      </div>
    );
  };

  return (
    <div className={vendors.workspace}>
      <div className={styles.headerRow}>
        <div className={vendors.header}>
          <h1 className="page-title">Neza knowledge</h1>
          <p className={vendors.intro}>
            Write what Neza may tell shoppers, in English and in French. Neza answers only from published entries. Entries are archived, never deleted.
          </p>
        </div>
        <Button onClick={() => open({ mode: "create" })}>
          <Plus size={18} aria-hidden="true" /> New entry
        </Button>
      </div>

      <section className={styles.panel} aria-labelledby="nk-counters-title">
        <div className={styles.panelHead}>
          <div>
            <h2 id="nk-counters-title" className={styles.panelTitle}>
              What shoppers asked
            </h2>
            <p className={styles.range}>
              {formatUtcDay(counters.from)} to {formatUtcDay(counters.to)} (UTC days). Counts only: no message or shopper is recorded.
            </p>
          </div>
          <div className={staff.presetRow} role="group" aria-label="Days to count">
            {COUNTER_DAYS.map((choice) => (
              <button
                key={choice}
                type="button"
                className={`${staff.presetButton} ${days === choice ? staff.presetActive : ""}`}
                aria-pressed={days === choice}
                disabled={countersBusy}
                onClick={() => void showDays(choice)}
              >
                {choice} days
              </button>
            ))}
          </div>
        </div>
        {countersError ? <Notice tone="danger" title={countersError} role="alert" /> : null}
        <dl className={`${styles.totals} ${countersBusy ? styles.pending : ""}`} aria-busy={countersBusy || undefined}>
          {summary.map((line) => (
            <div key={line.event}>
              <dt>{line.label}</dt>
              <dd>{formatCount(line.count)}</dd>
            </div>
          ))}
        </dl>
        {noMatch.length ? (
          <p className={styles.range}>
            Most searched categories with no match:{" "}
            {noMatch.map((line, index) => (
              <span key={line.topic}>
                {index ? ", " : ""}
                {line.label} ({formatCount(line.count)})
              </span>
            ))}
            .
          </p>
        ) : null}
        {counters.truncated ? <p className={styles.range}>The totals are complete. The category list covers the most recent days only.</p> : null}
      </section>

      <section className={styles.entries} aria-labelledby="nk-entries-title">
        <h2 id="nk-entries-title" className={styles.panelTitle}>
          Entries
        </h2>
        <div className={styles.filters}>
          <div className={styles.filter}>
            <label htmlFor="nk-filter-locale" className={fields.label}>
              Language
            </label>
            <select id="nk-filter-locale" className={`${staff.selectField} ${styles.select}`} value={filters.locale} onChange={(e) => changeFilters({ locale: LOCALES.find((locale) => locale === e.target.value) ?? "" })}>
              <option value="">All languages</option>
              {LOCALES.map((locale) => (
                <option key={locale} value={locale}>
                  {LOCALE_LABEL[locale]}
                </option>
              ))}
            </select>
          </div>
          <div className={styles.filter}>
            <label htmlFor="nk-filter-status" className={fields.label}>
              Status
            </label>
            <select id="nk-filter-status" className={`${staff.selectField} ${styles.select}`} value={filters.status} onChange={(e) => changeFilters({ status: NEZA_KNOWLEDGE_STATUSES.find((status) => status === e.target.value) ?? "" })}>
              <option value="">All statuses</option>
              {NEZA_KNOWLEDGE_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {STATUS_LABEL[status]}
                </option>
              ))}
            </select>
          </div>
          <div className={styles.filter}>
            <label htmlFor="nk-filter-topic" className={fields.label}>
              Topic
            </label>
            <select id="nk-filter-topic" className={`${staff.selectField} ${styles.select}`} value={filters.topic} onChange={(e) => changeFilters({ topic: NEZA_KNOWLEDGE_TOPICS.find((topic) => topic === e.target.value) ?? "" })}>
              <option value="">All topics</option>
              {NEZA_KNOWLEDGE_TOPICS.map((topic) => (
                <option key={topic} value={topic}>
                  {TOPIC_LABEL[topic]}
                </option>
              ))}
            </select>
          </div>
        </div>

        {saved ? <Notice tone="success" title={saved} role="status" /> : null}
        {listError ? (
          <Notice
            tone="danger"
            title={listError}
            role="alert"
            actions={
              <Button variant="secondary" onClick={() => void load(filters, null)}>
                Try again
              </Button>
            }
          />
        ) : null}
        <p className={styles.range}>{loading === "list" ? "Loading entries…" : `${entryCountLabel(items.length, Boolean(cursor))}${filtered ? " match the filters" : ""}.`}</p>

        {items.length === 0 ? (
          <div className={vendors.empty}>
            <strong>{filtered ? "No entries match" : "No entries yet"}</strong>
            <span>{filtered ? "Try a different language, status or topic." : "Write the first entry, then publish it for Neza to use."}</span>
          </div>
        ) : (
          <div className={loading === "list" ? styles.pending : undefined} aria-busy={loading === "list" || undefined}>
            <ul className={styles.cards} aria-label="Neza knowledge entries">
              {items.map((entry) => (
                <li key={entry.id}>
                  <div className={styles.cardHead}>
                    <h3 className={styles.entryTitle} lang={entry.locale}>
                      {entry.title}
                    </h3>
                    <Status status={entry.status} />
                  </div>
                  <p className={styles.preview} lang={entry.locale}>
                    {entry.body}
                  </p>
                  <dl className={styles.cardFacts}>
                    <div>
                      <dt>Language</dt>
                      <dd>{LOCALE_LABEL[entry.locale]}</dd>
                    </div>
                    <div>
                      <dt>Topic</dt>
                      <dd>{TOPIC_LABEL[entry.topic]}</dd>
                    </div>
                    <div>
                      <dt>Short name</dt>
                      <dd>{entry.slug}</dd>
                    </div>
                    <div>
                      <dt>Changed</dt>
                      <dd className="tabular">
                        {formatKigaliDateTime(entry.updatedAt)}, {entry.updatedByName}
                      </dd>
                    </div>
                  </dl>
                  {actionsFor(entry)}
                </li>
              ))}
            </ul>
            <div className={`${staff.tableRegion} ${styles.tableOnly}`} role="region" aria-label="Neza knowledge entries" tabIndex={0}>
              <table className={staff.table}>
                <thead>
                  <tr>
                    <th scope="col">Entry</th>
                    <th scope="col">Language</th>
                    <th scope="col">Topic</th>
                    <th scope="col">Status</th>
                    <th scope="col">Changed</th>
                    <th scope="col">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((entry) => (
                    <tr key={entry.id}>
                      <td className={styles.entryCell}>
                        <span className={styles.entryTitle} lang={entry.locale}>
                          {entry.title}
                        </span>
                        <span className={styles.preview} lang={entry.locale}>
                          {entry.body}
                        </span>
                        <span className={styles.slug}>{entry.slug}</span>
                      </td>
                      <td>{LOCALE_LABEL[entry.locale]}</td>
                      <td>{TOPIC_LABEL[entry.topic]}</td>
                      <td>
                        <Status status={entry.status} />
                      </td>
                      <td className="tabular">
                        {formatKigaliDateTime(entry.updatedAt)}
                        <br />
                        <span className="label-text muted">{entry.updatedByName}</span>
                      </td>
                      <td>{actionsFor(entry)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {cursor ? (
          <div className={styles.more}>
            <Button variant="secondary" busy={loading === "more"} disabled={loading !== null} onClick={() => void load(filters, cursor)}>
              Load more
            </Button>
          </div>
        ) : null}
      </section>

      {dialog ? <KnowledgeDialog key={dialog.id} target={dialog.target} onClose={closeDialog} onDone={done} /> : null}
    </div>
  );
}
