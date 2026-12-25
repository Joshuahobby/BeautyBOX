import "server-only";
import { db } from "@/server/db";
import { now } from "@/modules/shared/clock";

const BATCH = 500;

/**
 * Twelve months after a return request was closed, the shopper's words and our message to them go (DR-206). The
 * items, the reason, the dates and the refund stay with the order. The privacy policy promises it: change them
 * together. At most 500 a run. updated_at stays the time it was closed.
 */
export async function eraseReturnWords(): Promise<number> {
  return db().$executeRaw`
    UPDATE commerce.return_requests SET details = '', staff_message = NULL
     WHERE id = ANY (ARRAY(
       SELECT id FROM commerce.return_requests
        WHERE state IN ('COMPLETED', 'DECLINED', 'CANCELLED') AND (details <> '' OR staff_message IS NOT NULL)
          AND updated_at < ${now()}::timestamptz - interval '12 months'
        ORDER BY updated_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED))`;
}
