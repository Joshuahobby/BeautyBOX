import { describe, expect, it } from "vitest";
import {
  STEP_UP_CHECK_AGAIN,
  KIGALI_CENTRE,
  challengeHeldWhileIssuing,
  checkStepUpSubmit,
  dispatchStepBody,
  dispatchStepErrors,
  documentsStepBody,
  documentsStepErrors,
  editingFlags,
  effectiveGaps,
  firstErrorField,
  hydrateOnboardingForm,
  logoAlt,
  mergeDocumentRefresh,
  msUntilExpiry,
  normalizeFieldErrors,
  reloadSnapshot,
  resolveSubmitRejection,
  reusableChallenge,
  shopStepBody,
  shopStepErrors,
  stepUpFocusTarget,
  stepUpSendingMessage,
  type SavedShopFields,
  autosavePlan,
  autosaveStatusText,
  mergeConflictReload,
  openCodeNotice,
  rejectedFromFieldErrors,
  repairFor,
  restoreSavedGroup,
} from "@/lib/vendor-onboarding-form";
import { announceSellerSignOut, clearSellerDrafts, draftKey, localDraftFields, onSellerSignOut, SELLER_DRAFT_PREFIX, type SignOutPhase } from "@/lib/seller-draft";
import { routeConfirmFailure, routeStatusFailure } from "@/lib/vendor-mfa-flow";
import { shopLinkFrom, slugFrom, suffixedShopLink } from "@/lib/shop-link";
import { missingLabel } from "@/components/vendor/labels";
import { customForm, HOURS_PRESETS } from "@/lib/weekly-hours";

const base = {
  shopName: "Glow by Amina",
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

  it("only sends the name even if an old draft contains a manual link", () => {
    const input = { ...base, slug: "old-link" };
    const editing = { phone: false, tin: false, payout: false };
    expect(shopStepBody(input, editing, { hasSavedTin: false })).not.toHaveProperty("slug");
    expect(shopStepErrors(input, editing)).not.toHaveProperty("slug");
  });

  it("generates valid links for short, reserved and non-Latin names and leaves space for a suffix", () => {
    expect(shopLinkFrom("AB")).toBe("ab-shop");
    expect(shopLinkFrom("Admin")).toBe("admin-shop");
    expect(shopLinkFrom("\u7f8e\u5bb9")).toBe("beauty-shop");
    expect(suffixedShopLink("a".repeat(60), "12345678")).toBe("a".repeat(51) + "-12345678");
    expect(suffixedShopLink("a".repeat(50) + "-b", "12345678")).toBe("a".repeat(50) + "-12345678");
  });

  it("asks for the basics in plain words", () => {
    const errors = shopStepErrors({ ...base, shopName: " ", neighborhood: "", entityType: "" }, { phone: false, tin: false, payout: false });
    expect(Object.keys(errors)).toEqual(["shopName", "neighborhood", "entityType"]);
  });
});

describe("step 3: dispatch and payout", () => {
  const dispatch = { label: "My shop", addressText: "KG 7 Ave", lat: "-1.9441", lng: "30.0619", hoursChoice: "MON_SAT" as const, customHours: customForm(null) };

  it("accepts a complete place and builds the body", () => {
    const payout = { method: "MTN_MOMO_RWA" as const, destination: " 0788123456 ", holder: " Amina Uwase " };
    expect(dispatchStepErrors({ ...dispatch, ...payout }, true)).toEqual({});
    expect(dispatchStepBody({ ...dispatch, ...payout }, true)).toEqual({
      onboardingStep: 4,
      dispatch: { label: "My shop", addressText: "KG 7 Ave", lat: -1.9441, lng: 30.0619, hours: HOURS_PRESETS.MON_SAT.hours },
      payout: { method: "MTN_MOMO_RWA", destination: "0788123456", accountHolderName: "Amina Uwase" },
    });
  });

  it("leaves a saved payout alone", () => {
    const body = dispatchStepBody({ ...dispatch, method: "MTN_MOMO_RWA", destination: "", holder: "" }, false);
    expect(body).not.toHaveProperty("payout");
  });

  it("reports each problem against its own field", () => {
    const errors = dispatchStepErrors(
      { label: "", addressText: "x", lat: "10", lng: "", hoursChoice: "", customHours: customForm(null), method: "BANK_TRANSFER", destination: "", holder: "" },
      true,
    );
    expect(Object.keys(errors)).toEqual(["label", "addressText", "lat", "lng", "hours", "destination", "accountHolderName"]);
    expect(firstErrorField({ "hours-tue": "x", destination: "y" })).toBe("hours-tue");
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
    expect(firstErrorField({ businessTin: "x", shopName: "y" })).toBe("shopName");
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

// ---- Fix round 2 -------------------------------------------------------------------------------

type SavedShop = Omit<SavedShopFields, "documents"> & {
  version: number;
  status: string;
  documents: { docType: string; status: string }[];
  readiness: { complete: boolean; missing: string[] };
};

const savedShop: SavedShop = {
  version: 4,
  status: "DRAFT",
  shopName: "Glow by Amina",
  slug: "glow-by-amina",
  bio: "Old bio",
  neighborhood: "Kimironko",
  entityType: "REGISTERED_BUSINESS" as const,
  contactPhoneMasked: "+250 78* *** *56",
  businessTinMasked: "*****6789",
  dispatch: { label: "My shop", addressText: "KG 7 Ave, the old address", lat: -1.95, lng: 30.06, hours: HOURS_PRESETS.EVERY_DAY.hours },
  payout: { method: "MTN_MOMO_RWA" as const, accountHolderName: "Amina Uwase" },
  kycHolderName: "Amina Uwase Ltd",
  documents: [],
  readiness: { complete: false, missing: ["documents.RDB_CERTIFICATE"] },
};

describe("reloading the saved application replaces the whole draft at once", () => {
  it("starts every field from the saved shop, with sensitive entries empty and the agreement unticked", () => {
    const form = hydrateOnboardingForm(savedShop);
    expect(form).toMatchObject({
      shopName: "Glow by Amina",
      bio: "Old bio",
      neighborhood: "Kimironko",
      entityType: "REGISTERED_BUSINESS",
      phone: "",
      editPhone: false,
      tin: "",
      editTin: false,
      label: "My shop",
      addressText: "KG 7 Ave, the old address",
      lat: "-1.95",
      lng: "30.06",
      hoursChoice: "EVERY_DAY",
      payoutMethod: "MTN_MOMO_RWA",
      destination: "",
      accountHolderName: "Amina Uwase",
      kycHolderName: "Amina Uwase Ltd",
      editPayout: false,
      idType: "NATIONAL_ID",
      agreed: false,
    });
  });

  it("opens the fields for details that are not saved, and uses the shop's own defaults when nothing is saved", () => {
    const empty = hydrateOnboardingForm({
      ...savedShop,
      slug: null,
      bio: null,
      neighborhood: null,
      entityType: null,
      contactPhoneMasked: null,
      businessTinMasked: null,
      dispatch: null,
      payout: null,
      kycHolderName: null,
    });
    expect(empty).toMatchObject({
      bio: "",
      neighborhood: "",
      entityType: "",
      editPhone: true,
      editTin: true,
      label: "My shop",
      addressText: "",
      lat: KIGALI_CENTRE.lat,
      lng: KIGALI_CENTRE.lng,
      // No hours are assumed: the seller picks them in one tap.
      hoursChoice: "",
      payoutMethod: "MTN_MOMO_RWA",
      editPayout: true,
      accountHolderName: "",
      kycHolderName: "",
    });
  });

  it("picks the passport slot when a passport is what was uploaded", () => {
    const withPassport: SavedShop = { ...savedShop, documents: [{ docType: "PASSPORT", status: "REVIEW_READY" }] };
    expect(hydrateOnboardingForm(withPassport).idType).toBe("PASSPORT");
  });

  it("two screens, a conflict, a reload, Back to step 3 and an unchanged save keep the newer values", () => {
    // Screen A holds version 4. Screen B corrected the address and pin and moved to version 5.
    const screenA = hydrateOnboardingForm(savedShop);
    const version5: SavedShop = {
      ...savedShop,
      version: 5,
      shopName: "Glow by Amina Beauty",
      businessTinMasked: null,
      dispatch: { label: "Stockroom", addressText: "KG 11 Ave 3, corrected", lat: -1.9501, lng: 30.0702, hours: HOURS_PRESETS.MON_SAT.hours },
    };
    const reloaded = reloadSnapshot(version5);

    // The old draft would have sent its own address together with version 5. The reload must not.
    expect(screenA.addressText).toBe("KG 7 Ave, the old address");
    expect(reloaded.shop.version).toBe(5);
    expect(reloaded.form).toEqual(hydrateOnboardingForm(version5));

    // Back on step 3, saving without a single edit.
    const editing = editingFlags(reloaded.shop, { phone: reloaded.form.editPhone, tin: reloaded.form.editTin, payout: reloaded.form.editPayout });
    const dispatchBody = dispatchStepBody(
      {
        label: reloaded.form.label,
        addressText: reloaded.form.addressText,
        lat: reloaded.form.lat,
        lng: reloaded.form.lng,
        hoursChoice: reloaded.form.hoursChoice,
        customHours: reloaded.form.customHours,
        method: reloaded.form.payoutMethod,
        destination: reloaded.form.destination,
        holder: reloaded.form.accountHolderName,
      },
      editing.payout,
    );
    expect(dispatchBody.dispatch).toEqual({
      label: "Stockroom", addressText: "KG 11 Ave 3, corrected", lat: -1.9501, lng: 30.0702, hours: HOURS_PRESETS.MON_SAT.hours,
    });

    // Step 1 as well: the shop name is the newer one and a TIN cleared elsewhere can be entered again.
    expect(reloaded.form.shopName).toBe("Glow by Amina Beauty");
    expect(editing.tin).toBe(true);
    expect(
      shopStepErrors(
        { shopName: reloaded.form.shopName, bio: reloaded.form.bio, neighborhood: reloaded.form.neighborhood, entityType: reloaded.form.entityType, phone: reloaded.form.phone, tin: reloaded.form.tin },
        editing,
      ).businessTin,
    ).toBeTruthy();
  });
});

describe("a document refresh never advances the version underneath unsaved edits", () => {
  const fresh: SavedShop = {
    ...savedShop,
    version: 5,
    shopName: "Changed on another screen",
    documents: [{ docType: "RDB_CERTIFICATE", status: "REVIEW_READY" }],
    readiness: { complete: true, missing: [] },
  };

  it("takes only the documents, the checklist and the status", () => {
    const merged = mergeDocumentRefresh(savedShop, fresh);
    expect(merged.shop.documents).toEqual(fresh.documents);
    expect(merged.shop.readiness).toEqual({ complete: true, missing: [] });
    expect(merged.shop.version).toBe(4);
    expect(merged.shop.shopName).toBe("Glow by Amina");
  });

  it("says when the saved application is newer than the screen, so the seller can reload on purpose", () => {
    expect(mergeDocumentRefresh(savedShop, fresh).changedElsewhere).toBe(true);
    expect(mergeDocumentRefresh(savedShop, { ...fresh, version: 4 }).changedElsewhere).toBe(false);
  });
});

describe("the e-mailed code is never usable once it has expired", () => {
  const now = Date.parse("2026-12-15T10:00:00Z");
  const live = { challengeId: "c1", expiresAt: new Date(now + 60_000).toISOString(), version: 4 };
  const expired = { ...live, expiresAt: new Date(now - 1).toISOString() };

  it("keeps a valid code during a resend and drops everything else before asking for a new one", () => {
    expect(challengeHeldWhileIssuing(live, 4, now, true)).toBe(live);
    expect(challengeHeldWhileIssuing(live, 4, now, false)).toBeNull();
    expect(challengeHeldWhileIssuing(expired, 4, now, true)).toBeNull();
    expect(challengeHeldWhileIssuing(live, 5, now, true)).toBeNull();
    expect(challengeHeldWhileIssuing(null, 4, now, true)).toBeNull();
  });

  it("leaves nothing to submit when the replacement request failed after reopening", () => {
    // Reopened after expiry: the expired code is cleared before the request, so a 503 leaves no code.
    const held = challengeHeldWhileIssuing(expired, 4, now, false);
    expect(checkStepUpSubmit(held, 4, "123456", now)).toMatchObject({ ok: false, reason: "none" });
  });

  it("keeps the earlier code usable when a resend fails while that code is still valid", () => {
    const held = challengeHeldWhileIssuing(live, 4, now, true);
    expect(checkStepUpSubmit(held, 4, "123456", now)).toEqual({ ok: true, proof: { challengeId: "c1", otp: "123456" } });
  });

  it("allows a retry after a typo while the code is valid", () => {
    expect(checkStepUpSubmit(live, 4, " 12345 ", now)).toMatchObject({ ok: false, reason: "format" });
    expect(checkStepUpSubmit(live, 4, "123456", now)).toMatchObject({ ok: true });
  });

  it("refuses a code that expired while the window was open, at the moment of sending", () => {
    expect(checkStepUpSubmit(live, 4, "123456", now)).toMatchObject({ ok: true });
    expect(checkStepUpSubmit(live, 4, "123456", now + 60_000)).toMatchObject({ ok: false, reason: "expired" });
    expect(checkStepUpSubmit(live, 5, "123456", now)).toMatchObject({ ok: false, reason: "none" });
  });

  it("says how long the window can keep a code before it must be dropped", () => {
    expect(msUntilExpiry(live, now)).toBe(60_000);
    expect(msUntilExpiry(expired, now)).toBe(0);
    expect(msUntilExpiry(null, now)).toBeNull();
    expect(msUntilExpiry({ ...live, expiresAt: "not a date" }, now)).toBe(0);
  });

  it("does not promise the code is still good after the security check was spent", () => {
    expect(STEP_UP_CHECK_AGAIN).not.toMatch(/stays valid|still valid|do not need a new one/i);
    expect(STEP_UP_CHECK_AGAIN).toMatch(/new code/i);
  });

  it("puts the cursor where the seller can act after a wrong code", () => {
    expect(stepUpFocusTarget({ hasCodeError: true, active: true, checkReady: true })).toBe("code");
    expect(stepUpFocusTarget({ hasCodeError: true, active: true, checkReady: false })).toBe("close");
    expect(stepUpFocusTarget({ hasCodeError: true, active: false, checkReady: true })).toBeNull();
    expect(stepUpFocusTarget({ hasCodeError: false, active: true, checkReady: true })).toBeNull();
  });
});

describe("step 4 when the server says something is missing", () => {
  const missingId = {
    status: 422,
    code: "VALIDATION_ERROR",
    message: "Complete the missing parts of your application.",
    fieldErrors: [{ field: "documents.IDENTITY", message: "Upload and finish this document." }],
  };

  it("turns the answer into a repair action for the selected identity document straight away", () => {
    const result = resolveSubmitRejection({ failure: missingId, idType: "PASSPORT", refreshed: true });
    expect(result.problem.kind).toBe("repair");
    expect(result.problem.repairs).toEqual([
      { key: "documents.IDENTITY", label: "National ID or passport", step: 2, targetId: "sell-doc-PASSPORT" },
    ]);
    expect(result.unverifiedGaps).toEqual([]);
  });

  it("keeps the repair action when the follow-up reload failed", () => {
    const result = resolveSubmitRejection({ failure: missingId, idType: "NATIONAL_ID", refreshed: false });
    expect(result.problem.repairs[0]).toMatchObject({ step: 2, targetId: "sell-doc-NATIONAL_ID" });
    expect(result.unverifiedGaps).toEqual(["documents.IDENTITY"]);
    // A stale "complete" checklist cannot hide it.
    expect(effectiveGaps([], result.unverifiedGaps)).toEqual(["documents.IDENTITY"]);
  });

  it("never points at the Send button while it is switched off", () => {
    for (const refreshed of [true, false]) {
      const text = resolveSubmitRejection({ failure: missingId, idType: "NATIONAL_ID", refreshed }).problem.text;
      expect(text).not.toMatch(/send application/i);
    }
  });

  it("covers business documents, step 1 details and step 3 details", () => {
    const result = resolveSubmitRejection({
      failure: {
        ...missingId,
        fieldErrors: [
          { field: "slug", message: "x" },
          { field: "dispatch", message: "x" },
          { field: "documents.RDB_CERTIFICATE", message: "x" },
          { field: "documents.TIN_CERTIFICATE", message: "x" },
        ],
      },
      idType: "NATIONAL_ID",
      refreshed: false,
    });
    expect(result.problem.repairs.map((item) => [item.step, item.targetId])).toEqual([
      [1, "sell-shopName"],
      [3, "sell-label"],
      [2, "sell-doc-RDB_CERTIFICATE"],
      [2, "sell-doc-TIN_CERTIFICATE"],
    ]);
  });

  it("keeps the existing outcomes for coverage, conflicts and everything else", () => {
    expect(resolveSubmitRejection({ failure: { status: 422, code: "OUTSIDE_COVERAGE", message: "m", fieldErrors: [] }, idType: "NATIONAL_ID", refreshed: true }).problem.kind).toBe("coverage");
    expect(resolveSubmitRejection({ failure: { status: 409, code: "VERSION_CONFLICT", message: "m", fieldErrors: [] }, idType: "NATIONAL_ID", refreshed: true }).problem.kind).toBe("conflict");
    const generic = resolveSubmitRejection({ failure: { status: 503, code: "NETWORK", message: "We could not reach BeautyBOX.", fieldErrors: [] }, idType: "NATIONAL_ID", refreshed: true }).problem;
    expect(generic.kind).toBe("generic");
    expect(generic.repairs).toEqual([]);
    expect(generic.text).toContain("choose Send application");
  });

  it("lists what is missing from the saved checklist and from the unconfirmed answer once each", () => {
    expect(effectiveGaps(["slug", "payout"], ["payout", "documents.IDENTITY", "agreement"])).toEqual(["slug", "payout", "documents.IDENTITY", "agreement"]);
  });
});

it("words the code window so it stays true from the moment of asking until the code expires", () => {
  const text = stepUpSendingMessage("amina@example.test");
  expect(text).toBe(
    "Your 6-digit code goes to amina@example.test. It can take up to a minute to arrive. Nothing yet? Check your spam folder, or choose Send a new code.",
  );
  // No "now sending" that goes stale, and no claim that it has arrived.
  expect(text).not.toMatch(/we are emailing|we are sending|we emailed|we sent/i);
  expect(stepUpSendingMessage(null)).toContain("Your 6-digit code goes to your email.");
});

it("does not tell a seller to try again when the Seller Agreement is not published yet", () => {
  const failure = {
    status: 409, code: "PUBLICATION_BLOCKED",
    message: "The Seller Agreement is being finalised. Applications open once it is published.",
    fieldErrors: [{ field: "agreement", message: "The Seller Agreement is being finalised. Applications open once it is published." }],
  };
  expect(resolveSubmitRejection({ failure, idType: "NATIONAL_ID", refreshed: true }).problem).toEqual({
    kind: "generic", text: failure.message, repairs: [],
  });
});

describe("step 2: the name on the seller's ID or certificate", () => {
  it("asks for the name before the seller moves on", () => {
    expect(documentsStepErrors({ kycHolderName: " " }).kycHolderName).toBe("Enter the name exactly as it is written on your document.");
    expect(documentsStepErrors({ kycHolderName: "x".repeat(101) }).kycHolderName).toBeTruthy();
    expect(documentsStepErrors({ kycHolderName: "Amina Uwase" })).toEqual({});
  });

  it("saves the trimmed name and moves to step 3", () => {
    expect(documentsStepBody({ kycHolderName: "  Amina Uwase " })).toEqual({ onboardingStep: 3, kycHolderName: "Amina Uwase" });
  });

  it("takes the seller back to the name when it is the missing item", () => {
    const result = resolveSubmitRejection({
      failure: { status: 422, code: "VALIDATION_ERROR", message: "m", fieldErrors: [{ field: "kycHolderName", message: "x" }] },
      idType: "NATIONAL_ID",
      refreshed: true,
    });
    expect(result.problem.repairs).toEqual([{ key: "kycHolderName", label: "Name on your ID or certificate", step: 2, targetId: "sell-kycHolderName" }]);
    expect(firstErrorField({ kycHolderName: "x", label: "y" })).toBe("kycHolderName");
  });
});

describe("the shop web link made from the shop name", () => {
  it("drops accents instead of turning them into dashes", () => {
    expect(slugFrom("Élise Beauté")).toBe("elise-beaute");
    expect(slugFrom("  Glow by Amina! ")).toBe("glow-by-amina");
    expect(slugFrom("a".repeat(80))).toHaveLength(60);
    // Cutting at the limit never leaves a dash at the end, which the server would refuse.
    expect(slugFrom(`${"a".repeat(59)} b`)).toBe("a".repeat(59));
  });
});

// ---- Phase 2 M2b Task 6: autosave of the unfinished application, and the deferred M1 findings ----

describe("the shop web link made from a French or German name", () => {
  it("Cœur de Kigali gives coeur-de-kigali", () => {
    expect(slugFrom("Cœur de Kigali")).toBe("coeur-de-kigali");
    expect(slugFrom("Sœurs Beauté")).toBe("soeurs-beaute");
    expect(slugFrom("Æsthetic Glow")).toBe("aesthetic-glow");
  });

  it("Straße gives strasse", () => {
    expect(slugFrom("Straße")).toBe("strasse");
    expect(slugFrom("Schöne Straße")).toBe("schone-strasse");
  });
});

it("local draft never holds secret fields", () => {
  const everything = {
    shopName: "Glow by Amina", slug: "glow-by-amina", slugTouched: true, bio: "", neighborhood: "Kimironko", entityType: "INDIVIDUAL" as const,
    label: "My shop", hoursChoice: "MON_SAT" as const, customHours: customForm(null), payoutMethod: "MTN_MOMO_RWA" as const,
    phone: "0788123456", tin: "123456789", destination: "0788999888", accountHolderName: "Amina Uwase", kycHolderName: "Amina Uwase",
    addressText: "KG 7 Ave 12", lat: "-1.9441", lng: "30.0619", agreed: true, password: "synthetic-Seller-2026", otp: "123456", challengeId: "c1", turnstileToken: "t1",
  };
  const kept = localDraftFields(everything);
  const text = JSON.stringify(kept);
  for (const secret of ["0788123456", "123456789", "0788999888", "Amina Uwase", "KG 7 Ave", "-1.9441", "30.0619", "synthetic-Seller", "123456\"", "agreed", "otp", "challengeId", "turnstile"]) {
    expect(text).not.toContain(secret);
  }
  expect(Object.keys(kept).sort()).toEqual(["bio", "customHours", "entityType", "hoursChoice", "label", "neighborhood", "payoutMethod", "shopName"]);
});

describe("the copies kept on a shared phone", () => {
  function memoryStorage(entries: Record<string, string>) {
    const data = new Map(Object.entries(entries));
    return {
      get length() {
        return data.size;
      },
      key: (index: number) => [...data.keys()][index] ?? null,
      removeItem: (key: string) => void data.delete(key),
      keys: () => [...data.keys()].sort(),
    };
  }

  it("removes only the old screen's draft on an account change", () => {
    const storage = memoryStorage({ [draftKey("a")]: "{}", [draftKey("b")]: "{}", cart: "keep" });
    clearSellerDrafts(storage, "a");
    expect(storage.keys()).toEqual([draftKey("b"), "cart"]);
  });

  it("are all removed at sign-out, and nothing else is", () => {
    const storage = memoryStorage({ [draftKey("seller-a")]: "{}", [draftKey("seller-b")]: "{}", "beautybox:cart": "x", other: "y" });
    clearSellerDrafts(storage);
    expect(storage.keys()).toEqual(["beautybox:cart", "other"]);
  });

  it("are kept apart per seller", () => {
    expect(draftKey("seller-a")).not.toBe(draftKey("seller-b"));
    expect(draftKey("seller-a").startsWith(SELLER_DRAFT_PREFIX)).toBe(true);
  });
});

describe("what autosave sends to the server", () => {
  const saved: SavedShopFields = {
    shopName: "Glow", slug: "glow", bio: null, neighborhood: null, entityType: null, contactPhoneMasked: null, businessTinMasked: null,
    dispatch: null, payout: null, documents: [], kycHolderName: null,
  };
  const form = { ...hydrateOnboardingForm(saved) };
  const editing = { phone: true, tin: true, payout: true };

  it("includes a field changed back to its original text while its earlier save is still in flight", () => {
    const plan = autosavePlan(form, saved, { rejected: {}, editing, inFlight: { shopName: "Glow earlier", bio: "Earlier" } });
    expect(plan.body).toEqual({ shopName: "Glow", bio: null });
  });

  it("sends nothing when nothing changed", () => {
    expect(autosavePlan(form, saved, { rejected: {}, editing })).toEqual({ body: null, unsaved: [] });
  });

  it("sends each valid shop detail and the ID name on their own, never a phone, TIN or payout", () => {
    const plan = autosavePlan(
      { ...form, shopName: " Glow by Amina ", neighborhood: "Kimironko", entityType: "REGISTERED_BUSINESS", kycHolderName: " Amina Uwase ", phone: "0788123456", tin: "123456789", destination: "0788999888", accountHolderName: "Amina" },
      saved,
      { rejected: {}, editing },
    );
    expect(plan.body).toEqual({ shopName: "Glow by Amina", neighborhood: "Kimironko", entityType: "REGISTERED_BUSINESS", kycHolderName: "Amina Uwase" });
    expect(plan.unsaved).toEqual(["Contact phone", "Business TIN", "Payout details"]);
  });

  it("never sends a value that would fail the server's check, and says it is not saved", () => {
    const plan = autosavePlan({ ...form, shopName: "G" }, saved, { rejected: {}, editing });
    expect(plan.body).toBeNull();
    expect(plan.unsaved).toEqual(["Shop name"]);
  });

  it("stops saving a pasted pin after the rounded response", () => {
    const typed = { ...form, addressText: "KG 7 Ave 12", hoursChoice: "MON_SAT" as const, lat: "-1.9441237" };
    const dispatch = { label: "My shop", addressText: typed.addressText, lat: -1.944124, lng: 30.0619, hours: HOURS_PRESETS.MON_SAT.hours };
    expect(autosavePlan(typed, saved, { rejected: {}, editing }).body).toEqual({ dispatch });
    expect(autosavePlan(typed, { ...saved, dispatch }, { rejected: {}, editing }).body).toBeNull();
    expect(typed.lat).toBe("-1.9441237");
  });

  it("sends the dispatch place only when the whole place and its hours are complete", () => {
    const partial = autosavePlan({ ...form, addressText: "KG 7 Ave 12" }, saved, { rejected: {}, editing });
    expect(partial.body).toBeNull();
    expect(partial.unsaved).toEqual(["Dispatch location and opening hours"]);
    const complete = autosavePlan({ ...form, addressText: "KG 7 Ave 12", hoursChoice: "MON_SAT" }, saved, { rejected: {}, editing });
    expect(complete.body).toEqual({ dispatch: { label: "My shop", addressText: "KG 7 Ave 12", lat: -1.9441, lng: 30.0619, hours: HOURS_PRESETS.MON_SAT.hours } });
    expect(complete.unsaved).toEqual([]);
  });

  it("does not send again a value the server refused, until it changes", () => {
    const typed = { ...form, shopName: "Old name", bio: "Skin care" };
    const rejected = rejectedFromFieldErrors([{ field: "shopName", message: "Check your shop name." }], autosavePlan(typed, saved, { rejected: {}, editing }).body!);
    const plan = autosavePlan(typed, saved, { rejected, editing });
    expect(plan.body).toEqual({ bio: "Skin care" });
    expect(plan.unsaved).toEqual(["Shop name"]);
    expect(autosavePlan({ ...typed, shopName: "New name" }, saved, { rejected, editing }).body).toEqual({ shopName: "New name", bio: "Skin care" });
  });

  it("says Saved only for what was sent", () => {
    expect(autosaveStatusText("saved", [])).toBe("Saved");
    expect(autosaveStatusText("saved", ["Contact phone"])).toBe("Saved, except Contact phone. Choose Save and continue to save it.");
    expect(autosaveStatusText("saved", ["Contact phone", "Business TIN", "Payout details"])).toBe(
      "Saved, except Contact phone, Business TIN and Payout details. Choose Save and continue to save them.",
    );
    expect(autosaveStatusText("saving", [])).toBe("Saving…");
    expect(autosaveStatusText("offline", [])).toBe("Not saved — you are offline");
    expect(autosaveStatusText("error", [])).toBe("Not saved. Choose Save and continue to try again.");
    expect(autosaveStatusText("idle", ["Contact phone"])).toBe("");
  });
});

describe("when another screen saved the application first (409)", () => {
  const fresh: SavedShopFields = {
    shopName: "Glow from the other tab", slug: "glow", bio: "Bio from the other tab", neighborhood: "Remera", entityType: "INDIVIDUAL",
    contactPhoneMasked: null, businessTinMasked: null, dispatch: null, payout: null, documents: [], kycHolderName: null,
  };
  const mine = { ...hydrateOnboardingForm(fresh), shopName: "Glow typed here", bio: "My older bio", neighborhood: "Kimironko" };

  const previous = { ...fresh, shopName: "Original", bio: "Before" };

  it("keeps both divergent edits after moving focus", () => {
    const { values: merged, conflicts } = mergeConflictReload(fresh, mine, previous);
    expect(conflicts.map(item => item.group)).toEqual(["shopName", "bio"]);
    expect(autosavePlan(merged, fresh, { rejected: {}, editing: { phone: true, tin: true, payout: true }, blocked: conflicts.map(item => item.group) }).body).toEqual({ neighborhood: "Kimironko" });
    expect(merged).toMatchObject({ shopName: "Glow typed here", bio: "My older bio", neighborhood: "Kimironko" });
  });

  it("never mixes a locally moved pin with another address", () => {
    const dispatch = { label: "Shop", addressText: "Old address", lat: -1.94, lng: 30.06, hours: HOURS_PRESETS.MON_SAT.hours };
    const base = { ...fresh, dispatch };
    const local = { ...hydrateOnboardingForm(base), lat: "-1.95" };
    const other = { ...base, dispatch: { ...dispatch, addressText: "New address" } };
    const { values, conflicts } = mergeConflictReload(other, local, base);
    expect(conflicts.map(item => item.group)).toEqual(["dispatch"]);
    expect(restoreSavedGroup(values, other, "dispatch")).toMatchObject({ lat: "-1.94", addressText: "New address" });
    expect(values).toMatchObject({ lat: "-1.95", addressText: "Old address" });
  });

  it("keeps private edits after a manual save conflict without accepting the agreement", () => {
    const typed = { phone: "0788 123 456", tin: "100200300", payoutMethod: "BANK_TRANSFER" as const, destination: "123456789", accountHolderName: "Synthetic" };
    const merged = mergeConflictReload(fresh, { ...mine, ...typed, agreed: true }, previous).values;
    expect(merged).toMatchObject({ ...typed, editPhone: true, editTin: true, editPayout: true, agreed: false,
      shopName: mine.shopName, neighborhood: "Kimironko", bio: mine.bio });
  });

  it("detects changed private fields even with identical visible masks", () => {
    const original = { ...previous, contactPhoneMasked: "••456", businessTinMasked: "••300", phoneRevision: "a", tinRevision: "b",
      payout: { method: "BANK_TRANSFER" as const, accountHolderName: "Holder", version: 3 } };
    const changed = { ...original, phoneRevision: "c", tinRevision: "d", payout: { ...original.payout, version: 4 } };
    const typed = { ...hydrateOnboardingForm(original), phone: "0788 123 456", tin: "100200300", destination: "123456789",
      editPhone: true, editTin: true, editPayout: true };
    const result = mergeConflictReload(changed, typed, original);
    expect(result.conflicts.map(item => item.group)).toEqual(["phone", "tin", "payout"]);
    expect(result.values).toMatchObject({ phone: typed.phone, tin: typed.tin, destination: typed.destination, editPayout: true });
    expect(mergeConflictReload(original, typed, original).values).toMatchObject({ phone: typed.phone, tin: typed.tin, destination: typed.destination });
  });
});

describe("step 4 after the server refused the application", () => {
  const missingName = {
    status: 422, code: "VALIDATION_ERROR", message: "Complete the missing parts of your application.",
    fieldErrors: [{ field: "documents.IDENTITY", message: "x" }, { field: "kycHolderName", message: "x" }],
  };

  it("repair message names only existing buttons", () => {
    // Another screen finished the identity upload before the fresh look: only the name is still missing.
    const result = resolveSubmitRejection({ failure: missingName, idType: "NATIONAL_ID", refreshed: true, currentGaps: ["kycHolderName"] });
    expect(result.problem.repairs.map((repair) => repair.key)).toEqual(["kycHolderName"]);
    for (const repair of result.problem.repairs) expect(effectiveGaps(["kycHolderName"], result.unverifiedGaps)).toContain(repair.key);
    // Nothing is missing any more: no Fix buttons are named, and the cursor goes to the message.
    const none = resolveSubmitRejection({ failure: missingName, idType: "NATIONAL_ID", refreshed: true, currentGaps: [] });
    expect(none.problem).toEqual({ kind: "generic", text: "Complete the security check again, then choose Send application.", repairs: [] });
  });

  it("uses one label list for missing items and their Fix buttons", () => {
    for (const key of ["slug", "kycHolderName", "documents.IDENTITY", "dispatchHours", "payout"]) {
      expect(repairFor(key, "NATIONAL_ID")?.label).toBe(missingLabel(key));
    }
  });

  it("offers to look again when the fresh look did not answer", () => {
    expect(resolveSubmitRejection({ failure: missingName, idType: "NATIONAL_ID", refreshed: false }).problem.recheck).toBe(true);
    expect(resolveSubmitRejection({ failure: missingName, idType: "NATIONAL_ID", refreshed: true, currentGaps: ["kycHolderName"] }).problem.recheck).toBeFalsy();
  });
});

it("says a code is still open after a reload, with its Kigali expiry time", () => {
  // 12:32 UTC is 14:32 in Kigali.
  expect(openCodeNotice("amina@example.test", "2026-12-17T12:32:00.000Z")).toBe(
    "A code was already sent to amina@example.test. It works until 14:32 (Kigali time). Accept the seller agreement and complete the security check, then choose Send application to use it.",
  );
  expect(openCodeNotice(null, "2026-12-17T12:32:00.000Z")).toContain("sent to your email.");
});

it("uncertain 401 is not an MFA refusal", () => {
  // A gateway or firewall page with status 401 or 403 says nothing about the session.
  for (const status of [401, 403]) {
    const uncertain = { status, code: "UNCERTAIN", message: "We could not confirm whether that worked." };
    expect(routeStatusFailure(uncertain)).toBe("retry");
    expect(routeConfirmFailure(uncertain)).toBe("retryConfirm");
  }
  // A real refusal still moves on.
  expect(routeStatusFailure({ status: 401, code: "UNAUTHENTICATED" })).toBe("signedOut");
  expect(routeConfirmFailure({ status: 403, code: "FORBIDDEN" })).toBe("signInAgain");
});

describe("after a reload, when the save sent as the old page closed arrives late", () => {
  const before: SavedShopFields = {
    shopName: "Glow", slug: "glow", bio: null, neighborhood: "Remera", entityType: "REGISTERED_BUSINESS",
    contactPhoneMasked: "+250 7•• ••• 456", businessTinMasked: null, dispatch: null, payout: null, documents: [], kycHolderName: null,
  };
  const arrived: SavedShopFields = { ...before, bio: "Typed on the old page", kycHolderName: "Synthetic Holder" };
  const opened = hydrateOnboardingForm(before);

  it("takes the late save for every field not changed on this page, and keeps what was typed here", () => {
    const current = { ...opened, phone: "0788 123 456", editPhone: true, tin: "100200300", shopName: "Glow typed here" };
    const merged = mergeConflictReload(arrived, current, before).values;
    expect(merged.bio).toBe("Typed on the old page");
    expect(merged.kycHolderName).toBe("Synthetic Holder");
    expect(merged.shopName).toBe("Glow typed here");
    expect(merged).toMatchObject({ phone: "0788 123 456", editPhone: true, tin: "100200300", editTin: true });
  });

  it("is the saved draft when nothing was changed on this page", () => {
    expect(mergeConflictReload(arrived, opened, before).values).toEqual(hydrateOnboardingForm(arrived));
  });
});

describe("autosave status while saving is paused", () => {
  it("says Save and continue still works", () => {
    expect(autosaveStatusText("paused", ["Contact phone"])).toBe("Saving as you type is paused for a minute. Save and continue still works.");
  });
});

describe("signing out tells every other open /sell screen", () => {
  it("stops them first and redraws them once the session has ended", async () => {
    const heard: SignOutPhase[] = [];
    const unsubscribe = onSellerSignOut((phase) => heard.push(phase));
    announceSellerSignOut();
    announceSellerSignOut("done");
    await new Promise((resolve) => setTimeout(resolve, 50));
    unsubscribe();
    expect(heard).toEqual(["starting", "done"]);
  });
});
