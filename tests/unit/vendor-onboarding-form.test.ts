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
  slugFrom,
  stepUpFocusTarget,
  stepUpSendingMessage,
  type SavedShopFields,
} from "@/lib/vendor-onboarding-form";
import { customForm, HOURS_PRESETS } from "@/lib/weekly-hours";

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
      slug: "glow-by-amina",
      slugTouched: true,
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
      slug: "",
      slugTouched: false,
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
        { shopName: reloaded.form.shopName, slug: reloaded.form.slug, bio: reloaded.form.bio, neighborhood: reloaded.form.neighborhood, entityType: reloaded.form.entityType, phone: reloaded.form.phone, tin: reloaded.form.tin },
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
      [1, "sell-slug"],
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
    expect(result.problem.repairs).toEqual([{ key: "kycHolderName", label: "Name on your document", step: 2, targetId: "sell-kycHolderName" }]);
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
