import "server-only";
import { kycStorage } from "@/adapters/registry";
import { audit, SYSTEM_ACTOR } from "@/modules/audit/audit";
import { backoffSeconds, enqueueJob, rescheduleJob, type ClaimedJob, type JobOutcome } from "@/modules/jobs/outbox";
import { addSeconds, now } from "@/modules/shared/clock";
import { db, transaction, type Tx } from "@/server/db";
import { logEvent } from "@/server/log";

// Retention for private identity evidence: 30 days after a document is superseded or
// rejected, 90 days after the seller is closed. The job removes every stored object
// (all reviewed pages and any quarantined upload) and keeps the row and its digest.

export type KycPurgeReason = "SUPERSEDED" | "REJECTED" | "CLOSED";

const RETENTION_DAYS: Record<KycPurgeReason, number> = { SUPERSEDED: 30, REJECTED: 30, CLOSED: 90 };
const MAX_PAGES = 10;
const done: JobOutcome = { kind: "DONE" };

const isReason = (value: unknown): value is KycPurgeReason =>
  typeof value === "string" && Object.hasOwn(RETENTION_DAYS, value);

/** Call in the same transaction that moves the document (or its seller) out of use. */
export async function enqueueKycPurge(tx: Tx, input: { docId: string; reason: KycPurgeReason }) {
  const uniqueIntentKey = "kyc-purge:" + input.reason + ":" + input.docId;
  const dueAt = addSeconds(now(), RETENTION_DAYS[input.reason] * 86_400);
  await enqueueJob(tx, {
    type: "KYC_PURGE",
    uniqueIntentKey,
    entityId: input.docId,
    dueAt,
    payload: { reason: input.reason },
  });
  // A closed -> reopened -> re-closed seller reuses the same doc+reason key and must arm a fresh 90-day clock.
  if (input.reason === "CLOSED") await rescheduleJob(tx, uniqueIntentKey, dueAt);
}

export async function handleKycPurge(job: ClaimedJob): Promise<JobOutcome> {
  const reason = (job.payload as { reason?: unknown } | null)?.reason;
  if (!isReason(reason)) return { kind: "NEEDS_REVIEW", errorCode: "INVALID_PAYLOAD" };
  const doc = await db().sellerKycDocument.findUnique({
    where: { id: job.entityId },
    include: { seller: { select: { status: true } } },
  });
  if (!doc || doc.status === "PURGED") return done;
  // The job only says why it was scheduled. Re-check that the reason still holds, so a
  // reopened seller or a document that came back into use is never purged by a stale job.
  const stillDue = reason === "CLOSED" ? doc.seller.status === "CLOSED" : doc.status === reason;
  if (!stillDue) return done;

  const reviewedKey = doc.reviewedStorageKey;
  const quarantineKey = doc.quarantineStorageKey;
  if (
    (reviewedKey && reviewedKey !== "reviewed/" + doc.sellerId + "/" + doc.id) ||
    (quarantineKey && quarantineKey !== "quarantine/" + doc.sellerId + "/" + doc.id)
  ) {
    return { kind: "NEEDS_REVIEW", errorCode: "STORAGE_KEY_MISMATCH" };
  }
  const storage = kycStorage();
  try {
    if (reviewedKey) {
      for (let page = 1; page <= (doc.artifactPages ?? MAX_PAGES); page++) {
        await storage.deleteReviewed(reviewedKey + "/p" + page + ".png");
      }
    }
    if (quarantineKey) await storage.deleteQuarantine(quarantineKey);
  } catch {
    // Keep the keys so the retry removes whatever is left. Never log keys or error text.
    logEvent("warn", "kyc_purge_storage_failed", { docId: doc.id });
    return { kind: "RETRY", afterSeconds: backoffSeconds(job.attempts), errorCode: "STORAGE_DELETE_FAILED" };
  }
  await transaction(async (tx) => {
    const purged = await tx.sellerKycDocument.updateMany({
      where: { id: doc.id, status: { not: "PURGED" } },
      data: { status: "PURGED", quarantineStorageKey: null, reviewedStorageKey: null, purgedAt: now() },
    });
    if (purged.count !== 1) return;
    await audit(tx, {
      actor: SYSTEM_ACTOR, entityType: "seller_kyc_document", entityId: doc.id, action: "VENDOR_KYC_PURGED",
      before: { status: doc.status }, after: { status: "PURGED", reason },
    });
  });
  return done;
}
