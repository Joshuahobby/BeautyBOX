import "server-only";
import { db } from "@/server/db";
import { now as clockNow } from "@/modules/shared/clock";
import { logEvent } from "@/server/log";
import { z } from "zod";
import { localeSchema, type Locale } from "./chat";

// Neza aggregate counters (plan tasks 4-5). A counter key is only (UTC day, locale,
// allowlisted event, optional topic code, coarse latency bucket). No text, product,
// option, session or shopper identifier is accepted or stored. Recording is best-effort:
// a failure is dropped (logged by code only) and never affects the shopper's reply.

export const METRIC_EVENTS = [
  // DR-114 chat
  "MESSAGE_ANSWERED",
  "MESSAGE_FIXED",
  "MESSAGE_UNAVAILABLE",
  "PRODUCT_OPEN",
  "ORDER_CHECK",
  "PERSON_OPEN",
  // Earlier counters, kept readable for the days they were recorded.
  "CRITERION_EDIT",
  "GUIDED_FALLBACK",
  "UNRESOLVED_TOPIC",
  "TURN_COMPLETED",
  // Phase 2 M3c (Neza 2.0): what shoppers ask that Neza cannot serve yet. ZERO_MATCH_CATEGORY's
  // topic is the category searched; the others carry no topic or a coarse reason code.
  "ZERO_MATCH_CATEGORY",
  "NOT_SURE",
  "HANDOVER",
  "VENDOR_ONBOARDING",
] as const;
export type MetricEvent = (typeof METRIC_EVENTS)[number];

/** Optional coarse reason code stored with a counter: a tool or decline name, never text. */
export const metricTopicSchema = z.string().regex(/^[a-z][a-z-]{1,30}$/);

export type Metric = {
  locale: Locale;
  event: MetricEvent;
  topic?: string;
  durationMs?: number;
};


export type LatencyBucket = "" | "LT_1S" | "LT_3S" | "LT_10S" | "GE_10S";

export function latencyBucket(durationMs: number | undefined): LatencyBucket {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return "";
  if (durationMs < 1_000) return "LT_1S";
  if (durationMs < 3_000) return "LT_3S";
  if (durationMs < 10_000) return "LT_10S";
  return "GE_10S";
}

/** The counter key for a metric, or null when any part is outside the allowlist. */
export function metricKey(metric: Metric, at: Date = clockNow()) {
  if (!metric || typeof metric !== "object") return null;
  const locale = localeSchema.safeParse(metric.locale);
  if (!locale.success || !(METRIC_EVENTS as readonly string[]).includes(metric.event)) return null;
  let topic = "";
  if (metric.topic !== undefined) {
    const parsed = metricTopicSchema.safeParse(metric.topic);
    if (!parsed.success) return null;
    topic = parsed.data;
  }
  return {
    day: at.toISOString().slice(0, 10),
    locale: locale.data,
    event: metric.event,
    topic,
    latencyBucket: latencyBucket(metric.durationMs),
  };
}

/** Atomically increment one daily counter. Never throws. */
export async function recordMetric(metric: Metric): Promise<void> {
  const key = metricKey(metric);
  if (!key) return;
  try {
    await db().$executeRaw`
      INSERT INTO commerce.neza_daily_counters (day, locale, event, topic, latency_bucket, count)
      VALUES (${key.day}::date, ${key.locale}, ${key.event}, ${key.topic}, ${key.latencyBucket}, 1)
      ON CONFLICT (day, locale, event, topic, latency_bucket)
      DO UPDATE SET count = commerce.neza_daily_counters.count + 1`;
  } catch {
    logEvent("warn", "neza.metric_dropped", { event: key.event });
  }
}

export type CounterRow = {
  day: string;
  locale: Locale;
  event: MetricEvent;
  topic: string;
  latencyBucket: LatencyBucket;
  count: number;
};

/** Read counters for an inclusive UTC day range (evidence and reporting). */
export async function readCounters(fromDay: string, toDay: string): Promise<CounterRow[]> {
  const rows = await db().$queryRaw<
    { day: string; locale: Locale; event: MetricEvent; topic: string; latency_bucket: LatencyBucket; count: bigint }[]
  >`
    SELECT day::text AS day, locale, event, topic, latency_bucket, count
      FROM commerce.neza_daily_counters
     WHERE day BETWEEN ${fromDay}::date AND ${toDay}::date
     ORDER BY day, locale, event, topic, latency_bucket`;
  return rows.map((r) => ({
    day: r.day,
    locale: r.locale,
    event: r.event,
    topic: r.topic,
    latencyBucket: r.latency_bucket,
    count: Number(r.count),
  }));
}
