import { describe, expect, it } from "vitest";
import { buildCommercialBody, commercialIsStale, openCommercialForm } from "@/lib/vendor-commercial-dialog";

const at12v10 = { version: 10, commissionBpsOverride: 1200, trustedAutoPublish: false };
const at7v11 = { version: 11, commissionBpsOverride: 700, trustedAutoPublish: false };

describe("commercial settings dialog pins what it was opened on", () => {
  it("starts from the saved values and remembers the version they belong to", () => {
    expect(openCommercialForm(at12v10)).toEqual({ openedVersion: 10, custom: true, percent: "12", trusted: false });
    expect(openCommercialForm({ version: 3, commissionBpsOverride: null, trustedAutoPublish: true })).toEqual({
      openedVersion: 3,
      custom: false,
      percent: "",
      trusted: true,
    });
    expect(openCommercialForm({ version: 4, commissionBpsOverride: 1250, trustedAutoPublish: false }).percent).toBe("12.5");
  });

  it("sends the version the entries were opened on, never a newer one", () => {
    const opening = openCommercialForm(at12v10);
    const built = buildCommercialBody(opening, { custom: opening.custom, percent: opening.percent, trusted: true, reason: "Trusted since March" });
    expect(built).toEqual({
      ok: true,
      body: { expectedVersion: 10, reason: "Trusted since March", commissionBpsOverride: 1200, trustedAutoPublish: true },
    });
  });

  it("delayed refresh: opened at 12 percent on version 10, props now say 7 percent on version 11", () => {
    const opening = openCommercialForm(at12v10);
    // The refreshed page arrives while the dialog is open and clean: saving is blocked.
    expect(commercialIsStale(opening.openedVersion, at7v11.version, false)).toBe(true);
    // The admin reloads on purpose and gets the newer pair together.
    const reloaded = openCommercialForm(at7v11);
    const built = buildCommercialBody(reloaded, { custom: reloaded.custom, percent: reloaded.percent, trusted: true, reason: "Trusted since March" });
    expect(built).toMatchObject({ ok: true, body: { expectedVersion: 11, commissionBpsOverride: 700 } });
    expect(commercialIsStale(reloaded.openedVersion, at7v11.version, false)).toBe(false);
    // The old rate is never sent together with the newer version.
    expect(JSON.stringify(built)).not.toContain("1200");
  });

  it("is not stale while the version is the one the dialog was opened on", () => {
    expect(commercialIsStale(10, 10, false)).toBe(false);
  });

  it("keeps an unconfirmed request exactly as it was, whatever the page says now", () => {
    expect(commercialIsStale(10, 11, true)).toBe(false);
  });

  it("is never stale before it has been opened", () => {
    expect(commercialIsStale(null, 11, false)).toBe(false);
  });

  it("asks for a valid rate and a reason", () => {
    const opening = openCommercialForm(at12v10);
    expect(buildCommercialBody(opening, { custom: true, percent: "60", trusted: false, reason: "ok reason" })).toMatchObject({
      ok: false,
      errors: { commissionBpsOverride: expect.any(String) },
    });
    expect(buildCommercialBody(opening, { custom: true, percent: "10", trusted: false, reason: "x" })).toMatchObject({ ok: false, errors: { reason: expect.any(String) } });
    expect(buildCommercialBody(opening, { custom: false, percent: "", trusted: false, reason: "Back to standard" })).toMatchObject({
      ok: true,
      body: { commissionBpsOverride: null },
    });
  });
});
