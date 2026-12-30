import { describe, expect, it } from "vitest";
import { draftKey, restoreDraft, serializeDraft, SELLER_DRAFT_MAX_AGE_MS, type SellerDraft } from "@/lib/seller-draft";
import { customForm } from "@/lib/weekly-hours";

const draft: SellerDraft = {
  shopName: "Glow by Amina",
  bio: "Skin care",
  neighborhood: "Kimironko",
  entityType: "INDIVIDUAL",
  label: "My shop",
  hoursChoice: "CUSTOM",
  customHours: customForm(null),
  payoutMethod: "AIRTEL_RWA",
};
const NOW = 1_800_000_000_000;

describe("the copy of the application kept on the seller's own device", () => {
  it("gives back what was typed, for the same seller and the same saved version", () => {
    const raw = serializeDraft(draft, 3, NOW);
    const legacy = JSON.stringify({ version: 3, savedAt: NOW, values: { ...draft, slug: "old-link", slugTouched: true } });
    expect(restoreDraft(legacy, 3, NOW + 1000)).toEqual(draft);
    expect(restoreDraft(raw, 3, NOW + 1000)).toEqual(draft);
    expect(draftKey("abc")).toBe("beautybox:sell-draft:abc");
  });

  it("never stores a phone number, TIN, payout number, name, address, pin or agreement tick", () => {
    // Everything the wizard holds is offered; only the listed fields are written.
    const everything = {
      ...draft,
      phone: "0788123456", tin: "123456789", destination: "0788999888", accountHolderName: "Amina Uwase",
      kycHolderName: "Amina Uwase", addressText: "KG 7 Ave 12", lat: "-1.9441", lng: "30.0619", agreed: true,
    };
    const raw = serializeDraft(everything, 3, NOW);
    for (const secret of ["0788123456", "123456789", "0788999888", "Amina Uwase", "KG 7 Ave", "-1.9441", "30.0619", "agreed"]) {
      expect(raw).not.toContain(secret);
    }
    expect(Object.keys(JSON.parse(raw).values).sort()).toEqual(Object.keys(draft).sort());
  });

  it("is ignored when the saved application moved on, when it is old, and when it is not readable", () => {
    const raw = serializeDraft(draft, 3, NOW);
    expect(restoreDraft(raw, 4, NOW)).toBeNull();
    expect(restoreDraft(raw, 3, NOW + SELLER_DRAFT_MAX_AGE_MS + 1)).toBeNull();
    for (const bad of [null, "", "{", "null", "[]", JSON.stringify({ version: 3, savedAt: NOW, values: { shopName: 5 } })]) {
      expect(restoreDraft(bad, 3, NOW)).toBeNull();
    }
  });
});
