// The rules behind the seller application's forms: what is checked before anything is sent, what is
// sent, and how the server's answers are matched back to fields. Kept apart from the screen so the
// cases that went wrong (a TIN that could not be saved, server messages that never reached their
// field) are covered by tests.

import { missingLabel } from "@/components/vendor/labels";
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

// Letters that have no accent to drop: written out the way French and German spell them without it.
const SPELLED_OUT: Record<string, string> = { œ: "oe", Œ: "OE", æ: "ae", Æ: "AE", ß: "ss", ẞ: "SS" };

/** The web link suggested from the shop name. Accents are dropped ("Élise" gives "elise", "Cœur" gives "coeur"). */
export function slugFrom(name: string): string {
  return name
    .replace(/[œŒæÆßẞ]/g, (letter) => SPELLED_OUT[letter]!)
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
  phoneRevision?: string | null;
  tinRevision?: string | null;
  dispatch: { label: string; addressText: string; lat: number; lng: number; hours: WeeklyHours | null } | null;
  payout: { method: PayoutMethod; accountHolderName: string; version?: number } | null;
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

export type RepairAction = { key: string; label: string; step: 1 | 2 | 3; targetId: string };

/** The button that fixes one missing item, or null when the item is fixed on step 4 itself (the agreement). */
export function repairFor(key: string, idType: string): RepairAction | null {
  const target = REPAIR[key];
  if (!target) return null;
  // One list of names for a missing item, the same as the checklist above the Fix buttons.
  return { key, label: missingLabel(key), step: target.step, targetId: target.targetId(idType) };
}

/** `recheck`: the fresh look at the application did not answer, so the seller is offered to look again. */
export type SubmitProblem = { kind: "generic" | "coverage" | "conflict" | "repair"; text: string; repairs: RepairAction[]; recheck?: boolean };

/** Said when the server's missing items are all in place by the time the application was looked at again. */
export const SUBMIT_CHECK_AGAIN = "Complete the security check again, then choose Send application.";

export type SubmitFailure = { status: number; code: string | null; message: string; fieldErrors: readonly { field: string; message: string }[] };

/**
 * What the seller is told when the server refused the application, and the one thing that fixes
 * it. Missing items named by the server become repair actions at once, whether or not looking at
 * the saved application again worked; if it did not, those items stay listed (unverifiedGaps)
 * rather than being hidden by an older "everything is in place" checklist.
 *
 * When the fresh look worked, `currentGaps` is its checklist: only the items still on it keep a
 * repair action, because only those have a Fix button on the page. If none is left, the seller is
 * told to send again.
 */
export function resolveSubmitRejection(input: { failure: SubmitFailure; idType: string; refreshed: boolean; currentGaps?: readonly string[] }): {
  problem: SubmitProblem;
  unverifiedGaps: string[];
} {
  const { failure, idType, refreshed, currentGaps } = input;
  const named: RepairAction[] = [];
  for (const item of failure.fieldErrors) {
    const repair = repairFor(item.field, idType);
    if (repair && !named.some((existing) => existing.key === repair.key)) named.push(repair);
  }
  const repairs = refreshed && currentGaps ? named.filter((repair) => currentGaps.includes(repair.key)) : named;
  const recheck = refreshed ? {} : { recheck: true };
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
      problem: { kind: "repair", text: "Your application is missing some details. Use the Fix buttons in the list above to add them.", repairs, ...recheck },
      unverifiedGaps: refreshed ? [] : repairs.map((item) => item.key),
    };
  }
  if (failure.code === "VALIDATION_ERROR" && named.length > 0) {
    // Everything the server named was in place by the time we looked again.
    return { problem: { kind: "generic", text: SUBMIT_CHECK_AGAIN, repairs: [] }, unverifiedGaps: [] };
  }
  return {
    problem: { kind: "generic", text: `${failure.message} ${SUBMIT_CHECK_AGAIN}`, repairs: [], ...recheck },
    unverifiedGaps: [],
  };
}

/** The saved checklist plus anything the server named that could not be confirmed, each once. */
export function effectiveGaps(saved: readonly string[], unverified: readonly string[]): string[] {
  return [...saved, ...unverified.filter((key) => !saved.includes(key))];
}

// ---- Step 4 after a reload: a code that is still open ---------------------------------------------

const KIGALI_TIME = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Africa/Kigali" });

/** Step 4 after a reload or an evicted tab: a code is still open, so the seller does not ask for another. */
export function openCodeNotice(email: string | null, expiresAt: string): string {
  return `A code was already sent to ${email ?? "your email"}. It works until ${KIGALI_TIME.format(new Date(expiresAt))} (Kigali time). Accept the seller agreement and complete the security check, then choose Send application to use it.`;
}

// ---- Autosave of the unfinished application ----------------------------------------------------------
//
// While the seller types, steps 1 to 3 are saved to the server after each pause (useDebouncedSave).
// Only details the server keeps as they are typed are sent: the shop details and the name on the ID,
// each on its own once it passes the server's own check, and the dispatch place only as a whole
// (place, pin and hours together). The phone number, TIN and payout details are never sent by
// autosave: they are saved, encrypted, when the seller chooses Save and continue. The status line
// never says "Saved" for a detail that was not sent.

/** What autosave reads from the form. The phone, TIN and payout fields are read only to say they are not saved yet. */
export type AutosaveForm = Pick<
  OnboardingFormValues,
  | "shopName" | "slug" | "bio" | "neighborhood" | "entityType" | "kycHolderName"
  | "label" | "addressText" | "lat" | "lng" | "hoursChoice" | "customHours"
  | "phone" | "tin" | "payoutMethod" | "destination" | "accountHolderName"
>;

/** The part of the form that autosave may send: what the saver watches for changes. No private detail is in it. */
export function autosaveSource(form: AutosaveForm) {
  return {
    shopName: form.shopName, slug: form.slug, bio: form.bio, neighborhood: form.neighborhood, entityType: form.entityType,
    kycHolderName: form.kycHolderName,
    label: form.label, addressText: form.addressText, lat: form.lat, lng: form.lng, hoursChoice: form.hoursChoice, customHours: form.customHours,
  };
}

/** Values the server refused, by group, so the same value is not sent again until it changes. */
export type RejectedValues = Record<string, string>;

const AUTOSAVE_LABEL = {
  shopName: "Shop name",
  slug: "Shop web link",
  bio: "About your shop",
  neighborhood: "Area of Kigali",
  entityType: "Type of seller",
  phone: "Contact phone",
  tin: "Business TIN",
  kycHolderName: "Name on your ID or certificate",
  dispatch: "Dispatch location and opening hours",
  payout: "Payout details",
} as const;

/**
 * The partial update to send now (null when there is nothing), and the names of the changed details
 * that are not sent: not valid yet, refused by the server, or private.
 */
export function autosavePlan(
  form: AutosaveForm,
  saved: SavedShopFields,
  options: { rejected: RejectedValues; editing: EditingFlags; inFlight?: Record<string, unknown>; blocked?: readonly string[] },
): { body: Record<string, unknown> | null; unsaved: string[] } {
  const body: Record<string, unknown> = {};
  const unsaved: string[] = [];
  const offer = (key: keyof typeof AUTOSAVE_LABEL, valid: boolean, value: unknown) => {
    if (valid && !options.blocked?.includes(key) && options.rejected[key] !== JSON.stringify(value)) body[key] = value;
    else unsaved.push(AUTOSAVE_LABEL[key]);
  };

  // A final save must work both before and after the previous request commits,
  // including when the seller changed a field back to its acknowledged value.
  const sending = options.inFlight ?? {};
  const name = form.shopName.trim();
  if ("shopName" in sending || name !== saved.shopName) offer("shopName", name.length >= 2 && name.length <= 80, name);
  if ("slug" in sending || form.slug !== (saved.slug ?? "")) offer("slug", slugIsValid(form.slug), form.slug);
  const bio = form.bio.trim() || null;
  if ("bio" in sending || bio !== (saved.bio ?? null)) offer("bio", (bio ?? "").length <= 600, bio);
  if ("neighborhood" in sending || form.neighborhood !== (saved.neighborhood ?? "")) offer("neighborhood", form.neighborhood.trim().length >= 2 && form.neighborhood.length <= 80, form.neighborhood);
  if ("entityType" in sending || form.entityType !== (saved.entityType ?? "")) offer("entityType", form.entityType !== "", form.entityType);
  if (options.editing.phone && form.phone.trim()) unsaved.push(AUTOSAVE_LABEL.phone);
  if (form.entityType === "REGISTERED_BUSINESS" && options.editing.tin && form.tin.trim()) unsaved.push(AUTOSAVE_LABEL.tin);

  const holder = form.kycHolderName.trim();
  if ("kycHolderName" in sending || holder !== (saved.kycHolderName ?? "")) offer("kycHolderName", holder.length >= 2 && holder.length <= 100, holder);

  // The dispatch place goes as one whole: a pin without its hours, or hours without a place, is never sent.
  const start = hydrateOnboardingForm(saved);
  const place = (values: Pick<AutosaveForm, "label" | "addressText" | "lat" | "lng" | "hoursChoice" | "customHours">) =>
    JSON.stringify([values.label, values.addressText, values.lat, values.lng, values.hoursChoice, values.hoursChoice === "CUSTOM" ? values.customHours : null]);
  if ("dispatch" in sending || place(form) !== place(start)) {
    const input = { ...form, method: form.payoutMethod, destination: "", holder: "" };
    const complete = Object.keys(dispatchStepErrors(input, false)).length === 0 && form.label.trim().length <= 80 && form.addressText.trim().length <= 240;
    const candidate = complete ? (dispatchStepBody(input, false).dispatch as Record<string, unknown>) : null;
    const savedPlace = saved.dispatch
      ? JSON.stringify({ label: saved.dispatch.label, addressText: saved.dispatch.addressText, lat: saved.dispatch.lat, lng: saved.dispatch.lng, hours: saved.dispatch.hours })
      : null;
    if (!candidate) unsaved.push(AUTOSAVE_LABEL.dispatch);
    else if ("dispatch" in sending || JSON.stringify(candidate) !== savedPlace) offer("dispatch", true, candidate);
  }

  if (options.editing.payout) {
    const changed =
      form.destination.trim() !== "" ||
      form.accountHolderName.trim() !== (saved.payout?.accountHolderName ?? "") ||
      form.payoutMethod !== (saved.payout?.method ?? "MTN_MOMO_RWA");
    if (changed) unsaved.push(AUTOSAVE_LABEL.payout);
  }

  return { body: Object.keys(body).length ? body : null, unsaved };
}

/** The groups the server named in a refusal, with the value that was refused. */
export function rejectedFromFieldErrors(fieldErrors: readonly { field: string; message?: string }[], body: Record<string, unknown>): RejectedValues {
  const found: RejectedValues = {};
  for (const item of fieldErrors) {
    const group = item.field.split(".")[0]!;
    if (group in body) found[group] = JSON.stringify(body[group]);
  }
  return found;
}

const listOf = (names: readonly string[]) =>
  names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

/** The words of the status line under the step heading. Empty while nothing has been tried since the last change. */
/** Shown after the server said there were too many saves while typing; Save and continue has its own allowance. */
export const AUTOSAVE_PAUSED = "Saving as you type is paused for a minute. Save and continue still works.";

export function autosaveStatusText(state: "idle" | "saving" | "saved" | "offline" | "error" | "paused", unsaved: readonly string[]): string {
  if (state === "saving") return "Saving…";
  if (state === "paused") return AUTOSAVE_PAUSED;
  if (state === "offline") return "Not saved — you are offline";
  if (state === "error") return "Not saved. Choose Save and continue to try again.";
  if (state === "idle") return "";
  if (unsaved.length === 0) return "Saved";
  return `Saved, except ${listOf(unsaved)}. Choose Save and continue to save ${unsaved.length === 1 ? "it" : "them"}.`;
}

/** The form field each input's id belongs to: used to keep the field being typed when another screen saved first. */
const TYPING_FIELD = {
  "sell-shopName": "shopName",
  "sell-slug": "slug",
  "sell-bio": "bio",
  "sell-contactPhone": "phone",
  "sell-businessTin": "tin",
  "sell-kycHolderName": "kycHolderName",
  "sell-label": "label",
  "sell-addressText": "addressText",
  "sell-lat": "lat",
  "sell-lng": "lng",
  "sell-destination": "destination",
  "sell-accountHolderName": "accountHolderName",
} as const satisfies Record<string, keyof OnboardingFormValues>;

type TypingField = (typeof TYPING_FIELD)[keyof typeof TYPING_FIELD];

export function typingFieldFor(id: string | null | undefined): TypingField | null {
  return id && Object.hasOwn(TYPING_FIELD, id) ? TYPING_FIELD[id as keyof typeof TYPING_FIELD] : null;
}

/** A focused field was changed on both screens. Keep the text visible until the seller decides. */
export function fieldConflict(field: TypingField) {
  const group = field === "destination" || field === "accountHolderName" ? "payout"
    : field === "label" || field === "addressText" || field === "lat" || field === "lng" ? "dispatch" : field;
  const input = field === "phone" ? "contactPhone" : field === "tin" ? "businessTin" : field;
  const property = group === "phone" || group === "tin" ? input : group;
  return { field, group, property, inputId: "sell-" + input, label: AUTOSAVE_LABEL[group] };
}

/** Compare each edit with the last acknowledged snapshot. Masked values alone can collide. */
export function mergeConflictReload(
  fresh: SavedShopFields,
  current: OnboardingFormValues,
  typing: TypingField | null,
  previous: SavedShopFields,
): OnboardingFormValues {
  const base = hydrateOnboardingForm(previous);
  const server = hydrateOnboardingForm(fresh);
  const local = { ...current, agreed: false };
  const changed = (key: keyof OnboardingFormValues) => {
    if (key === "phone" || key === "editPhone") return previous.phoneRevision !== fresh.phoneRevision || previous.contactPhoneMasked !== fresh.contactPhoneMasked;
    if (key === "tin" || key === "editTin") return previous.tinRevision !== fresh.tinRevision || previous.businessTinMasked !== fresh.businessTinMasked;
    if (key === "payoutMethod" || key === "destination" || key === "accountHolderName" || key === "editPayout") {
      return JSON.stringify(previous.payout) !== JSON.stringify(fresh.payout);
    }
    return JSON.stringify(base[key]) !== JSON.stringify(server[key]);
  };
  for (const key of Object.keys(local) as (keyof OnboardingFormValues)[]) {
    if (changed(key)) Object.assign(local, { [key]: base[key] });
  }
  const merged = mergeAfterReload(fresh, base, local);
  if (typing) {
    Object.assign(merged, { [typing]: current[typing] });
    if (typing === "slug") merged.slugTouched = true;
    if (typing === "phone") merged.editPhone = true;
    if (typing === "tin") merged.editTin = true;
    if (typing === "destination" || typing === "accountHolderName") merged.editPayout = true;
  }
  return merged;
}

/**
 * After a reload, the save sent as the old page closed can arrive after this page first read the
 * draft. The saved version then wins for every field the seller has not changed on this page since it
 * opened (`opened`); what they changed here meanwhile is kept, and saved after the next pause.
 */
export function mergeAfterReload(fresh: SavedShopFields, opened: OnboardingFormValues, current: OnboardingFormValues): OnboardingFormValues {
  const next: OnboardingFormValues = { ...hydrateOnboardingForm(fresh), idType: current.idType };
  const kept = new Set<keyof OnboardingFormValues>();
  for (const key of Object.keys(current) as (keyof OnboardingFormValues)[]) {
    if (JSON.stringify(current[key]) !== JSON.stringify(opened[key])) {
      (next as Record<keyof OnboardingFormValues, unknown>)[key] = current[key];
      kept.add(key);
    }
  }
  // A field kept with typed text stays open, so the text is shown and saved.
  if (kept.has("slug")) next.slugTouched = true;
  if (kept.has("phone")) next.editPhone = true;
  if (kept.has("tin")) next.editTin = true;
  if (kept.has("destination") || kept.has("accountHolderName") || kept.has("payoutMethod")) next.editPayout = true;
  return next;
}
