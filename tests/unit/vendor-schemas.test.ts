import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import contract from "../../docs/api/API-Contract-v1.2.openapi.json";
import { HOURS_PRESETS } from "@/lib/weekly-hours";
import {
  AGREEMENT_VERSION,
  vendorKycIntentInput,
  vendorMediaFinalizeInput,
  vendorMediaIntentInput,
  vendorMoneyQuery,
  vendorNewShopInput,
  vendorAppConfigResult,
  vendorOnboardingDraftInput,
  vendorPushEnrollInput,
  vendorPushResult,
  vendorPushRevokeInput,
  vendorSignupInput,
  vendorStepUpIssueInput,
  vendorSubmitInput,
} from "@/server/http/vendor-schemas";

const signup = {
  email: "  Owner@Example.TEST ", password: "correct horse 9 staple", displayName: "Amina Shop", turnstileToken: "test-pass",
};
const draft = { expectedVersion: 1, onboardingStep: 1 };
const issues = (result: { success: boolean; error?: { issues: { path: PropertyKey[] }[] } }) =>
  result.success ? [] : result.error!.issues.map((issue) => issue.path.join("."));

describe("vendor signup schema", () => {
  it("normalizes the email and accepts a strong password", () => {
    const parsed = vendorSignupInput.parse(signup);
    expect(parsed.email).toBe("owner@example.test");
    expect(parsed.displayName).toBe("Amina Shop");
  });

  it.each([
    ["too short", "Ab1defgh"],
    ["no digit", "only letters here please"],
    ["no letter", "1234567890123456"],
    ["repeated character", "aaaaaaaaaaaa1"],
    ["over 72 bytes", "a1".repeat(37)],
    ["contains the email name", "owner-owner-owner-9"],
  ])("rejects a password that is %s", (_name, password) => {
    expect(vendorSignupInput.safeParse({ ...signup, password }).success).toBe(false);
  });

  it.each([
    "status", "sellerId", "type", "commissionBpsOverride", "trustedAutoPublish", "isPaused", "role", "mfaState", "isActive",
  ])("refuses mass assignment of %s", (field) => {
    const result = vendorSignupInput.safeParse({ ...signup, [field]: field === "status" ? "APPROVED" : true });
    expect(result.success).toBe(false);
  });

  it("requires a turnstile token and a valid email", () => {
    expect(vendorSignupInput.safeParse({ ...signup, turnstileToken: "" }).success).toBe(false);
    expect(vendorSignupInput.safeParse({ ...signup, email: "not-an-email" }).success).toBe(false);
    expect(vendorSignupInput.safeParse({ ...signup, displayName: "x" }).success).toBe(false);
  });
});

describe("onboarding draft schema", () => {
  it("accepts a version-guarded partial section", () => {
    expect(vendorOnboardingDraftInput.parse({ ...draft, shopName: "Amina Beauty", bio: null }))
      .toMatchObject({ shopName: "Amina Beauty", bio: null });
  });

  it.each([
    ["status", "APPROVED"], ["sellerId", randomUUID()], ["commissionBpsOverride", 0], ["trustedAutoPublish", true],
    ["isPaused", false], ["isActive", true], ["type", "FIRST_PARTY"], ["payoutHoldActive", false],
    ["reviewNote", "ok"], ["resubmitCount", 0], ["logoStorageKey", "branding/x.webp"], ["agreementAcceptedAt", "2026-12-15"],
    ["businessTinEncrypted", "x"], ["contactPhoneMasked", "x"],
  ])("rejects mass-assignment field %s", (field, value) => {
    const result = vendorOnboardingDraftInput.safeParse({ ...draft, [field]: value });
    expect(result.success).toBe(false);
  });

  it("requires the version and a step between 1 and 4", () => {
    expect(vendorOnboardingDraftInput.safeParse({ onboardingStep: 1 }).success).toBe(false);
    expect(vendorOnboardingDraftInput.safeParse({ expectedVersion: 1 }).success).toBe(false);
    for (const onboardingStep of [0, 5, 1.5]) {
      expect(vendorOnboardingDraftInput.safeParse({ ...draft, onboardingStep }).success).toBe(false);
    }
  });

  it("rejects manual shop links even when the name is also provided", () => {
    expect(vendorOnboardingDraftInput.safeParse({ ...draft, slug: "amina-beauty" }).success).toBe(false);
    expect(vendorOnboardingDraftInput.safeParse({ ...draft, shopName: "Amina", slug: "another-name" }).success).toBe(false);
  });

  it("normalizes a Rwanda mobile number and refuses foreign or landline numbers", () => {
    expect(vendorOnboardingDraftInput.parse({ ...draft, contactPhone: "0788 123 456" }).contactPhone).toBe("+250788123456");
    for (const contactPhone of ["+254712345678", "0252123456", "abc", ""]) {
      expect(vendorOnboardingDraftInput.safeParse({ ...draft, contactPhone }).success, contactPhone).toBe(false);
    }
  });

  it("validates the TIN as nine digits and allows clearing it", () => {
    expect(vendorOnboardingDraftInput.parse({ ...draft, businessTin: "123 456 789" }).businessTin).toBe("123456789");
    for (const businessTin of ["12345678", "1234567890", "12345678a"]) {
      expect(vendorOnboardingDraftInput.safeParse({ ...draft, businessTin }).success, businessTin).toBe(false);
    }
    expect(vendorOnboardingDraftInput.parse({ ...draft, businessTin: null }).businessTin).toBeNull();
  });

  it("restricts the entity type and the dispatch pin to Rwanda", () => {
    expect(vendorOnboardingDraftInput.safeParse({ ...draft, entityType: "REGISTERED_BUSINESS" }).success).toBe(true);
    expect(vendorOnboardingDraftInput.safeParse({ ...draft, entityType: "PARTNERSHIP" }).success).toBe(false);
    const place = { label: "Remera studio", addressText: "KG 11 Ave, Remera, Kigali", lat: -1.95, lng: 30.1 };
    // A dispatch point always says when riders can collect.
    expect(vendorOnboardingDraftInput.safeParse({ ...draft, dispatch: place }).success).toBe(false);
    const dispatch = { ...place, hours: HOURS_PRESETS.MON_SAT.hours };
    expect(vendorOnboardingDraftInput.parse({ ...draft, dispatch }).dispatch).toMatchObject({ lat: -1.95, lng: 30.1 });
    for (const point of [{ lat: -0.5, lng: 30.1 }, { lat: -3.5, lng: 30.1 }, { lat: -1.95, lng: 28 }, { lat: -1.95, lng: 32 }]) {
      expect(vendorOnboardingDraftInput.safeParse({ ...draft, dispatch: { ...dispatch, ...point } }).success).toBe(false);
    }
    expect(vendorOnboardingDraftInput.safeParse({ ...draft, dispatch: { ...dispatch, status: "APPROVED" } }).success).toBe(false);
  });

  it("validates the payout destination by method", () => {
    const momo = { method: "MTN_MOMO_RWA", destination: "0788 123 456", accountHolderName: "Amina Uwase" };
    expect(vendorOnboardingDraftInput.parse({ ...draft, payout: momo }).payout?.destination).toBe("+250788123456");
    expect(vendorOnboardingDraftInput.parse({ ...draft, payout: { ...momo, method: "AIRTEL_RWA" } }).payout?.method).toBe("AIRTEL_RWA");
    expect(vendorOnboardingDraftInput.safeParse({ ...draft, payout: { ...momo, destination: "1234" } }).success).toBe(false);
    const bank = { method: "BANK_TRANSFER", destination: "00012-3456-78", accountHolderName: "Amina Uwase" };
    expect(vendorOnboardingDraftInput.parse({ ...draft, payout: bank }).payout?.destination).toBe("00012345678");
    expect(vendorOnboardingDraftInput.safeParse({ ...draft, payout: { ...bank, destination: "12" } }).success).toBe(false);
    expect(vendorOnboardingDraftInput.safeParse({ ...draft, payout: { ...momo, method: "PAYPAL" } }).success).toBe(false);
    expect(vendorOnboardingDraftInput.safeParse({ ...draft, payout: { ...momo, verified: true } }).success).toBe(false);
  });

  it("limits the payout account holder name to 100 characters, as the published contract says", () => {
    const momo = { method: "MTN_MOMO_RWA", destination: "0788 123 456" };
    const holder = (accountHolderName: string) => vendorOnboardingDraftInput.safeParse({ ...draft, payout: { ...momo, accountHolderName } }).success;
    expect(holder("A".repeat(100))).toBe(true);
    expect(holder("A".repeat(101))).toBe(false);
    const published = contract.components.schemas.VendorOnboardingDraftInput.properties.payout.properties.accountHolderName;
    expect(published).toMatchObject({ minLength: 2, maxLength: 100 });
  });

  it("takes branding only as upload ids", () => {
    expect(vendorOnboardingDraftInput.safeParse({ ...draft, logoUploadId: randomUUID(), bannerUploadId: null }).success).toBe(true);
    expect(vendorOnboardingDraftInput.safeParse({ ...draft, logoUploadId: "branding/x.webp" }).success).toBe(false);
  });

  it("reports unknown keys as unrecognized so readJson answers 422", () => {
    const result = vendorOnboardingDraftInput.safeParse({ ...draft, sellerId: randomUUID() });
    expect(result.success).toBe(false);
    expect(issues(result)).toEqual([""]);
    expect(result.error?.issues[0]?.code).toBe("unrecognized_keys");
  });
});

describe("submit, step-up, media and KYC schemas", () => {
  const submit = {
    expectedVersion: 3, challengeId: randomUUID(), otp: "123456", turnstileToken: "test-pass",
    agreementVersion: AGREEMENT_VERSION, agreementAccepted: true as const,
  };

  it("accepts a complete submission and pins the agreement", () => {
    expect(AGREEMENT_VERSION).toBe("2026-12-v1");
    expect(vendorSubmitInput.parse(submit)).toMatchObject({ otp: "123456", agreementAccepted: true });
    expect(vendorSubmitInput.safeParse({ ...submit, agreementAccepted: false }).success).toBe(false);
    expect(vendorSubmitInput.safeParse({ ...submit, agreementVersion: "2026-01-v0" }).success).toBe(false);
    expect(vendorSubmitInput.safeParse({ ...submit, otp: "12345" }).success).toBe(false);
    expect(vendorSubmitInput.safeParse({ ...submit, otp: "abcdef" }).success).toBe(false);
    expect(vendorSubmitInput.safeParse({ ...submit, challengeId: "nope" }).success).toBe(false);
    expect(vendorSubmitInput.safeParse({ ...submit, turnstileToken: "" }).success).toBe(false);
  });

  it.each(["status", "sellerId", "proof", "stepUpProof", "commissionBpsOverride", "trustedAutoPublish"])(
    "never takes %s from the request", (field) => {
      expect(vendorSubmitInput.safeParse({ ...submit, [field]: "APPROVED" }).success).toBe(false);
    });

  it("allows only the onboarding submit action for step-up", () => {
    expect(vendorStepUpIssueInput.parse({ action: "VENDOR_ONBOARDING_SUBMIT" })).toEqual({ action: "VENDOR_ONBOARDING_SUBMIT" });
    expect(vendorStepUpIssueInput.safeParse({ action: "PAYOUT_UPDATE" }).success).toBe(false);
    expect(vendorStepUpIssueInput.safeParse({ action: "VENDOR_ONBOARDING_SUBMIT", resourceId: randomUUID() }).success).toBe(false);
  });

  it.each(["SHOP_BRANDING", "PRODUCT_PHOTO"])("restricts %s uploads to vendor images", purpose => {
    const intent = { purpose, mimeType: "image/png", sizeBytes: 1000 };
    expect(vendorMediaIntentInput.parse(intent)).toEqual(intent);
    for (const patch of [
      { purpose: "PRIVATE_EVIDENCE" }, { purpose: "VENDOR_KYC" }, { mimeType: "image/svg+xml" }, { mimeType: "application/pdf" },
      { sizeBytes: 0 }, { sizeBytes: 10_000_001 }, { sellerId: randomUUID() },
    ]) expect(vendorMediaIntentInput.safeParse({ ...intent, ...patch }).success).toBe(false);
    expect(vendorMediaFinalizeInput.safeParse({ alt: "Shop logo" }).success).toBe(true);
    expect(vendorMediaFinalizeInput.safeParse({ alt: "x".repeat(241) }).success).toBe(false);
  });

  it("limits KYC declarations", () => {
    const intent = { docType: "PASSPORT", mimeType: "application/pdf", sizeBytes: 5000 };
    expect(vendorKycIntentInput.parse(intent)).toEqual(intent);
    for (const patch of [{ docType: "OTHER" }, { mimeType: "image/gif" }, { sizeBytes: 10_000_001 }, { status: "APPROVED" }]) {
      expect(vendorKycIntentInput.safeParse({ ...intent, ...patch }).success).toBe(false);
    }
  });
});

describe("seller push schemas (CC-51)", () => {
  const subscription = () => ({
    endpoint: "https://fcm.googleapis.com/fcm/send/" + randomUUID(),
    keys: { auth: randomBytes(16).toString("base64url"), p256dh: createECDH("prime256v1").generateKeys().toString("base64url") },
  });

  it("accepts a browser subscription and nothing else", () => {
    expect(vendorPushEnrollInput.safeParse({ subscription: subscription() }).success).toBe(true);
    // The seller always comes from the session; an unknown push service or extra field is refused.
    for (const body of [
      { subscription: subscription(), sellerId: randomUUID() },
      { subscription: { ...subscription(), endpoint: "https://push.example.test/abc" } },
      { subscription: { ...subscription(), endpoint: "http://fcm.googleapis.com/fcm/send/abc" } },
      { subscription: { ...subscription(), expirationTime: null } },
      { subscription: { ...subscription(), keys: { auth: "short", p256dh: "short" } } },
    ]) {
      expect(vendorPushEnrollInput.safeParse(body).success).toBe(false);
    }
  });

  it("revokes by an allowed endpoint only", () => {
    expect(vendorPushRevokeInput.safeParse({ endpoint: subscription().endpoint }).success).toBe(true);
    expect(vendorPushRevokeInput.safeParse({ endpoint: "https://evil.example.test/x" }).success).toBe(false);
    expect(vendorPushRevokeInput.safeParse({ endpoint: subscription().endpoint, membershipId: randomUUID() }).success).toBe(false);
  });

  it("a new application names the closed shop and nothing else (DR-223)", () => {
    const closedSellerId = randomUUID();
    expect(vendorNewShopInput.safeParse({ closedSellerId }).success).toBe(true);
    // The new shop is made from the sign-in alone: no name, status or owner can be sent along.
    for (const body of [{}, { closedSellerId: "shop" }, { closedSellerId, name: "New shop" }, { closedSellerId, status: "APPROVED" }, { closedSellerId, authUserId: randomUUID() }]) {
      expect(vendorNewShopInput.safeParse(body).success).toBe(false);
    }
  });

  it("the money and statement reads take the session's shop and, at most, one earlier shop (DR-223)", () => {
    const id = randomUUID();
    for (const query of [{}, { expectedSellerId: id }, { formerSellerId: id }, { expectedSellerId: id, formerSellerId: randomUUID() }]) {
      expect(vendorMoneyQuery.safeParse(query).success).toBe(true);
    }
    for (const query of [{ formerSellerId: "nope" }, { sellerId: id }, { formerSellerId: id, month: "2026-12" }]) {
      expect(vendorMoneyQuery.safeParse(query).success).toBe(false);
    }
    // The contract says the same.
    const names = (route: keyof typeof contract.paths) => (contract.paths[route] as { get: { parameters: { name?: string }[] } }).get.parameters.map((p) => p.name).filter(Boolean);
    for (const route of ["/vendor/money", "/vendor/statements"] as const) expect(names(route)).toEqual(["expectedSellerId", "formerSellerId"]);
  });

  it("describes the zero-PII responses exactly", () => {
    expect(vendorPushResult.safeParse({ enrolled: true }).success).toBe(true);
    expect(vendorAppConfigResult.safeParse({ pushKey: null, support: { whatsapp: null, phone: null } }).success).toBe(true);
    expect(vendorAppConfigResult.safeParse({ pushKey: null, support: { whatsapp: null, phone: null, email: "a@b.test" } }).success).toBe(false);
  });
});
