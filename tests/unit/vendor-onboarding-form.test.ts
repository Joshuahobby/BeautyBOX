import { describe, expect, it } from "vitest";
import {
  dispatchStepBody,
  dispatchStepErrors,
  editingFlags,
  firstErrorField,
  logoAlt,
  normalizeFieldErrors,
  reusableChallenge,
  shopStepBody,
  shopStepErrors,
} from "@/lib/vendor-onboarding-form";

const base = {
  shopName: "Glow by Amina",
  slug: "glow-by-amina",
  bio: "",
  neighborhood: "Gasabo",
  entityType: "REGISTERED_BUSINESS" as const,
  phone: "",
  tin: "",
};

describe("which saved details are being edited", () => {
  it("opens a field whose saved value is missing, whatever the toggle says", () => {
    const flags = editingFlags({ contactPhoneMasked: null, businessTinMasked: null, payout: null }, { phone: false, tin: false, payout: false });
    expect(flags).toEqual({ phone: true, tin: true, payout: true });
  });

  it("keeps a saved value closed until the seller asks to change it", () => {
    const shop = { contactPhoneMasked: "+250 78* *** *56", businessTinMasked: "*****6789", payout: { method: "MTN_MOMO_RWA" } };
    expect(editingFlags(shop, { phone: false, tin: false, payout: false })).toEqual({ phone: false, tin: false, payout: false });
    expect(editingFlags(shop, { phone: true, tin: true, payout: true })).toEqual({ phone: true, tin: true, payout: true });
  });
});

describe("step 1: your shop", () => {
  it("needs the TIN of a registered business that has none saved, even after an earlier save as an individual", () => {
    // Switching Individual to Registered business after a save used to drop the TIN silently.
    const editing = editingFlags({ contactPhoneMasked: "x", businessTinMasked: null, payout: null }, { phone: false, tin: false, payout: false });
    expect(shopStepErrors({ ...base, phone: "", tin: "" }, editing).businessTin).toBeTruthy();
    const filled = { ...base, tin: "123 456 789" };
    expect(shopStepErrors(filled, editing)).toEqual({});
    expect(shopStepBody(filled, editing, { hasSavedTin: false }).businessTin).toBe("123456789");
  });

  it("does not send a TIN the seller did not touch", () => {
    const editing = { phone: false, tin: false, payout: false };
    expect(shopStepBody(base, editing, { hasSavedTin: true })).not.toHaveProperty("businessTin");
  });

  it("clears a saved TIN when the seller becomes an individual", () => {
    const editing = { phone: false, tin: false, payout: false };
    expect(shopStepBody({ ...base, entityType: "INDIVIDUAL" }, editing, { hasSavedTin: true }).businessTin).toBeNull();
    expect(shopStepBody({ ...base, entityType: "INDIVIDUAL" }, editing, { hasSavedTin: false })).not.toHaveProperty("businessTin");
  });

  it("sends the phone only when it is being edited", () => {
    expect(shopStepBody({ ...base, phone: " 0788123456 " }, { phone: true, tin: false, payout: false }, { hasSavedTin: true }).contactPhone).toBe("0788123456");
    expect(shopStepBody(base, { phone: false, tin: false, payout: false }, { hasSavedTin: true })).not.toHaveProperty("contactPhone");
  });

  it("checks the web link length the server enforces", () => {
    const long = `${"a".repeat(61)}`;
    expect(shopStepErrors({ ...base, slug: long }, { phone: false, tin: false, payout: false }).slug).toBeTruthy();
    expect(shopStepErrors({ ...base, slug: "a".repeat(60) }, { phone: false, tin: false, payout: false }).slug).toBeUndefined();
    expect(shopStepErrors({ ...base, slug: "ab" }, { phone: false, tin: false, payout: false }).slug).toBeTruthy();
  });

  it("asks for the basics in plain words", () => {
    const errors = shopStepErrors({ ...base, shopName: " ", neighborhood: "", entityType: "" }, { phone: false, tin: false, payout: false });
    expect(Object.keys(errors)).toEqual(["shopName", "neighborhood", "entityType"]);
  });
});

describe("step 3: dispatch and payout", () => {
  const dispatch = { label: "My shop", addressText: "KG 7 Ave", lat: "-1.9441", lng: "30.0619" };

  it("accepts a complete place and builds the body", () => {
    const payout = { method: "MTN_MOMO_RWA" as const, destination: " 0788123456 ", holder: " Amina Uwase " };
    expect(dispatchStepErrors({ ...dispatch, ...payout }, true)).toEqual({});
    expect(dispatchStepBody({ ...dispatch, ...payout }, true)).toEqual({
      onboardingStep: 4,
      dispatch: { label: "My shop", addressText: "KG 7 Ave", lat: -1.9441, lng: 30.0619 },
      payout: { method: "MTN_MOMO_RWA", destination: "0788123456", accountHolderName: "Amina Uwase" },
    });
  });

  it("leaves a saved payout alone", () => {
    const body = dispatchStepBody({ ...dispatch, method: "MTN_MOMO_RWA", destination: "", holder: "" }, false);
    expect(body).not.toHaveProperty("payout");
  });

  it("reports each problem against its own field", () => {
    const errors = dispatchStepErrors({ label: "", addressText: "x", lat: "10", lng: "", method: "BANK_TRANSFER", destination: "", holder: "" }, true);
    expect(Object.keys(errors)).toEqual(["label", "addressText", "lat", "lng", "destination", "accountHolderName"]);
    expect(errors.destination).toMatch(/bank/i);
  });
});

describe("server field errors", () => {
  it("binds nested keys to the field they belong to and to the section", () => {
    const errors = normalizeFieldErrors([
      { field: "payout.destination", message: "Enter a Rwanda mobile number." },
      { field: "payout.accountHolderName", message: "Too short." },
      { field: "dispatch.lat", message: "Outside Rwanda." },
    ]);
    expect(errors["payout.destination"]).toBe("Enter a Rwanda mobile number.");
    expect(errors.destination).toBe("Enter a Rwanda mobile number.");
    expect(errors.accountHolderName).toBe("Too short.");
    expect(errors.lat).toBe("Outside Rwanda.");
    expect(errors.payout).toBe("Enter a Rwanda mobile number.");
    expect(errors.dispatch).toBe("Outside Rwanda.");
  });

  it("keeps flat keys as they are and never lets a leaf overwrite an exact key", () => {
    const errors = normalizeFieldErrors([
      { field: "label", message: "Flat label error." },
      { field: "dispatch.label", message: "Nested label error." },
    ]);
    expect(errors.label).toBe("Flat label error.");
  });

  it("finds the first field in the order a person reads the form", () => {
    expect(firstErrorField({ lat: "x", label: "y" })).toBe("label");
    expect(firstErrorField({ businessTin: "x", slug: "y" })).toBe("slug");
    expect(firstErrorField({ dispatch: "section only" })).toBeUndefined();
    expect(firstErrorField({})).toBeUndefined();
  });
});

describe("the step-up code that is kept while the application is unchanged", () => {
  const issued = { challengeId: "c1", expiresAt: new Date(Date.now() + 600_000).toISOString(), version: 4 };

  it("is reused for the same version while it has not expired", () => {
    expect(reusableChallenge(issued, 4, Date.now())).toBe(issued);
  });

  it("is dropped when the application changed, the code expired, or there is none", () => {
    expect(reusableChallenge(issued, 5, Date.now())).toBeNull();
    expect(reusableChallenge(issued, 4, Date.parse(issued.expiresAt) + 1)).toBeNull();
    expect(reusableChallenge(null, 4, Date.now())).toBeNull();
    expect(reusableChallenge({ ...issued, expiresAt: "not a date" }, 4, Date.now())).toBeNull();
  });
});

describe("logo description", () => {
  it("is never longer than the server accepts", () => {
    expect(logoAlt("Glow by Amina")).toBe("Glow by Amina logo");
    expect(logoAlt("   ")).toBe("Shop logo");
    expect(logoAlt("x".repeat(500)).length).toBeLessThanOrEqual(240);
  });
});
