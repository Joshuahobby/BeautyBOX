import "server-only";
import { kycStorage } from "@/adapters/registry";
import { SIGNED_UPLOAD_URL_SECONDS } from "@/adapters/storage/types";
import { audit, SYSTEM_ACTOR } from "@/modules/audit/audit";
import { backoffSeconds, enqueueJob, rescheduleJob, type ClaimedJob, type JobOutcome } from "@/modules/jobs/outbox";
import { addSeconds, now } from "@/modules/shared/clock";
import { db, transaction, type Tx } from "@/server/db";
import { logEvent } from "@/server/log";

// Retention for private identity evidence: 30 days after a document is superseded or
// rejected, 90 days after the seller is closed. The job removes every stored object
// (all reviewed pages and any quarantined upload) and keeps the row and its digest.
// Abandoned evidence waits only until its last signed upload URL and any in-flight finalization are over.

export type KycPurgeReason = "SUPERSEDED" | "REJECTED" | "CLOSED" | "ABANDONED";

/** The longest a signed upload URL and an in-flight finalization can outlive the retirement (DR-046). */
export const ABANDONED_PURGE_DELAY_SECONDS = SIGNED_UPLOAD_URL_SECONDS + 10 * 60;
const RETENTION_SECONDS: Record<KycPurgeReason, number> = {
  SUPERSEDED: 30 * 86_400,
  REJECTED: 30 * 86_400,
  CLOSED: 90 * 86_400,
  ABANDONED: ABANDONED_PURGE_DELAY_SECONDS,
};
/** An upload that never became reviewable evidence is removed this long after it started. */
export const ABANDONED_QUARANTINE_SECONDS = 24 * 60 * 60;
/** Reviewable evidence on a draft nobody has touched for this long is removed. */
export const ABANDONED_DRAFT_DAYS = 30;
const EDITABLE = ["DRAFT", "REJECTED"];
const RETIRE_BATCH = 50;
const MAX_PAGES = 10;
const done: JobOutcome = { kind: "DONE" };

const isReason = (value: unknown): value is KycPurgeReason =>
  typeof value === "string" && Object.hasOwn(RETENTION_SECONDS, value);

/** Call in the same transaction that moves the document (or its seller) out of use. */
export async function enqueueKycPurge(tx: Tx, input: { docId: string; reason: KycPurgeReason }) {
  const uniqueIntentKey = "kyc-purge:" + input.reason + ":" + input.docId;
  const dueAt = addSeconds(now(), RETENTION_SECONDS[input.reason]);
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
  const stillDue = reason === "CLOSED"
    ? doc.seller.status === "CLOSED"
    : reason === "ABANDONED" ? doc.status === "SUPERSEDED" : doc.status === reason;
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

/**
 * Identity evidence nobody is going to use leaves storage without waiting for a vendor to come back:
 * an upload still in quarantine after 24 hours (or one that outlived an application that was submitted
 * or decided), and reviewable pages on an unsubmitted application (a draft or a rejected one) untouched
 * for 30 days. Each document is retired under its seller's row lock, so a promotion or a submission in
 * flight is never raced; the purge job removes the stored objects ABANDONED_PURGE_DELAY_SECONDS later,
 * once no signed upload URL or in-flight finalization can still write, and keeps the row and its digest.
 * Returns how many documents were retired.
 */
export async function retireAbandonedKyc(): Promise<number> {
  const quarantineCutoff = addSeconds(now(), -ABANDONED_QUARANTINE_SECONDS);
  const draftCutoff = addSeconds(now(), -ABANDONED_DRAFT_DAYS * 86_400);
  const candidates = await db().$queryRaw<{ seller_id: string }[]>`
    SELECT DISTINCT d.seller_id
      FROM commerce.seller_kyc_documents d
      JOIN commerce.sellers s ON s.id = d.seller_id
     WHERE (d.status::text = 'QUARANTINED'
            AND (d.created_at < ${quarantineCutoff} OR s.status::text NOT IN ('DRAFT', 'REJECTED')))
        OR (d.status::text = 'REVIEW_READY' AND s.status::text IN ('DRAFT', 'REJECTED')
            AND d.created_at < ${draftCutoff} AND s.updated_at < ${draftCutoff})
     ORDER BY d.seller_id
     LIMIT ${RETIRE_BATCH}`;
  let retired = 0;
  for (const { seller_id: sellerId } of candidates) {
    retired += await transaction(async (tx) => {
      const [seller] = await tx.$queryRaw<{ status: string; updated_at: Date }[]>`
        SELECT status::text AS status, updated_at FROM commerce.sellers WHERE id = ${sellerId}::uuid FOR UPDATE`;
      if (!seller) return 0;
      const editable = EDITABLE.includes(seller.status);
      const docs = await tx.sellerKycDocument.findMany({
        where: { sellerId, status: { in: ["QUARANTINED", "REVIEW_READY"] } },
        select: { id: true, status: true, createdAt: true },
      });
      let count = 0;
      for (const doc of docs) {
        const expired = doc.status === "QUARANTINED"
          ? doc.createdAt < quarantineCutoff || !editable
          : editable && doc.createdAt < draftCutoff && seller.updated_at < draftCutoff;
        if (!expired) continue;
        const moved = await tx.sellerKycDocument.updateMany({
          where: { id: doc.id, status: doc.status },
          data: { status: "SUPERSEDED" },
        });
        if (moved.count !== 1) continue;
        await enqueueKycPurge(tx, { docId: doc.id, reason: "ABANDONED" });
        count += 1;
      }
      return count;
    });
  }
  return retired;
}
