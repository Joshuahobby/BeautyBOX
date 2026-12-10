import { describe, expect, it } from "vitest";
import { staffPayRequestInput, staffDraftPayInput } from "@/server/http/staff-schemas";

describe("staff payment request", () => {
  const input = { expectedVersion: 1, customerConfirmed: true, expectedRevision: 2, quoteId: "6abf7c1a-cc92-4da5-a0c0-9608a73df693", acceptedTotalRwf: 3000, method: "MTN_MOMO_RWA", payerPhone: "+250788555111" };
  it("requires an affirmative customer confirmation", () => {
    expect(staffPayRequestInput.safeParse(input).success).toBe(true);
    expect(staffPayRequestInput.safeParse({ ...input, customerConfirmed: false }).success).toBe(false);
    const { customerConfirmed: _, ...missing } = input;
    expect(staffPayRequestInput.safeParse(missing).success).toBe(false);
  });
  it("requires consent for a staff-created draft payment", () => {
    const draft = { ...input, draftKey: "staff-draft-key-1234", checkoutId: "6abf7c1a-cc92-4da5-a0c0-9608a73df694" };
    const { expectedVersion: _, ...draftInput } = draft;
    expect(staffDraftPayInput.safeParse(draftInput).success).toBe(true);
    expect(staffDraftPayInput.safeParse({ ...draftInput, customerConfirmed: false }).success).toBe(false);
  });
});
