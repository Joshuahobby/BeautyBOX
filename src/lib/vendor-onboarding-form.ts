// The rules behind the seller application's forms: what is checked before anything is sent, what is
// sent, and how the server's answers are matched back to fields. Kept apart from the screen so the
// cases that went wrong (a TIN that could not be saved, server messages that never reached their
// field) are covered by tests.

import { choiceOf, customForm, hoursFromForm, type CustomHoursForm, type HoursChoice, type WeeklyHours, DAYS } from "./weekly-hours";

export type Entity = "REGISTERED_BUSINESS" | "INDIVIDUAL";
export type PayoutMethod = "MTN_MOMO_RWA" | "AIRTEL_RWA" | "BANK_TRANSFER";

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SLUG_MAX = 60;
const ALT_MAX = 240;

export type EditingFlags = { phone: boolean; tin: boolean; payout: boolean };

/**
 * Which saved details are open for typing. A value that is not saved yet is always open, whatever
 * the "change" buttons say, so a seller can never be stuck without a field to type it into.
 */
export function editingFlags(
  shop: { contactPhoneMasked: string | null; businessTinMasked: string | null; payout: unknown | null },
  toggles: EditingFlags,
): EditingFlags {
  return {
    phone: toggles.phone || !shop.contactPhoneMasked,
    tin: toggles.tin || !shop.businessTinMasked,
    payout: toggles.payout || !shop.payout,
  };
}

// ---- Step 1 -----------------------------------------------------------------------------------

export type ShopStepInput = {
  shopName: string;
  slug: string;
  bio: string;
  neighborhood: string;
  entityType: Entity | "";
  phone: string;
  tin: string;
};

export function shopStepErrors(input: ShopStepInput, editing: EditingFlags): Record<string, string> {
  const found: Record<string, string> = {};
  if (input.shopName.trim().length < 2) found.shopName = "Enter your shop name.";
  if (!slugIsValid(input.slug)) {
    found.slug = `Use 3 to ${SLUG_MAX} lowercase letters, digits or single dashes, for example glow-by-amina.`;
  }
  if (!input.neighborhood) found.neighborhood = "Choose the area of Kigali your shop is in.";
  if (!input.entityType) found.entityType = "Choose the type of seller.";
  if (editing.phone && !input.phone.trim()) found.contactPhone = "Enter a phone number customers and BeautyBOX can reach.";
  if (input.entityType === "REGISTERED_BUSINESS" && editing.tin && !/^\d{9}$/.test(input.tin.replace(/\s+/g, ""))) {
    found.businessTin = "Enter the 9-digit TIN from your tax certificate.";
  }
  if (input.bio.length > 600) found.bio = "Keep this under 600 characters.";
  return found;
}

export function shopStepBody(input: ShopStepInput, editing: EditingFlags, saved: { hasSavedTin: boolean }): Record<string, unknown> {
  const body: Record<string, unknown> = {
    onboardingStep: 2,
    shopName: input.shopName.trim(),
    slug: input.slug,
    bio: input.bio.trim() || null,
    neighborhood: input.neighborhood,
    entityType: input.entityType,
  };
  if (editing.phone) body.contactPhone = input.phone.trim();
  if (input.entityType === "REGISTERED_BUSINESS" && editing.tin) body.businessTin = input.tin.replace(/\s+/g, "");
  // An individual has no business TIN: a saved one is cleared.
  if (input.entityType === "INDIVIDUAL" && saved.hasSavedTin) body.businessTin = null;
  return body;
}

/** The web link suggested from the shop name. Accents are dropped ("Élise" gives "elise"). */
export function slugFrom(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, SLUG_MAX)
    .replace(/-+$/, "");
}

/** Whether a link can be saved as it is. */
export const slugIsValid = (slug: string) => slug.length >= 3 && slug.length <= SLUG_MAX && SLUG.test(slug);

/** The description the server stores with the logo: never longer than it accepts. */
export function logoAlt(shopName: string): string {
  const name = shopName.trim() || "Shop";
  return `${name.slice(0, ALT_MAX - " logo".length)} logo`;
}

// ---- Step 2 -----------------------------------------------------------------------------------

/** The name on the National ID or RDB certificate, which BeautyBOX compares with the payout name. */
export function documentsStepErrors(input: { kycHolderName: string }): Record<string, string> {
  const length = input.kycHolderName.trim().length;
  return length < 2 || length > 100 ? { kycHolderName: "Enter the name exactly as it is written on your document." } : {};
}

export function documentsStepBody(input: { kycHolderName: string }): Record<string, unknown> {
  return { onboardingStep: 3, kycHolderName: input.kycHolderName.trim() };
}

// ---- Step 3 -----------------------------------------------------------------------------------

export type DispatchStepInput = {
  label: string;
  addressText: string;
  lat: string;
  lng: string;
  hoursChoice: HoursChoice | "";
  customHours: CustomHoursForm;
  method: PayoutMethod;
  destination: string;
  holder: string;
};

export function dispatchStepErrors(input: DispatchStepInput, editingPayout: boolean): Record<string, string> {
  const found: Record<string, string> = {};
  const latitude = Number(input.lat);
  const longitude = Number(input.lng);
  if (input.label.trim().length < 2) found.label = "Name this place, for example your shop or stockroom.";
  if (input.addressText.trim().length < 5) found.addressText = "Enter the street or landmark riders should go to.";
  if (!input.lat.trim() || !Number.isFinite(latitude) || latitude < -2.9 || latitude > -1.0) found.lat = "Enter a latitude inside Rwanda, for example -1.9441.";
  if (!input.lng.trim() || !Number.isFinite(longitude) || longitude < 28.8 || longitude > 31.0) found.lng = "Enter a longitude inside Rwanda, for example 30.0619.";
  const week = hoursFromForm(input.hoursChoice, input.customHours);
  if (!week.ok) Object.assign(found, week.errors);
  if (editingPayout) {
    if (!input.destination.trim()) found.destination = input.method === "BANK_TRANSFER" ? "Enter the bank account number." : "Enter the Mobile Money number.";
    if (input.holder.trim().length < 2) found.accountHolderName = "Enter the name on the account.";
  }
  return found;
}

export function dispatchStepBody(input: DispatchStepInput, editingPayout: boolean): Record<string, unknown> {
  const week = hoursFromForm(input.hoursChoice, input.customHours);
  const body: Record<string, unknown> = {
    onboardingStep: 4,
    // dispatchStepErrors has already refused an unfinished choice of hours.
    dispatch: {
      label: input.label.trim(), addressText: input.addressText.trim(), lat: Number(input.lat), lng: Number(input.lng),
      ...(week.ok ? { hours: week.hours } : {}),
    },
  };
  if (editingPayout) body.payout = { method: input.method, destination: input.destination.trim(), accountHolderName: input.holder.trim() };
  return body;
}

// ---- Matching the server's answers to fields ----------------------------------------------------

/**
 * The server names nested fields with a path ("payout.destination"). Each message is kept under that
 * exact path, under the field's own name ("destination", which the inputs use) and under the section
 * ("payout", for a message shown above the section). An exact name is never overwritten.
 */
export function normalizeFieldErrors(items: readonly { field: string; message: string }[]): Record<string, string> {
  const found: Record<string, string> = {};
  for (const item of items) found[item.field] = item.message;
  for (const item of items) {
    const parts = item.field.split(".");
    if (parts.length < 2) continue;
    found[parts[parts.length - 1]!] ??= item.message;
    found[parts[0]!] ??= item.message;
  }
  return found;
}

// The order a person reads the application in; the first message in this order gets the focus.
const FIELD_ORDER = [
  "shopName", "slug", "bio", "neighborhood", "entityType", "contactPhone", "businessTin",
  "kycHolderName",
  "label", "addressText", "lat", "lng", "hours", ...DAYS.map((day) => `hours-${day}` as const), "destination", "accountHolderName",
] as const;

export function firstErrorField(errors: Record<string, string>): string | undefined {
  return FIELD_ORDER.find((name) => errors[name]);
}

// ---- The e-mailed code --------------------------------------------------------------------------

export type StepUpChallenge = { challengeId: string; expiresAt: string; version: number };

/**
 * The code that was already sent, if it still fits: the same version of the application and not
 * expired. A new code is not requested then, so a mistyped digit does not lock the seller out for
 * the minute the server waits between codes.
 */
export function reusableChallenge<T extends StepUpChallenge>(challenge: T | null, version: number, nowMs: number): T | null {
  if (!challenge || challenge.version !== version) return null;
  const expires = Date.parse(challenge.expiresAt);
  return Number.isFinite(expires) && expires > nowMs ? challenge : null;
}

// ---- Starting the forms from the saved application ----------------------------------------------

export const KIGALI_CENTRE = { lat: "-1.9441", lng: "30.0619" };

/** The parts of the saved application the forms start from. */
export type SavedShopFields = {
  shopName: string;
  slug: string | null;
  bio: string | null;
  neighborhood: string | null;
  entityType: Entity | null;
  contactPhoneMasked: string | null;
  businessTinMasked: string | null;
  dispatch: { label: string; addressText: string; lat: number; lng: number; hours: WeeklyHours | null } | null;
  payout: { method: PayoutMethod; accountHolderName: string } | null;
  documents: readonly { docType: string }[];
  kycHolderName: string | null;
};

/** Everything a seller can type or pick in the application: one value per control. */
export type OnboardingFormValues = {
  shopName: string;
  slug: string;
  slugTouched: boolean;
  bio: string;
  neighborhood: string;
  entityType: Entity | "";
  phone: string;
  editPhone: boolean;
  tin: string;
  editTin: boolean;
  label: string;
  addressText: string;
  lat: string;
  lng: string;
  hoursChoice: HoursChoice | "";
  customHours: CustomHoursForm;
  payoutMethod: PayoutMethod;
  destination: string;
  accountHolderName: string;
  editPayout: boolean;
  idType: "NATIONAL_ID" | "PASSPORT";
  kycHolderName: string;
  agreed: boolean;
};

/**
 * Every control's starting value, taken from one saved snapshot. Used when the screen opens and
 * again when the seller reloads on purpose, so a field can never keep an older value next to a
 * newer version. A phone number, TIN or payout number is never read back: only its masked form is
 * shown, and the seller opens the field to type a new one. The agreement is always asked again.
 */
export function hydrateOnboardingForm(shop: SavedShopFields): OnboardingFormValues {
  return {
    shopName: shop.shopName,
    slug: shop.slug ?? "",
    slugTouched: Boolean(shop.slug),
    bio: shop.bio ?? "",
    neighborhood: shop.neighborhood ?? "",
    entityType: shop.entityType ?? "",
    phone: "",
    editPhone: !shop.contactPhoneMasked,
    tin: "",
    editTin: !shop.businessTinMasked,
    label: shop.dispatch?.label ?? "My shop",
    addressText: shop.dispatch?.addressText ?? "",
    lat: shop.dispatch ? String(shop.dispatch.lat) : KIGALI_CENTRE.lat,
    lng: shop.dispatch ? String(shop.dispatch.lng) : KIGALI_CENTRE.lng,
    hoursChoice: choiceOf(shop.dispatch?.hours ?? null),
    customHours: customForm(shop.dispatch?.hours ?? null),
    payoutMethod: shop.payout?.method ?? "MTN_MOMO_RWA",
    destination: "",
    accountHolderName: shop.payout?.accountHolderName ?? "",
    editPayout: !shop.payout,
    idType: shop.documents.some((doc) => doc.docType === "PASSPORT") ? "PASSPORT" : "NATIONAL_ID",
    kycHolderName: shop.kycHolderName ?? "",
    agreed: false,
  };
}

/** The saved application and the form values that belong to it, always taken together. */
export function reloadSnapshot<T extends SavedShopFields>(shop: T): { shop: T; form: OnboardingFormValues } {
  return { shop, form: hydrateOnboardingForm(shop) };
}

/**
 * Applies a fresh look at the documents without touching what the seller is typing. Only the
 * documents, the checklist and the status move; the version stays the one the forms were built on,
 * so a later save of those forms is checked against it and a change made on another screen is
 * reported instead of being overwritten.
 */
export function mergeDocumentRefresh<T extends { version: number; status: string; documents: unknown; readiness: unknown }>(
  current: T,
  fresh: T,
): { shop: T; changedElsewhere: boolean } {
  return {
    shop: { ...current, documents: fresh.documents, readiness: fresh.readiness, status: fresh.status },
    changedElsewhere: fresh.version !== current.version,
  };
}

// ---- The e-mailed code: expiry and what is usable ------------------------------------------------

export const STEP_UP_CODE_EXPIRED = "This code has expired. Choose Send a new code.";
/**
 * The send starts after the server's reply and the window can be reopened minutes later, so the
 * words claim neither that it is still sending nor that it has arrived.
 */
export const stepUpSendingMessage = (email: string | null) =>
  `Your 6-digit code goes to ${email ?? "your email"}. It can take up to a minute to arrive. Nothing yet? Check your spam folder, or choose Send a new code.`;
export const STEP_UP_CHECK_AGAIN =
  "The security check is used up each time you try. Close this window, complete the check again, then choose Send application. If the code no longer works, choose Send a new code.";

/**
 * The code to keep while a request for a new one is under way. Asking again by choice keeps a code
 * that is still usable (the request may be refused, and that code may still work); anything else
 * is cleared first, so a refused or failed request can never leave an expired or outdated code
 * that could still be sent.
 */
export function challengeHeldWhileIssuing<T extends StepUpChallenge>(kept: T | null, version: number, nowMs: number, explicitResend: boolean): T | null {
  return explicitResend ? reusableChallenge(kept, version, nowMs) : null;
}

/** Milliseconds until the code stops working (0 once it has), or null when there is none. */
export function msUntilExpiry(challenge: StepUpChallenge | null, nowMs: number): number | null {
  if (!challenge) return null;
  const expires = Date.parse(challenge.expiresAt);
  return Number.isFinite(expires) ? Math.max(0, expires - nowMs) : 0;
}

export type StepUpSubmitCheck =
  | { ok: true; proof: { challengeId: string; otp: string } }
  | { ok: false; reason: "none" | "expired" | "format"; message: string };

/** The last look before the code is sent: still the right application, not expired, six digits. */
export function checkStepUpSubmit(challenge: StepUpChallenge | null, version: number, otp: string, nowMs: number): StepUpSubmitCheck {
  if (!challenge || challenge.version !== version) return { ok: false, reason: "none", message: "We could not send a code yet. Choose Send a new code." };
  if (!reusableChallenge(challenge, version, nowMs)) return { ok: false, reason: "expired", message: STEP_UP_CODE_EXPIRED };
  const code = otp.trim();
  if (!/^\d{6}$/.test(code)) return { ok: false, reason: "format", message: "Enter the 6-digit code from your email." };
  return { ok: true, proof: { challengeId: challenge.challengeId, otp: code } };
}

/** Where the cursor goes after a wrong code: the code field when it can be used, else the way out. */
export function stepUpFocusTarget(input: { hasCodeError: boolean; active: boolean; checkReady: boolean }): "code" | "close" | null {
  if (!input.hasCodeError || !input.active) return null;
  return input.checkReady ? "code" : "close";
}

// ---- When sending the application is refused ------------------------------------------------------

/** Which control to take the seller to for each missing item, and the step it is on. */
const REPAIR: Record<string, { step: 1 | 2 | 3; targetId: (idType: string) => string }> = {
  slug: { step: 1, targetId: () => "sell-slug" },
  neighborhood: { step: 1, targetId: () => "sell-neighborhood" },
  entityType: { step: 1, targetId: () => "sell-entityType" },
  contactPhone: { step: 1, targetId: () => "sell-contactPhone" },
  businessTin: { step: 1, targetId: () => "sell-businessTin" },
  kycHolderName: { step: 2, targetId: () => "sell-kycHolderName" },
  "documents.RDB_CERTIFICATE": { step: 2, targetId: () => "sell-doc-RDB_CERTIFICATE" },
  "documents.TIN_CERTIFICATE": { step: 2, targetId: () => "sell-doc-TIN_CERTIFICATE" },
  "documents.IDENTITY": { step: 2, targetId: (idType) => `sell-doc-${idType}` },
  dispatch: { step: 3, targetId: () => "sell-label" },
  dispatchHours: { step: 3, targetId: () => "sell-hours" },
  payout: { step: 3, targetId: () => "sell-method" },
};

const REPAIR_LABEL: Record<string, string> = {
  slug: "Shop web link",
  neighborhood: "Area of Kigali",
  entityType: "Type of seller",
  contactPhone: "Contact phone number",
  businessTin: "Business TIN",
  kycHolderName: "Name on your document",
  "documents.RDB_CERTIFICATE": "Business registration certificate",
  "documents.TIN_CERTIFICATE": "Tax (TIN) certificate",
  "documents.IDENTITY": "National ID or passport",
  dispatch: "Dispatch location",
  dispatchHours: "Opening hours",
  payout: "Payout details",
};

export type RepairAction = { key: string; label: string; step: 1 | 2 | 3; targetId: string };

/** The button that fixes one missing item, or null when the item is fixed on step 4 itself (the agreement). */
export function repairFor(key: string, idType: string): RepairAction | null {
  const target = REPAIR[key];
  if (!target) return null;
  return { key, label: REPAIR_LABEL[key] ?? "A required detail", step: target.step, targetId: target.targetId(idType) };
}

export type SubmitProblem = { kind: "generic" | "coverage" | "conflict" | "repair"; text: string; repairs: RepairAction[] };

export type SubmitFailure = { status: number; code: string | null; message: string; fieldErrors: readonly { field: string; message: string }[] };

/**
 * What the seller is told when the server refused the application, and the one thing that fixes
 * it. Missing items named by the server become repair actions at once, whether or not looking at
 * the saved application again worked; if it did not, those items stay listed (unverifiedGaps)
 * rather than being hidden by an older "everything is in place" checklist.
 */
export function resolveSubmitRejection(input: { failure: SubmitFailure; idType: string; refreshed: boolean }): {
  problem: SubmitProblem;
  unverifiedGaps: string[];
} {
  const { failure, idType, refreshed } = input;
  const repairs: RepairAction[] = [];
  for (const item of failure.fieldErrors) {
    const repair = repairFor(item.field, idType);
    if (repair && !repairs.some((existing) => existing.key === repair.key)) repairs.push(repair);
  }
  // Nothing the seller does can change this, so no "try again" follows it.
  if (failure.code === "PUBLICATION_BLOCKED") return { problem: { kind: "generic", text: failure.message, repairs: [] }, unverifiedGaps: [] };
  if (failure.code === "OUTSIDE_COVERAGE") {
    return { problem: { kind: "coverage", text: "Your dispatch pin is outside our delivery area. Move the pin in step 3, then send your application again.", repairs: [] }, unverifiedGaps: [] };
  }
  if (failure.code === "VERSION_CONFLICT") {
    return { problem: { kind: "conflict", text: "Your application changed on another screen. Reload it to see the latest, then send it again.", repairs: [] }, unverifiedGaps: [] };
  }
  if (failure.code === "VALIDATION_ERROR" && repairs.length > 0) {
    // The Send button is off until these are fixed, so the words never ask for it.
    return {
      problem: { kind: "repair", text: "Your application is missing some details. Use the Fix buttons in the list above to add them.", repairs },
      unverifiedGaps: refreshed ? [] : repairs.map((item) => item.key),
    };
  }
  return {
    problem: { kind: "generic", text: `${failure.message} Complete the security check again, then choose Send application.`, repairs: [] },
    unverifiedGaps: [],
  };
}

/** The saved checklist plus anything the server named that could not be confirmed, each once. */
export function effectiveGaps(saved: readonly string[], unverified: readonly string[]): string[] {
  return [...saved, ...unverified.filter((key) => !saved.includes(key))];
}
