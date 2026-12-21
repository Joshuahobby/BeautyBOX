// The rules behind the staff "Commercial settings" window. Kept apart from the screen so the case
// that went wrong (a page refresh that arrives while the window is open and pairs old entries with
// the newer version) is covered by tests.

export type CommercialDetail = {
  version: number;
  commissionBpsOverride: number | null;
  trustedAutoPublish: boolean;
  fastPayoutEnabled: boolean;
};

/** What the window was opened on: the entries and the version they belong to, kept together. */
export type CommercialOpening = {
  openedVersion: number;
  custom: boolean;
  percent: string;
  trusted: boolean;
  fastPayout: boolean;
};

export function openCommercialForm(detail: CommercialDetail): CommercialOpening {
  return {
    openedVersion: detail.version,
    custom: detail.commissionBpsOverride !== null,
    percent: detail.commissionBpsOverride === null ? "" : String(detail.commissionBpsOverride / 100),
    trusted: detail.trustedAutoPublish,
    fastPayout: detail.fastPayoutEnabled,
  };
}

/**
 * True when the shop was saved again after the window was opened, so the entries are out of date and
 * must not be sent. A request whose outcome is unknown is never judged here: it is repeated exactly
 * as it was first sent.
 */
export function commercialIsStale(openedVersion: number | null, liveVersion: number, uncertain: boolean): boolean {
  if (uncertain || openedVersion === null) return false;
  return liveVersion !== openedVersion;
}

export type CommercialEntries = { custom: boolean; percent: string; trusted: boolean; fastPayout: boolean; reason: string };

export type CommercialBody = {
  expectedVersion: number;
  reason: string;
  commissionBpsOverride: number | null;
  trustedAutoPublish: boolean;
  fastPayoutEnabled: boolean;
};

/** Checks the entries and builds the request. It carries the version the window was opened on. */
export function buildCommercialBody(
  opening: CommercialOpening,
  entries: CommercialEntries,
): { ok: true; body: CommercialBody } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  let commission: number | null = null;
  if (entries.custom) {
    const value = Number(entries.percent);
    if (!entries.percent.trim() || !Number.isFinite(value) || value < 0 || value > 50) errors.commissionBpsOverride = "Enter a rate from 0 to 50 percent.";
    else commission = Math.round(value * 100);
  }
  if (entries.reason.trim().length < 3) errors.reason = "Say why you are changing this.";
  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    body: {
      expectedVersion: opening.openedVersion,
      reason: entries.reason.trim(),
      commissionBpsOverride: commission,
      trustedAutoPublish: entries.trusted,
      fastPayoutEnabled: entries.fastPayout,
    },
  };
}
