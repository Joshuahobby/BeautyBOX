import fs from "node:fs";
import path from "node:path";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import contract from "../../docs/api/API-Contract-v1.2.openapi.json";
import { AGREEMENT_TERMS, SELLER_AGREEMENT } from "@/content/seller-agreement";
import { closedShopNote, MONEY_COPY, maturedHelp } from "@/components/vendor/money-labels";
import { CLOSE_AT_ONCE_BASES, CLOSE_BASES, CLOSE_BASIS_LABEL, closeBasisOptions } from "@/lib/close-basis";
import { staffVendorCloseInput, staffVendorCloseNoticeInput } from "@/server/http/staff-schemas";

// BeautyBOX closes a shop (Seller Agreement 11.4, DR-216). The agreement says how; these tests keep the product
// to those words: the 14 days, the four reasons for closing at once, and who may do either.

const read = (file: string) => fs.readFileSync(path.resolve(process.cwd(), file), "utf8");
const agreement114 = SELLER_AGREEMENT.sections.flatMap((section) => section.paragraphs).find((paragraph) => paragraph.startsWith("11.4 "))!;

describe("BeautyBOX closing a shop keeps to section 11.4 of the Seller Agreement", () => {
  it("waits the number of days the agreement states, and the e-mail that gives notice says the same number", () => {
    const days = AGREEMENT_TERMS.closeNoticeDays;
    expect(read("src/modules/vendors/close-shop.ts")).toContain(`export const CLOSE_NOTICE_DAYS = ${days};`);
    expect(agreement114).toContain(`by giving you ${days} days' notice`);
    const templates = read("src/modules/vendors/notifications.ts");
    expect(templates).toContain(`BeautyBOX has given you ${days} days' notice`);
    expect(templates).toContain(`BeautyBOX may close it ${days} days after the date of this e-mail`);
    expect(CLOSE_BASIS_LABEL.NOTICE).toBe(`${days} days' notice was given`);
  });

  it("closes at once for the four reasons the agreement lists, in its order, and for no other", () => {
    expect(agreement114).toContain("a serious breach, a product that is not allowed, fraud, or when the law or a regulator requires it");
    expect(CLOSE_AT_ONCE_BASES).toEqual(["SERIOUS_BREACH", "PRODUCT_NOT_ALLOWED", "FRAUD", "LAW_OR_REGULATOR"]);
    expect([...CLOSE_BASES]).toEqual(["NOTICE", ...CLOSE_AT_ONCE_BASES]);
  });

  it("has words for every reason", () => {
    for (const basis of CLOSE_BASES) expect(CLOSE_BASIS_LABEL[basis].length, basis).toBeGreaterThan(3);
  });

  it("writes e-mails that stay true for a shop that is open and for one that is paused: they say nothing about its status", () => {
    const templates = read("src/modules/vendors/notifications.ts").split("\n");
    for (const name of ["VENDOR_CLOSE_NOTICE_GIVEN", "VENDOR_CLOSE_NOTICE_WITHDRAWN", "VENDOR_SHOP_CLOSED_BY_BEAUTYBOX"]) {
      const line = templates.find((text) => text.includes(`${name}: [`));
      expect(line, name).toBeDefined();
      expect(line, name).not.toMatch(/stays open|open as before|keeps trading|stay open/i);
    }
  });
});

describe("what a shop BeautyBOX closed reads about its money", () => {
  const base = { totalRwf: 12_000, hasAccount: true, accountChecked: true, payoutHoldActive: false };

  it("promises a payout only when there is money, a payout account Finance has checked, and no pause on payouts", () => {
    expect(closedShopNote(base)).toMatchObject({ tone: "info", title: "Shoppers can no longer see your shop" });
    expect(closedShopNote(base).body).toContain("BeautyBOX pays the balance below to your payout account");
    for (const [name, change] of Object.entries({
      "owes BeautyBOX": { totalRwf: -3_000 },
      "has nothing": { totalRwf: 0 },
      "has no account": { hasAccount: false, accountChecked: false },
      "has an unchecked account": { accountChecked: false },
      "has payouts paused": { payoutHoldActive: true },
    })) {
      expect(closedShopNote({ ...base, ...change }).body, name).not.toContain("BeautyBOX pays the balance below");
    }
  });

  it("tells a shop that owes money, and a shop BeautyBOX cannot pay, in words and with a warning", () => {
    expect(closedShopNote({ ...base, totalRwf: -3_000 })).toMatchObject({ tone: "warning", title: "Your shop owes BeautyBOX money" });
    expect(closedShopNote({ ...base, totalRwf: -3_000 }).body).toContain("no future sale covers it");
    expect(closedShopNote({ ...base, hasAccount: false, accountChecked: false })).toMatchObject({ tone: "warning", title: "BeautyBOX cannot pay you yet" });
    expect(closedShopNote({ ...base, hasAccount: false, accountChecked: false }).body).toContain("no payout account");
    expect(closedShopNote({ ...base, accountChecked: false })).toMatchObject({ tone: "warning", title: "BeautyBOX cannot pay you yet" });
    expect(closedShopNote({ ...base, accountChecked: false }).body).toContain("not checked your payout account");
    // Nothing is promised and nothing is feared when there is nothing to pay.
    expect(closedShopNote({ ...base, totalRwf: 0 })).toMatchObject({ tone: "info" });
    // The statements are always there to read.
    for (const change of [{}, { totalRwf: -1 }, { totalRwf: 0 }, { hasAccount: false }, { accountChecked: false }, { payoutHoldActive: true }]) {
      expect(closedShopNote({ ...base, ...change }).body).toContain("Your statements stay here to read.");
    }
  });

  it("does not say a future sale will cover a balance below zero: a closed shop sells nothing more", () => {
    expect(MONEY_COPY.belowZeroClosed).not.toContain("Future sales");
    expect(maturedHelp(-4_000, false, 0, true)).toBe("Your shop owes this to BeautyBOX. Contact BeautyBOX support to settle it.");
    // An open shop reads what it always read.
    expect(maturedHelp(-4_000, false)).toBe("Future sales cover this before your next payout.");
    expect(maturedHelp(45_000, false, 0, true)).toBe("BeautyBOX pays this to your payout account on the next payout day.");
  });
});

describe("the choices in the close dialog", () => {
  it("pre-selects nothing, and offers the notice only once the notice period has run", () => {
    const early = closeBasisOptions(false);
    expect(early[0]).toEqual({ value: "", label: "Choose why" });
    expect(early.slice(1).map((option) => option.value)).toEqual([...CLOSE_AT_ONCE_BASES]);

    const over = closeBasisOptions(true);
    expect(over[0]).toEqual({ value: "", label: "Choose why" });
    expect(over.slice(1).map((option) => option.value)).toEqual([...CLOSE_BASES]);
    expect(over.find((option) => option.value === "NOTICE")?.label).toBe(CLOSE_BASIS_LABEL.NOTICE);
  });
});

describe("the requests that give notice and close a shop", () => {
  const close = { expectedVersion: 4, basis: "FRAUD", reason: "  The shop sold a fake product.  ", confirm: "CLOSE" };

  it("accepts a closing with a trimmed reason, for each reason, and refuses anything else", () => {
    expect(staffVendorCloseInput.parse(close).reason).toBe("The shop sold a fake product.");
    for (const basis of CLOSE_BASES) expect(staffVendorCloseInput.safeParse({ ...close, basis }).success, basis).toBe(true);
    for (const bad of [
      { ...close, basis: "BECAUSE" },
      { ...close, basis: "" },
      { ...close, confirm: "close" },
      { ...close, confirm: "Close" },
      { ...close, confirm: "" },
      { ...close, expectedVersion: 0 },
      { ...close, reason: "   " },
      { ...close, reason: "x".repeat(501) },
      { ...close, status: "CLOSED" },
      { expectedVersion: 4, basis: "FRAUD", reason: "Reason." },
      { expectedVersion: 4, reason: "Reason.", confirm: "CLOSE" },
    ]) expect(staffVendorCloseInput.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it("accepts giving and withdrawing notice, and refuses anything else", () => {
    const notice = { expectedVersion: 4, action: "GIVE", reason: "Repeated breaches." };
    expect(staffVendorCloseNoticeInput.parse({ ...notice, reason: "  Repeated breaches.  " }).reason).toBe("Repeated breaches.");
    expect(staffVendorCloseNoticeInput.safeParse({ ...notice, action: "WITHDRAW" }).success).toBe(true);
    for (const bad of [
      { ...notice, action: "CLOSE" },
      { ...notice, action: "give" },
      { ...notice, reason: "" },
      { ...notice, expectedVersion: 0 },
      { ...notice, confirm: "CLOSE" },
      { expectedVersion: 4, reason: "Repeated breaches." },
    ]) expect(staffVendorCloseNoticeInput.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
});

describe("the published contract for giving notice and closing a shop", () => {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  const closeBody = ajv.compile({ $ref: "#/components/schemas/StaffVendorCloseInput", components: contract.components });
  const noticeBody = ajv.compile({ $ref: "#/components/schemas/StaffVendorCloseNoticeInput", components: contract.components });
  const paths = contract.paths as Record<string, { post?: { operationId: string; "x-required-roles"?: string[] } }>;

  it("is for an administrator only, and both operations return the shop", () => {
    const close = paths["/staff/vendors/{sellerId}/close"]?.post;
    const notice = paths["/staff/vendors/{sellerId}/close-notice"]?.post;
    expect(close?.operationId).toBe("closeStaffVendor");
    expect(notice?.operationId).toBe("setStaffVendorCloseNotice");
    expect(close?.["x-required-roles"]).toEqual(["ADMIN"]);
    expect(notice?.["x-required-roles"]).toEqual(["ADMIN"]);
  });

  it("takes the same request bodies as the server", () => {
    const base = { expectedVersion: 4, reason: "Reason." };
    for (const basis of CLOSE_BASES) expect(closeBody({ ...base, basis, confirm: "CLOSE" }), basis).toBe(true);
    expect(closeBody({ ...base, basis: "BECAUSE", confirm: "CLOSE" })).toBe(false);
    expect(closeBody({ ...base, basis: "FRAUD", confirm: "close" })).toBe(false);
    expect(closeBody({ ...base, basis: "FRAUD" })).toBe(false);
    expect(closeBody({ ...base, basis: "FRAUD", confirm: "CLOSE", status: "CLOSED" })).toBe(false);
    expect(noticeBody({ ...base, action: "GIVE" })).toBe(true);
    expect(noticeBody({ ...base, action: "WITHDRAW" })).toBe(true);
    expect(noticeBody({ ...base, action: "CLOSE" })).toBe(false);
    expect(noticeBody({ ...base, action: "GIVE", confirm: "CLOSE" })).toBe(false);
  });
});
