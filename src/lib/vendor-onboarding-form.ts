// The rules behind the seller application's forms: what is checked before anything is sent, what is
// sent, and how the server's answers are matched back to fields. Kept apart from the screen so the
// cases that went wrong (a TIN that could not be saved, server messages that never reached their
// field) are covered by tests.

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
  if (input.slug.length < 3 || input.slug.length > SLUG_MAX || !SLUG.test(input.slug)) {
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

/** The description the server stores with the logo: never longer than it accepts. */
export function logoAlt(shopName: string): string {
  const name = shopName.trim() || "Shop";
  return `${name.slice(0, ALT_MAX - " logo".length)} logo`;
}

// ---- Step 3 -----------------------------------------------------------------------------------

export type DispatchStepInput = {
  label: string;
  addressText: string;
  lat: string;
  lng: string;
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
  if (editingPayout) {
    if (!input.destination.trim()) found.destination = input.method === "BANK_TRANSFER" ? "Enter the bank account number." : "Enter the Mobile Money number.";
    if (input.holder.trim().length < 2) found.accountHolderName = "Enter the name on the account.";
  }
  return found;
}

export function dispatchStepBody(input: DispatchStepInput, editingPayout: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {
    onboardingStep: 4,
    dispatch: { label: input.label.trim(), addressText: input.addressText.trim(), lat: Number(input.lat), lng: Number(input.lng) },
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
  "label", "addressText", "lat", "lng", "destination", "accountHolderName",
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
