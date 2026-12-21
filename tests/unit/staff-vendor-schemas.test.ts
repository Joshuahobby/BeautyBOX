import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import contract from "../../docs/api/API-Contract-v1.2.openapi.json";
import {
  staffModerationDecisionInput, staffVendorCommercialInput, staffVendorDecisionInput, staffVendorKycQuery, staffVendorMfaResetInput, staffVendorQuery,
} from "@/server/http/staff-schemas";
import { hasSensitiveIdentifier } from "@/modules/shared/sensitive-text";

describe("staff vendor request schemas", () => {
  it("accepts a decision with a trimmed reason and refuses unknown fields and decisions", () => {
    const ok = staffVendorDecisionInput.parse({ expectedVersion: 3, decision: "REJECT", reason: "  Certificate is unreadable.  " });
    expect(ok.reason).toBe("Certificate is unreadable.");
    for (const bad of [
      { expectedVersion: 3, decision: "CLOSE", reason: "x" },
      { expectedVersion: 0, decision: "APPROVE", reason: "x" },
      { expectedVersion: 3, decision: "APPROVE", reason: "   " },
      { expectedVersion: 3, decision: "APPROVE", reason: "x".repeat(501) },
      { expectedVersion: 3, decision: "APPROVE", reason: "x", status: "APPROVED" },
      { decision: "APPROVE", reason: "x" },
    ]) expect(staffVendorDecisionInput.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it("needs at least one commercial field and allows either or both", () => {
    const base = { expectedVersion: 1, reason: "Founding partner." };
    expect(staffVendorCommercialInput.safeParse(base).success).toBe(false);
    expect(staffVendorCommercialInput.safeParse({ ...base, commissionBpsOverride: 800 }).success).toBe(true);
    expect(staffVendorCommercialInput.safeParse({ ...base, commissionBpsOverride: null }).success).toBe(true);
    expect(staffVendorCommercialInput.safeParse({ ...base, trustedAutoPublish: false }).success).toBe(true);
    expect(staffVendorCommercialInput.safeParse({ ...base, fastPayoutEnabled: true }).success).toBe(true);
    expect(staffVendorCommercialInput.safeParse({ ...base, commissionBpsOverride: 0, trustedAutoPublish: true, fastPayoutEnabled: false }).success).toBe(true);
    for (const commissionBpsOverride of [-1, 5001, 12.5]) {
      expect(staffVendorCommercialInput.safeParse({ ...base, commissionBpsOverride }).success, String(commissionBpsOverride)).toBe(false);
    }
    expect(staffVendorCommercialInput.safeParse({ ...base, trustedAutoPublish: true, extra: 1 }).success).toBe(false);

    // Moderation decision requires fdaConcern on SUSPEND, refuses it on APPROVE/REJECT, and rejects unknown fields.
    expect(staffModerationDecisionInput.safeParse({ expectedVersion: 1, decision: "SUSPEND", checks: {}, note: "FDA check", fdaConcern: true }).success).toBe(true);
    expect(staffModerationDecisionInput.safeParse({ expectedVersion: 1, decision: "SUSPEND", checks: {}, note: "Other check", fdaConcern: false }).success).toBe(true);
    expect(staffModerationDecisionInput.safeParse({ expectedVersion: 1, decision: "SUSPEND", checks: {}, note: "Missing flag" }).success).toBe(false);
    expect(staffModerationDecisionInput.safeParse({ expectedVersion: 1, decision: "APPROVE", checks: {} }).success).toBe(true);
    expect(staffModerationDecisionInput.safeParse({ expectedVersion: 1, decision: "REJECT", checks: {}, note: "Fix label" }).success).toBe(true);
    expect(staffModerationDecisionInput.safeParse({ expectedVersion: 1, decision: "APPROVE", checks: {}, fdaConcern: true }).success).toBe(false);
    expect(staffModerationDecisionInput.safeParse({ expectedVersion: 1, decision: "REJECT", checks: {}, note: "Fix label", fdaConcern: false }).success).toBe(false);
    expect(staffModerationDecisionInput.safeParse({ expectedVersion: 1, decision: "SUSPEND", checks: {}, note: "x", fdaConcern: true, extra: 1 }).success).toBe(false);
  });

  it("validates the reset body, the queue query and the document query", () => {
    expect(staffVendorMfaResetInput.safeParse({ reason: "Lost authenticator." }).success).toBe(true);
    expect(staffVendorMfaResetInput.safeParse({ reason: " " }).success).toBe(false);
    expect(staffVendorMfaResetInput.safeParse({ reason: "x", extra: 1 }).success).toBe(false);

    expect(staffVendorQuery.safeParse({ status: "PENDING_APPROVAL", q: "amina", limit: "10" }).success).toBe(true);
    for (const bad of [{ status: "BOGUS" }, { limit: "0" }, { limit: "51" }, { cursor: "nope" }, { page: "1" }]) {
      expect(staffVendorQuery.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }

    expect(staffVendorKycQuery.safeParse({}).success).toBe(true);
    expect(staffVendorKycQuery.safeParse({ meta: "1" }).success).toBe(true);
    expect(staffVendorKycQuery.safeParse({ meta: "true", page: "10" }).success).toBe(true);
    for (const bad of [{ meta: "0" }, { meta: "yes" }, { page: "0" }, { page: "11" }, { page: "1.5" }, { page: "-1" }, { other: "1" }]) {
      expect(staffVendorKycQuery.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("published contract for the commercial update", () => {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  const valid = ajv.compile({ $ref: "#/components/schemas/StaffVendorCommercialInput", components: contract.components });
  const validModeration = ajv.compile({ $ref: "#/components/schemas/StaffModerationDecisionInput", components: contract.components });

  it("requires at least one commercial field, like the runtime schema", () => {
    const base = { expectedVersion: 1, reason: "Founding partner." };
    expect(valid(base)).toBe(false);
    expect(valid({ ...base, commissionBpsOverride: null })).toBe(true);
    expect(valid({ ...base, trustedAutoPublish: false })).toBe(true);
    expect(valid({ ...base, fastPayoutEnabled: true })).toBe(true);
    expect(valid({ ...base, commissionBpsOverride: 800, trustedAutoPublish: true, fastPayoutEnabled: true })).toBe(true);
    expect(valid({ ...base, commissionBpsOverride: 5001 })).toBe(false);
  });

  it("requires fdaConcern on moderation SUSPEND and refuses it on APPROVE and REJECT", () => {
    expect(validModeration({ expectedVersion: 1, decision: "SUSPEND", checks: {}, note: "Check", fdaConcern: true })).toBe(true);
    expect(validModeration({ expectedVersion: 1, decision: "SUSPEND", checks: {}, note: "Check", fdaConcern: false })).toBe(true);
    expect(validModeration({ expectedVersion: 1, decision: "SUSPEND", checks: {}, note: "Missing" })).toBe(false);
    expect(validModeration({ expectedVersion: 1, decision: "APPROVE", checks: {} })).toBe(true);
    expect(validModeration({ expectedVersion: 1, decision: "REJECT", checks: {}, note: "Fix" })).toBe(true);
    expect(validModeration({ expectedVersion: 1, decision: "APPROVE", checks: {}, fdaConcern: false })).toBe(false);
    expect(validModeration({ expectedVersion: 1, decision: "REJECT", checks: {}, note: "Fix", fdaConcern: true })).toBe(false);
  });
});

describe("sensitive identifiers in staff reasons", () => {
  const blocked = [
    "Called +250788123456 to confirm",
    "Called +250 788 123 456 to confirm",
    "Owner phone 0788123456",
    "Owner phone 0788 123 456",
    "TIN is 123456789",
    "TIN is 123 456 789",
    "TIN is 123-456-789",
    "Called 0788.123.456",
    "Called (0788) 123 456",
    "Called +250 (788) 123 456",
    "Called +250.788.123.456 today",
    "Called 0788/123/456",
    "Called 07/88/12/34/56 3 times",
    "Attempt 2 / (07) 88 (123) 456",
    "Attempt 2 / [07] 88 [123] 456",
    "Attempt 2 / \uFF0807\uFF09 88 \uFF08123\uFF09 456",
    "Attempt 2 / \uFF3B07\uFF3D 88 \uFF3B123\uFF3D 456",
    "Attempt 2 / 0788\u30FC123\u30FC456",
    "Attempt 2 / 0788\uFF5E123\uFF5E456",
    "Called \uFF10\uFF17\uFF18\uFF18 \uFF11\uFF12\uFF13 \uFF14\uFF15\uFF16",
    "Called \u0660\u0667\u0668\u0668 \u0661\u0662\u0663 \u0664\u0665\u0666",
    "Called \uFF0807\uFF09 2026\uFF0D12\uFF0D15 3 times",
    "Called \uFF3B07\uFF3D 2026\uFF0D12\uFF0D15 3 times",
    "Called (07) 2026-12-15 3 times",
    "TIN \uFF11\uFF12\uFF13.\uFF14\uFF15\uFF16.\uFF17\uFF18\uFF19",
    "TIN 1\u201315-12-2026",
    "Account 15-12-2026\u201312345678",
    "TIN 1 15-12-2026",
    "TIN 15.12.2026 2 times",
    "Account 2026-12-17 \u2013 2026-12-19",
    "Account No. 2026-12-17\u20132026-12-19",
    "Account No. 2026-12-17 \u2013 2026-12-19",
    "Acct. No. 2026-12-17 \u2013 2026-12-19",
    "TIN 15.12.2026 2x",
    "TIN 12345678-9:30% withheld",
    "TIN 12345678 9:30",
    "TIN 2026-12-15 9:30",
    "Account ID. #2026-12-17\u20132026-12-19",
    "Account ID.: 2026-12-17\u20132026-12-19",
    "TIN 09:30\u201310:30 2026-12-15",
    "TIN:09:30 2026-12-15",
    "TIN:09:30:15 2026-12-15",
    "Called 0788\u2013123\u2013456",
    "Called 0788\u2011123\u2011456",
    "TIN 123.456.789",
    "Rejected on 2026-12-15 10:30, TIN 123456789",
    "National ID 1199880012345678",
    "Account 00112233445566",
    "Copied v1.abcdef123456 from the row",
    "See quarantine/01234567-89ab for the file",
    "See reviewed/0123abcd-89ab-4cde-8fab-0123456789ab/p1.png",
    "See PRODUCTS/0123abcd-89ab for the photo",
  ];
  const allowed = [
    "Certificate is unreadable.",
    "Resubmit after 2026-12-15.",
    "Dated 2026-12-15 and signed",
    "Commission 800 bps agreed for 2026",
    "Order totalled 12,500 RWF",
    "Seen on 15/12/2026",
    "Seen on 15/12/2026 2 times",
    "Seen on 15.12.2026 2 times",
    "Seen on \uFF11\uFF15.\uFF11\uFF12.\uFF12\uFF10\uFF12\uFF16 \uFF12 times",
    "Seen on 15.12.2026 2x",
    "Reviewed on 2026-12-15 9:30 Kigali",
    "Reviewed on 2026-12-15 10:30 Kigali",
    "Reviewed on 2026-12-15 10:30:45 Kigali, fee 12,500 RWF",
    "Documents valid 2026-12-17 \u2013 2026-12-19",
    "Documents valid 2026-12-17 - 2026-12-19",
    "Verified by phone. 2026-12-17 \u2013 2026-12-19 confirmed.",
    "Reviewed at 10:30 2026-12-15 Kigali",
    "Interview 09:30\u201310:30 2026-12-15",
    "Interview:09:30 2026-12-15",
    "Interview:09:30\u201310:30 2026-12-15",
    "Interview 09:30 \u2013 10:30 2026-12-15",
    "Fee 12,500 RWF",
    "Looks like a v1.0 draft",
  ];

  it.each(blocked)("blocks %s", (text) => {
    expect(hasSensitiveIdentifier(text)).toBe(true);
    for (const schema of [
      staffVendorDecisionInput.safeParse({ expectedVersion: 1, decision: "REJECT", reason: text }),
      staffVendorCommercialInput.safeParse({ expectedVersion: 1, reason: text, trustedAutoPublish: true }),
      staffVendorMfaResetInput.safeParse({ reason: text }),
    ]) {
      expect(schema.success).toBe(false);
      expect(schema.error!.issues[0]!.path).toEqual(["reason"]);
    }
  });

  it.each(allowed)("allows %s", (text) => {
    expect(hasSensitiveIdentifier(text)).toBe(false);
    expect(staffVendorDecisionInput.safeParse({ expectedVersion: 1, decision: "REJECT", reason: text }).success).toBe(true);
  });
});
