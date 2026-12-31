import fs from "node:fs";
import path from "node:path";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import contract from "../../docs/api/API-Contract-v1.2.openapi.json";
import { SELLER_AGREEMENT } from "@/content/seller-agreement";
import { CLOSED_BY_SHOP_REASON, needsBeautyboxAgreement } from "@/modules/vendors/close-shop";
import { staffVendorNewShopConsentInput } from "@/server/http/staff-schemas";

// DR-224: who may apply for a new shop after a shop is closed. The Seller Agreement says it in 11.3 (the owner closed
// the shop) and 11.4 (BeautyBOX closed it); these tests keep the product, the contract and the document copy to those words.

const read = (file: string) => fs.readFileSync(path.resolve(process.cwd(), file), "utf8");
const paragraph = (number: string) => SELLER_AGREEMENT.sections.flatMap((section) => section.paragraphs).find((text) => text.startsWith(`${number} `))!;

describe("applying again after a shop is closed, as the Seller Agreement says it", () => {
  it("11.3: the owner who closed the shop applies from the closed shop's page, once it is settled", () => {
    const text = paragraph("11.3");
    expect(text).toContain("Closing is final: a closed shop is not opened again.");
    expect(text).toContain("you can apply for a new shop with the same account, from your closed shop's page; section 11.4 says when you need our agreement first.");
    expect(text).toContain("while we are taking applications, once nothing is owed either way, no order is left to finish, no return is still possible or open, and no payout is on its way");
    expect(text).toContain("It is a new application, and we review it like any other.");
    expect(text).toContain("Your statements stay available to read, also after you apply again");
    // "Contact us" was the whole answer before the product offered the application.
    expect(text).not.toContain("contact us");
  });

  it("11.4: the owner of a shop BeautyBOX closed, or closed under BeautyBOX's notice, applies only after BeautyBOX has agreed", () => {
    expect(paragraph("11.4")).toContain("If we closed your shop, or you closed it yourself while that notice was in force, you can apply for a new shop only after we have agreed to it: contact us.");
  });

  it("the document copy of the agreement has the same two sections", () => {
    const copy = read("docs/legal/SELLER-AGREEMENT-2026-12-v1.md").split(/\r?\n/);
    expect(copy).toContain(paragraph("11.3"));
    expect(copy).toContain(paragraph("11.4"));
  });

  it("the seller is told the same thing in the product, with the section and what to do", () => {
    const source = read("src/modules/vendors/new-shop.ts");
    expect(source).toContain('"BeautyBOX closed this shop."');
    expect(source).toContain('"BeautyBOX had given notice that it would close this shop when you closed it."');
    expect(source).toContain("You can apply for a new shop only after BeautyBOX has agreed to it (Seller Agreement, section 11.4). Contact BeautyBOX support.");
  });

  it("who needs the agreement: every closed shop but one its owner closed with no notice in force", () => {
    // The owner's own closing is known by these words, which are stored on the shop. Rewording them would turn every
    // shop an owner closed before into one that needs the agreement.
    expect(CLOSED_BY_SHOP_REASON).toBe("Closed by the shop");
    const shop = (status: string, pauseReason: string | null, notice = false) =>
      needsBeautyboxAgreement({ status, pauseReason, closeNoticeGivenAt: notice ? new Date("2026-12-01T08:00:00Z") : null });
    expect(shop("CLOSED", CLOSED_BY_SHOP_REASON)).toBe(false);
    // BeautyBOX closed it, however the reason was written, also when none was.
    expect(shop("CLOSED", "Closed by BeautyBOX (Fraud): a reason")).toBe(true);
    expect(shop("CLOSED", "closed by the shop")).toBe(true);
    expect(shop("CLOSED", "")).toBe(true);
    expect(shop("CLOSED", null)).toBe(true);
    // The owner closed it while BeautyBOX's notice was in force.
    expect(shop("CLOSED", CLOSED_BY_SHOP_REASON, true)).toBe(true);
    // A shop that is not closed has nothing to apply from.
    for (const status of ["APPROVED", "SUSPENDED", "DRAFT", "PENDING_APPROVAL"]) expect(shop(status, null, true), status).toBe(false);
  });

  it("the two e-mails say what happened and nothing of the reason staff wrote", () => {
    const templates = read("src/modules/vendors/notifications.ts").split("\n");
    const allowed = templates.find((line) => line.includes("VENDOR_NEW_SHOP_ALLOWED:"))!;
    const withdrawn = templates.find((line) => line.includes("VENDOR_NEW_SHOP_CONSENT_WITHDRAWN:"))!;
    expect(allowed).toContain("BeautyBOX has agreed that you can apply for a new shop.");
    expect(allowed).toContain("BeautyBOX reviews it like any other");
    // Agreeing is not yet "you can apply": the closed shop may still have something to settle.
    expect(allowed).toContain("or lists what has to be settled first");
    expect(allowed).not.toContain('["You can apply for a new shop"');
    expect(withdrawn).toContain("BeautyBOX has taken back its agreement that you can apply for a new shop.");
    for (const line of [allowed, withdrawn]) expect(line).not.toMatch(/because|reason/i);
  });
});

describe("the contract for BeautyBOX's agreement (CC-68)", () => {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  const body = ajv.compile({ $ref: "#/components/schemas/StaffVendorNewShopConsentInput", components: contract.components });
  const paths = contract.paths as Record<string, { post?: { operationId: string; "x-required-roles"?: string[] } }>;
  const schemas = contract.components.schemas as unknown as Record<string, { required?: string[]; properties: Record<string, { enum?: string[] }> }>;

  it("is for an administrator only", () => {
    const operation = paths["/staff/vendors/{sellerId}/new-shop-consent"]?.post;
    expect(operation?.operationId).toBe("setStaffVendorNewShopConsent");
    expect(operation?.["x-required-roles"]).toEqual(["ADMIN"]);
  });

  it("takes the same request body as the server", () => {
    const base = { expectedVersion: 4, reason: "Reason." };
    for (const action of ["ALLOW", "WITHDRAW"]) {
      expect(body({ ...base, action }), action).toBe(true);
      expect(staffVendorNewShopConsentInput.safeParse({ ...base, action }).success, action).toBe(true);
    }
    for (const bad of [{ ...base, action: "APPROVE" }, { ...base, action: "ALLOW", confirm: "YES" }, { expectedVersion: 4, action: "ALLOW" }, { ...base, expectedVersion: 0, action: "ALLOW" }]) {
      expect(body(bad), JSON.stringify(bad)).toBe(false);
      expect(staffVendorNewShopConsentInput.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("names the agreement on the staff shop page, and lists the missing agreement first among what stands in the way", () => {
    expect(schemas.StaffVendorDetail!.required).toContain("newShopConsent");
    const codes = schemas.VendorNewShopBlocker!.properties.code!.enum!;
    expect(codes[0]).toBe("NEEDS_BEAUTYBOX_AGREEMENT");
    // The same codes as the server's type, in the order it lists them.
    const declared = /export type NewShopBlockerCode =([^;]+);/.exec(read("src/modules/vendors/new-shop.ts"))![1]!;
    expect([...declared.matchAll(/"([A-Z_]+)"/g)].map((match) => match[1])).toEqual(codes);
  });
});
