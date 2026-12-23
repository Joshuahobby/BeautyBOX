import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { z } from "@/lib/validation";
import { audit } from "@/modules/audit/audit";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound, type FieldError } from "@/modules/shared/errors";
import { setCommandTimeouts } from "@/modules/shared/locks";
import { assertSafeStaffReason } from "@/modules/shared/sensitive-text";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { db, isUniqueViolation, transaction, type Db, type Tx } from "@/server/db";
import { localeSchema, type Locale } from "./chat";
import {
  KNOWLEDGE_TEXT_MESSAGES,
  NEZA_KNOWLEDGE_PAGE,
  knowledgeHrefSchema,
  knowledgeTextProblem,
  normalizeKnowledgeBody,
  type KnowledgeCreateInput,
  type KnowledgeListQuery,
  type KnowledgeTransitionInput,
  type KnowledgeUpdateInput,
  type NezaKnowledgeStatus,
  type NezaKnowledgeTopic,
} from "./knowledge-schemas";
import { METRIC_EVENTS, type MetricEvent } from "./metrics";

export * from "./knowledge-schemas";

// Neza knowledge entries (Phase 2 M3c, CC-56): what staff write for Neza to answer from, one entry
// per slug in each language. An entry is a draft until someone publishes it; Neza reads only
// published entries (listPublishedKnowledgeEntries). Entries are archived, never deleted.
//
// Every staff function checks neza.knowledgeWrite itself (ADMIN and OPERATIONS), whatever the
// route did. Every write is one transaction: the idempotency key, the row lock, the version check,
// the change and its audit row succeed or fail together.

export type KnowledgeEntryView = {
  id: string;
  slug: string;
  locale: Locale;
  topic: NezaKnowledgeTopic;
  title: string;
  body: string;
  ctaHref: string | null;
  ctaLabel: string | null;
  status: NezaKnowledgeStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
  archivedAt: string | null;
  createdByName: string;
  updatedByName: string;
  publishedByName: string | null;
};

/** A published entry as Neza reads it: the words and the button, nothing about who wrote it. */
export type PublishedKnowledgeEntry = {
  id: string;
  slug: string;
  locale: Locale;
  topic: NezaKnowledgeTopic;
  title: string;
  body: string;
  ctaHref: string | null;
  ctaLabel: string | null;
  updatedAt: string;
};

/** Neza is given at most this many published entries for a language. */
export const MAX_PUBLISHED_KNOWLEDGE = 50;

const ENTITY = "neza_knowledge_entry";
const isUuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

const names = {
  createdBy: { select: { displayName: true } },
  updatedBy: { select: { displayName: true } },
  publishedBy: { select: { displayName: true } },
} as const;
type EntryRow = Prisma.NezaKnowledgeEntryGetPayload<{ include: typeof names }>;
type Entry = Prisma.NezaKnowledgeEntryGetPayload<object>;

function viewOf(row: EntryRow): KnowledgeEntryView {
  return {
    id: row.id,
    slug: row.slug,
    locale: row.locale as Locale,
    topic: row.topic as NezaKnowledgeTopic,
    title: row.title,
    body: row.body,
    ctaHref: row.ctaHref,
    ctaLabel: row.ctaLabel,
    status: row.status,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    publishedAt: row.publishedAt?.toISOString() ?? null,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdByName: row.createdBy.displayName,
    updatedByName: row.updatedBy.displayName,
    publishedByName: row.publishedBy?.displayName ?? null,
  };
}

/** What the audit trail keeps of an entry. The text was already refused if it held personal details. */
function summaryOf(entry: Entry) {
  return {
    slug: entry.slug,
    locale: entry.locale,
    topic: entry.topic,
    title: entry.title,
    body: entry.body,
    ctaHref: entry.ctaHref,
    ctaLabel: entry.ctaLabel,
    status: entry.status,
    version: entry.version,
  };
}

function assertCanWrite(staff: StaffIdentity) {
  if (!can(staff.role, "neza.knowledgeWrite")) {
    throw new DomainError("FORBIDDEN", "Your role cannot manage what Neza knows.");
  }
}

type Content = { title: string; body: string; ctaHref: string | null; ctaLabel: string | null };

/**
 * The rules an entry's words must pass whoever calls: plain text with no markup, web address or
 * personal detail, and a button that is whole (a link inside this site and its label) or absent.
 */
function assertContent(content: Content) {
  const fieldErrors: FieldError[] = [];
  const check = (field: string, text: string | null, multiline = false) => {
    const problem = text === null ? null : knowledgeTextProblem(text, { multiline });
    if (problem) fieldErrors.push({ field, message: problem });
  };
  check("title", content.title);
  check("body", content.body, true);
  check("ctaLabel", content.ctaLabel);
  if (content.ctaHref !== null && !knowledgeHrefSchema.safeParse(content.ctaHref).success) {
    fieldErrors.push({ field: "ctaHref", message: "Use the address of a page on this site, starting with one slash." });
  }
  if ((content.ctaHref === null) !== (content.ctaLabel === null)) {
    fieldErrors.push({ field: content.ctaHref === null ? "ctaHref" : "ctaLabel", message: KNOWLEDGE_TEXT_MESSAGES.ctaPair });
  }
  if (fieldErrors.length) throw new DomainError("VALIDATION_ERROR", "Check the highlighted details.", { fieldErrors });
}

function safeReason(value: string): string {
  const reason = value.trim();
  if (!reason) throw new DomainError("VALIDATION_ERROR", "Give a reason for the change.", { fieldErrors: [{ field: "reason", message: "Required." }] });
  assertSafeStaffReason(reason);
  return reason;
}

async function getEntry(id: string, client: Db | Tx = db()): Promise<KnowledgeEntryView> {
  const row = await client.nezaKnowledgeEntry.findUnique({ where: { id }, include: names });
  if (!row) throw notFound();
  return viewOf(row);
}

/** Locks the entry's row and checks the version the staff screen was showing. */
async function lockEntry(tx: Tx, entryId: string, expectedVersion: number): Promise<Entry> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM commerce.neza_knowledge_entries WHERE id = ${entryId}::uuid FOR UPDATE`;
  if (rows.length === 0) throw notFound();
  const entry = await tx.nezaKnowledgeEntry.findUniqueOrThrow({ where: { id: entryId } });
  if (entry.version !== expectedVersion) {
    throw new DomainError("VERSION_CONFLICT", "This entry changed. Reload to see the latest version.");
  }
  return entry;
}

// ---------------------------------------------------------------- staff reads

/**
 * Entries for the staff screen, the latest change first. `cursor` is the id of the last entry of
 * the previous page; an id that names no entry is refused (404 NOT_FOUND).
 */
export async function listKnowledgeEntries(
  staff: StaffIdentity,
  query: KnowledgeListQuery,
): Promise<{ items: KnowledgeEntryView[]; nextCursor: string | null }> {
  assertCanWrite(staff);
  const limit = Math.min(Math.max(query.limit ?? NEZA_KNOWLEDGE_PAGE.default, 1), NEZA_KNOWLEDGE_PAGE.max);
  const cursor = query.cursor ?? null;
  if (cursor && !isUuid(cursor)) throw notFound();
  // The next page is read from the cursor entry's own place in the order (its change time, then
  // its id), whatever the filters say. So an entry that left the filter between two pages, a
  // draft that was published for example, still marks where the next page starts, and entries
  // changed in the same millisecond are neither repeated nor skipped.
  const anchor = cursor ? await db().nezaKnowledgeEntry.findUnique({ where: { id: cursor }, select: { updatedAt: true } }) : null;
  if (cursor && !anchor) throw notFound();
  const rows = await db().nezaKnowledgeEntry.findMany({
    where: {
      ...(query.locale ? { locale: query.locale } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.topic ? { topic: query.topic } : {}),
      ...(anchor && cursor ? { OR: [{ updatedAt: { lt: anchor.updatedAt } }, { updatedAt: anchor.updatedAt, id: { lt: cursor } }] } : {}),
    },
    include: names,
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    take: limit + 1,
  });
  return { items: rows.slice(0, limit).map(viewOf), nextCursor: rows.length > limit ? rows[limit - 1]!.id : null };
}

// ---------------------------------------------------------------- staff writes

/** Writes a new draft. A slug already used in the same language is refused (409 CONFLICT). */
export async function createKnowledgeEntry(
  staff: StaffIdentity,
  input: KnowledgeCreateInput,
  idempotencyKey: string,
  requestId: string | null,
): Promise<KnowledgeEntryView> {
  assertCanWrite(staff);
  const content: Content = { title: input.title.trim(), body: normalizeKnowledgeBody(input.body), ctaHref: input.ctaHref ?? null, ctaLabel: input.ctaLabel?.trim() ?? null };
  assertContent(content);
  const taken = () => new DomainError("CONFLICT", "An entry with this slug already exists in this language.", { fieldErrors: [{ field: "slug", message: "Choose another slug." }] });
  let entryId: string | null = null;
  await transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:neza-knowledge`,
      key: idempotencyKey,
      requestHash: requestHash("createNezaKnowledgeEntry", input),
    });
    if (claim.kind === "REPLAY") {
      entryId = claim.resourceId;
      return;
    }
    const existing = await tx.nezaKnowledgeEntry.findUnique({ where: { slug_locale: { slug: input.slug, locale: input.locale } }, select: { id: true } });
    if (existing) throw taken();
    const at = now();
    const entry = await tx.nezaKnowledgeEntry
      .create({
        data: {
          slug: input.slug, locale: input.locale, topic: input.topic, ...content,
          createdByStaffId: staff.staffId, updatedByStaffId: staff.staffId, createdAt: at, updatedAt: at,
        },
      })
      .catch((error: unknown) => {
        // Two people saving the same slug at once: the unique index decides.
        if (isUniqueViolation(error)) throw taken();
        throw error;
      });
    entryId = entry.id;
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId }, entityType: ENTITY, entityId: entry.id,
      action: "NEZA_KNOWLEDGE_CREATED", after: summaryOf(entry), requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: ENTITY, resourceId: entry.id, responseStatus: 201 });
  });
  if (!entryId) throw notFound();
  return getEntry(entryId);
}

/**
 * Changes a draft or published entry's topic, words or button. A published entry stays published,
 * so the change is what Neza says next. An archived entry is published again before it is edited.
 */
export async function updateKnowledgeEntry(
  staff: StaffIdentity,
  entryId: string,
  input: KnowledgeUpdateInput,
  idempotencyKey: string,
  requestId: string | null,
): Promise<KnowledgeEntryView> {
  assertCanWrite(staff);
  if (!isUuid(entryId)) throw notFound();
  const reason = safeReason(input.reason);
  const { topic, title, body, ctaHref, ctaLabel } = input;
  if ([topic, title, body, ctaHref, ctaLabel].every((value) => value === undefined)) {
    throw new DomainError("VALIDATION_ERROR", "Change at least one detail.");
  }
  await transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:neza-knowledge-update:${entryId}`,
      key: idempotencyKey,
      requestHash: requestHash("updateNezaKnowledgeEntry", input),
    });
    if (claim.kind === "REPLAY") return;
    const entry = await lockEntry(tx, entryId, input.expectedVersion);
    if (entry.status === "ARCHIVED") {
      throw new DomainError("ACTION_NOT_ALLOWED", "This entry is archived. Publish it again before editing it.");
    }
    const next = {
      topic: topic ?? (entry.topic as NezaKnowledgeTopic),
      title: title?.trim() ?? entry.title,
      body: body === undefined ? entry.body : normalizeKnowledgeBody(body),
      ctaHref: ctaHref === undefined ? entry.ctaHref : ctaHref,
      ctaLabel: ctaLabel === undefined ? entry.ctaLabel : (ctaLabel?.trim() ?? null),
    };
    assertContent(next);
    const complete = () => completeIdempotencyKey(tx, claim.recordId, { resourceType: ENTITY, resourceId: entryId, responseStatus: 200 });
    const changed = (Object.keys(next) as (keyof typeof next)[]).some((field) => next[field] !== entry[field]);
    if (!changed) {
      await complete();
      return;
    }
    const updated = await tx.nezaKnowledgeEntry.update({
      where: { id: entryId },
      data: { ...next, version: { increment: 1 }, updatedByStaffId: staff.staffId, updatedAt: now() },
    });
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId }, entityType: ENTITY, entityId: entryId,
      action: "NEZA_KNOWLEDGE_UPDATED", before: summaryOf(entry), after: summaryOf(updated), reason, requestId,
    });
    await complete();
  });
  return getEntry(entryId);
}

type Transition = {
  command: "publishNezaKnowledgeEntry" | "archiveNezaKnowledgeEntry";
  scope: "publish" | "archive";
  action: "NEZA_KNOWLEDGE_PUBLISHED" | "NEZA_KNOWLEDGE_ARCHIVED";
  /** The change to write, or the reason it is not allowed for this entry now. */
  next: (entry: Entry, at: Date, staff: StaffIdentity) => Prisma.NezaKnowledgeEntryUncheckedUpdateInput | string;
};

async function transitionEntry(
  staff: StaffIdentity,
  entryId: string,
  input: KnowledgeTransitionInput,
  idempotencyKey: string,
  requestId: string | null,
  transition: Transition,
): Promise<KnowledgeEntryView> {
  assertCanWrite(staff);
  if (!isUuid(entryId)) throw notFound();
  const reason = safeReason(input.reason);
  await transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:neza-knowledge-${transition.scope}:${entryId}`,
      key: idempotencyKey,
      requestHash: requestHash(transition.command, input),
    });
    if (claim.kind === "REPLAY") return;
    const entry = await lockEntry(tx, entryId, input.expectedVersion);
    const at = now();
    const change = transition.next(entry, at, staff);
    if (typeof change === "string") throw new DomainError("ACTION_NOT_ALLOWED", change);
    const updated = await tx.nezaKnowledgeEntry.update({
      where: { id: entryId },
      data: { ...change, version: { increment: 1 }, updatedByStaffId: staff.staffId, updatedAt: at },
    });
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId }, entityType: ENTITY, entityId: entryId,
      action: transition.action, before: summaryOf(entry), after: summaryOf(updated), reason, requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: ENTITY, resourceId: entryId, responseStatus: 200 });
  });
  return getEntry(entryId);
}

/** Publishes a draft, or an archived entry again. From then on Neza may answer from it. */
export function publishKnowledgeEntry(
  staff: StaffIdentity,
  entryId: string,
  input: KnowledgeTransitionInput,
  idempotencyKey: string,
  requestId: string | null,
): Promise<KnowledgeEntryView> {
  return transitionEntry(staff, entryId, input, idempotencyKey, requestId, {
    command: "publishNezaKnowledgeEntry",
    scope: "publish",
    action: "NEZA_KNOWLEDGE_PUBLISHED",
    next: (entry, at, by) => {
      if (entry.status === "PUBLISHED") return "This entry is already published.";
      // The words are checked again on the way out: only text that passes today's rules reaches Neza.
      assertContent(entry);
      return { status: "PUBLISHED", publishedByStaffId: by.staffId, publishedAt: at, archivedAt: null };
    },
  });
}

/** Archives a draft or published entry. Neza stops answering from it at once. */
export function archiveKnowledgeEntry(
  staff: StaffIdentity,
  entryId: string,
  input: KnowledgeTransitionInput,
  idempotencyKey: string,
  requestId: string | null,
): Promise<KnowledgeEntryView> {
  return transitionEntry(staff, entryId, input, idempotencyKey, requestId, {
    command: "archiveNezaKnowledgeEntry",
    scope: "archive",
    action: "NEZA_KNOWLEDGE_ARCHIVED",
    next: (entry, at) => (entry.status === "ARCHIVED" ? "This entry is already archived." : { status: "ARCHIVED", archivedAt: at }),
  });
}

// ---------------------------------------------------------------- Neza's read

/**
 * The published entries of one language, by topic and then the latest change, at most
 * MAX_PUBLISHED_KNOWLEDGE. A plain read (index neza_knowledge_entries_locale_status_topic_updated_idx):
 * it needs no staff identity, because a published entry is what shoppers are told anyway.
 */
export async function listPublishedKnowledgeEntries(locale: Locale, client: Db | Tx = db()): Promise<PublishedKnowledgeEntry[]> {
  if (!localeSchema.safeParse(locale).success) return [];
  const rows = await client.nezaKnowledgeEntry.findMany({
    where: { locale, status: "PUBLISHED" },
    orderBy: [{ topic: "asc" }, { updatedAt: "desc" }, { id: "desc" }],
    take: MAX_PUBLISHED_KNOWLEDGE,
    select: { id: true, slug: true, locale: true, topic: true, title: true, body: true, ctaHref: true, ctaLabel: true, updatedAt: true },
  });
  return rows.map((row) => ({
    ...row,
    locale: row.locale as Locale,
    topic: row.topic as NezaKnowledgeTopic,
    updatedAt: row.updatedAt.toISOString(),
  }));
}

// ---------------------------------------------------------------- counters

/** The longest range one read may cover, both days included. */
export const MAX_COUNTER_DAYS = 93;
/** The range read when none is given. */
export const DEFAULT_COUNTER_DAYS = 30;
/** At most this many daily rows are returned; `truncated` says when there were more. */
export const MAX_COUNTER_ROWS = 2000;

const DAY_MS = 86_400_000;
const dayOf = (date: Date) => date.toISOString().slice(0, 10);
/** A real calendar day written YYYY-MM-DD: "2026-02-30" is refused. */
const daySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const date = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(date.getTime()) && dayOf(date) === value;
  });

/** GET /staff/neza-knowledge/counters. An unknown filter is refused. */
export const knowledgeCountersQuery = z.strictObject({
  from: daySchema.optional(),
  to: daySchema.optional(),
  locale: localeSchema.optional(),
  event: z.enum(METRIC_EVENTS).optional(),
});
export type KnowledgeCountersQuery = z.infer<typeof knowledgeCountersQuery>;

export type KnowledgeCounters = {
  from: string;
  to: string;
  /** One total per counted event (only the one asked for when `event` is given), zero when nothing was counted. */
  totals: { event: MetricEvent; count: number }[];
  /** Per day, language, event and topic code, the latest day first. */
  items: { day: string; locale: Locale; event: MetricEvent; topic: string; count: number }[];
  truncated: boolean;
};

/**
 * Neza's aggregate counters over an inclusive range of UTC days: the last 30 days unless the
 * request says otherwise, 93 days at most. Counters hold codes and numbers only, never text.
 */
export async function getKnowledgeCounters(staff: StaffIdentity, query: KnowledgeCountersQuery): Promise<KnowledgeCounters> {
  assertCanWrite(staff);
  const span = (DEFAULT_COUNTER_DAYS - 1) * DAY_MS;
  const at = (day: string) => new Date(`${day}T00:00:00.000Z`).getTime();
  const to = query.to ?? (query.from ? dayOf(new Date(at(query.from) + span)) : dayOf(now()));
  const from = query.from ?? dayOf(new Date(at(to) - span));
  const days = Math.round((at(to) - at(from)) / DAY_MS) + 1;
  if (days < 1) {
    throw new DomainError("VALIDATION_ERROR", "The range must end on or after the day it starts.", { fieldErrors: [{ field: "to", message: "Choose a day on or after the start." }] });
  }
  if (days > MAX_COUNTER_DAYS) {
    throw new DomainError("VALIDATION_ERROR", `Choose a range of ${MAX_COUNTER_DAYS} days or fewer.`, { fieldErrors: [{ field: "from", message: `At most ${MAX_COUNTER_DAYS} days.` }] });
  }
  const filters = Prisma.sql`day BETWEEN ${from}::date AND ${to}::date
    ${query.locale ? Prisma.sql`AND locale = ${query.locale}` : Prisma.empty}
    ${query.event ? Prisma.sql`AND event = ${query.event}` : Prisma.empty}`;
  const [totalRows, itemRows] = await Promise.all([
    db().$queryRaw<{ event: MetricEvent; count: bigint }[]>`
      SELECT event, SUM(count)::bigint AS count FROM commerce.neza_daily_counters WHERE ${filters} GROUP BY event`,
    db().$queryRaw<{ day: string; locale: Locale; event: MetricEvent; topic: string; count: bigint }[]>`
      SELECT day::text AS day, locale, event, topic, SUM(count)::bigint AS count
        FROM commerce.neza_daily_counters WHERE ${filters}
       GROUP BY day, locale, event, topic
       ORDER BY day DESC, event, locale, topic
       LIMIT ${MAX_COUNTER_ROWS + 1}`,
  ]);
  const counted = new Map(totalRows.map((row) => [row.event, Number(row.count)]));
  const events = query.event ? [query.event] : METRIC_EVENTS;
  return {
    from,
    to,
    totals: events.map((event) => ({ event, count: counted.get(event) ?? 0 })),
    items: itemRows.slice(0, MAX_COUNTER_ROWS).map((row) => ({ ...row, count: Number(row.count) })),
    truncated: itemRows.length > MAX_COUNTER_ROWS,
  };
}
