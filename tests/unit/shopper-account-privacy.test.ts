import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { POLICIES, policyFor } from "@/content/policies";
import { buildKnowledge, type KnowledgeFacts } from "@/modules/neza/knowledge";

// Phase 2 M4a: the privacy text about accounts is shown only while shopper accounts are on. Until then the
// approved text of today stays as it is, word for word.

/**
 * SHA-256 of every policy as JSON: the text of 13 December 2026, with the seven days of a change-of-mind return
 * counted as the founder decided on 25 December 2026 (DR-206). It changes only when the founder changes that text.
 */
const APPROVED = "434e50ddd3381d184feb93c5d66aa9f0438b60a160e6fae60713664bf67e1a1b";
const words = (accounts?: boolean) => policyFor("privacy", { accounts })!.sections.flatMap((s) => [s.heading, ...s.paragraphs]).join("\n");

describe("the privacy text", () => {
  it("is the approved one while accounts are off or unknown", () => {
    expect(createHash("sha256").update(JSON.stringify(POLICIES)).digest("hex")).toBe(APPROVED);
    expect(words(false)).toBe(words());
    expect(policyFor("privacy")).toBe(POLICIES.privacy);
    expect(words()).toContain("Last updated: 13 December 2026.");
    expect(words()).toContain("This checkout does not require a customer account.");
    expect(words()).not.toMatch(/bb_account|Cloudflare|sign-in code|Your account/);
  });

  it("explains accounts while they are on, and keeps everything else", () => {
    const on = words(true);
    for (const said of [
      "Last updated: 24 December 2026.", "Your account, if you create one", "bb_account_hint", "bb_known", "three more cookies", "Cloudflare",
      "exact place on the map", "landmark", "30 days", "a record of important account actions",
    ])
      expect(on, said).toContain(said);
    for (const said of [
      "we keep that address until about a day after the code has expired, even if you never create an account",
      "bb_account_hint also lasts 30 days and tells the page that it can ask who is signed in",
      "We have not set a date for deleting this record of account actions.",
      "You can delete your account from your account page when your saved orders and any refunds are finished.",
    ])
      expect(on, said).toContain(said);
    expect(on).not.toContain("at any time from your account page");
    expect(on).not.toContain("13 December 2026");
    const before = policyFor("privacy")!.sections;
    const after = policyFor("privacy", { accounts: true })!.sections;
    expect(after.filter((s) => s.heading !== "Your account, if you create one").map((s) => s.heading)).toEqual(before.map((s) => s.heading));
    // Five paragraphs say something more; no other changes.
    const kept = new Set(after.flatMap((s) => s.paragraphs));
    expect(before.flatMap((s) => s.paragraphs).filter((p) => !kept.has(p))).toHaveLength(5);
  });

  it("does not change another policy", () => {
    for (const topic of ["delivery-returns", "terms"] as const) expect(policyFor(topic, { accounts: true })).toBe(POLICIES[topic]);
    expect(policyFor("constructor", { accounts: true })).toBeNull();
  });

  it("is what Neza answers from, in both states", () => {
    const facts: KnowledgeFacts = { deliveryPromise: null, support: null, paymentMethods: null, dispatchHours: null, policiesPublished: true };
    const text = (accounts?: boolean) => buildKnowledge({ ...facts, switches: { accounts } }).map((item) => item.text).join("\n");
    expect(text()).not.toContain("bb_account");
    expect(text(false)).not.toContain("bb_account");
    expect(text(true)).toContain("bb_account");
  });
});
