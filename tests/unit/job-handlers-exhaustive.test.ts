import { describe, expect, it } from "vitest";
import { JobType } from "@/generated/prisma/client";
import { DEFERRED_JOB_TYPES, DEFERRED_RETRY_SECONDS, HANDLER_NOT_ENABLED, deferredHandler } from "@/modules/jobs/deferred";
import { handledJobTypes } from "@/modules/jobs/worker";

describe("job handlers", () => {
  it("every JobType has a handler", () => {
    expect(new Set(handledJobTypes())).toEqual(new Set(Object.values(JobType)));
  });

  it("the deferred types are exactly the three types later milestones enqueue (M2b ships VENDOR_PUSH_SEND, M2c MEDIA_PUBLIC_SYNC_BATCH, M3a VENDOR_PAYOUT_EXECUTE)", () => {
    expect([...DEFERRED_JOB_TYPES].sort()).toEqual(
      ["ORDER_CHOICE_DEADLINE", "VENDOR_ORDER_SLA_CHECK", "VENDOR_PAYOUT_BATCH"],
    );
  });

  it("a deferred handler never returns DONE", async () => {
    const job = { id: "j", type: "VENDOR_PAYOUT_BATCH", entityId: "e", payload: {}, attempts: 3, uniqueIntentKey: "k", leaseOwner: "w" } as const;
    await expect(deferredHandler()(job)).resolves.toEqual({ kind: "RETRY", afterSeconds: 21_600, errorCode: "HANDLER_NOT_ENABLED" });
    expect(DEFERRED_RETRY_SECONDS).toBe(21_600);
    expect(HANDLER_NOT_ENABLED).toBe("HANDLER_NOT_ENABLED");
  });
});
