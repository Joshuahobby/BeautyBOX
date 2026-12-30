import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { businessContact } from "@/content/beautybox";
import { AGREEMENT_TERMS, SELLER_AGREEMENT } from "@/content/seller-agreement";
import { AGREEMENT_SUMMARY, AGREEMENT_SUMMARY_VERSION, agreementToMarkdown } from "@/lib/seller-agreement";
import { RETURN_WINDOW_HOURS } from "@/modules/returns/policy";
import { commissionFor } from "@/modules/shared/money-split";
import { AGREEMENT_VERSION } from "@/server/http/vendor-schemas";

// The Seller Agreement states figures that the product enforces. A change to a figure is a change of terms
// (DR-175): it needs a new agreement version, and these tests fail until the text and the product agree.

const schema = fs.readFileSync(path.resolve(process.cwd(), "prisma/schema.prisma"), "utf8");
const schemaDefault = (column: string): number => {
  const match = new RegExp(`^\\s*${column}\\s+Int\\s+@default\\((\\d+)\\)`, "m").exec(schema);
  if (!match) throw new Error(`No default found for ${column}`);
  return Number(match[1]);
};

const paragraphs = SELLER_AGREEMENT.sections.flatMap((section) => section.paragraphs);
const fullText = [SELLER_AGREEMENT.title, ...SELLER_AGREEMENT.sections.flatMap((s) => [s.heading, ...s.paragraphs])].join("\n");

describe("the Seller Agreement text", () => {
  it("is the version that applications are accepted against, with a summary written for it", () => {
    expect(SELLER_AGREEMENT.version).toBe(AGREEMENT_VERSION);
    expect(AGREEMENT_TERMS.version).toBe(AGREEMENT_VERSION);
    expect(AGREEMENT_SUMMARY_VERSION).toBe(AGREEMENT_VERSION);
  });

  it("states the figures the product enforces", () => {
    expect(AGREEMENT_TERMS.commissionPercent * 100).toBe(schemaDefault("defaultCommissionBps"));
    expect(AGREEMENT_TERMS.holdHours).toBe(schemaDefault("newVendorPayoutHoldHours"));
    expect(AGREEMENT_TERMS.fasterHoldHours).toBe(schemaDefault("trustedPayoutHoldHours"));
    expect(AGREEMENT_TERMS.minPayoutRwf).toBe(schemaDefault("minPayoutRwf"));
    expect(AGREEMENT_TERMS.acceptMinutes).toBe(schemaDefault("vendorAcceptSlaMinutes"));
    expect(AGREEMENT_TERMS.returnWindowHours).toBe(RETURN_WINDOW_HOURS);
  });

  it("keeps the document deletion periods the purge job uses", () => {
    const purge = fs.readFileSync(path.resolve(process.cwd(), "src/modules/vendors/kyc-purge.ts"), "utf8");
    expect(purge).toContain(`SUPERSEDED: ${AGREEMENT_TERMS.replacedDocumentDays} * 86_400`);
    expect(purge).toContain(`REJECTED: ${AGREEMENT_TERMS.replacedDocumentDays} * 86_400`);
    expect(purge).toContain(`CLOSED: ${AGREEMENT_TERMS.closedDocumentDays} * 86_400`);
    expect(fullText).toContain("deleted 30 days later");
    expect(fullText).toContain("delete your identity documents 90 days later");
  });

  it("puts every one of those figures in the words a seller reads", () => {
    expect(fullText).toContain("10% of the price the shopper pays");
    expect(fullText).toContain("7 days (168 hours)");
    expect(fullText).toContain("hold is 48 hours");
    expect(fullText).toContain("RWF 5,000");
    expect(fullText).toContain("within 30 minutes");
    expect(fullText).toContain("at 15 minutes");
    expect(fullText).toContain("At 60 minutes");
    expect(fullText).toContain("Tuesdays and Fridays");
    expect(fullText).toContain("more than 14 days");
  });

  it("works the fee example out the way the ledger does", () => {
    // The ledger's own rule (DR-176): whole francs, a half rounded up.
    const fee = commissionFor(15_000n, AGREEMENT_TERMS.commissionPercent * 100);
    expect(fee).toBe(1500n);
    expect(commissionFor(5n, 1000)).toBe(1n);
    expect(fullText).toContain("the fee is RWF 1,500 and you keep RWF 13,500");
  });

  it("agrees with the four main points shown on the last step of the application", () => {
    expect(AGREEMENT_SUMMARY).toHaveLength(4);
    const [fee, money, rules, powers] = AGREEMENT_SUMMARY;
    expect(fee).toContain("10% of each sale");
    expect(money).toContain("held for 7 days after delivery (48 hours for shops with faster payout)");
    expect(money).toContain("Tuesdays and Fridays once it reaches RWF 5,000");
    for (const banned of ["Hydroquinone", "mercury", "unregistered steroids", "medical claims"]) expect(rules).toContain(banned);
    expect(powers).toContain("takes refunds for returned items out of your payouts");
    // The same four points, in the agreement itself.
    expect(fullText).toMatch(/hydroquinone or mercury, steroids that are not registered/);
    expect(fullText).toMatch(/medical claims/);
    expect(fullText).toMatch(/pause or suspend your shop/);
    expect(fullText).toMatch(/we take back from your balance what you earned on it/);
  });

  it("is built to the shape the server and the screen read", () => {
    expect(SELLER_AGREEMENT.title.length).toBeGreaterThan(0);
    expect(SELLER_AGREEMENT.sections.length).toBeGreaterThan(0);
    for (const section of SELLER_AGREEMENT.sections) {
      expect(section.heading.length).toBeGreaterThan(0);
      expect(section.paragraphs.length).toBeGreaterThan(0);
      for (const text of section.paragraphs) expect(text.trim()).toBe(text);
      // Each paragraph is a React key on the screen.
      expect(new Set(section.paragraphs).size).toBe(section.paragraphs.length);
    }
  });

  it("numbers its sections and paragraphs in order, with no gaps", () => {
    SELLER_AGREEMENT.sections.forEach((section, index) => {
      const number = index + 1;
      expect(section.heading.startsWith(`${number}. `)).toBe(true);
      section.paragraphs.forEach((text, line) => expect(text.startsWith(`${number}.${line + 1} `)).toBe(true));
    });
  });

  it("only refers to sections and paragraphs that exist", () => {
    const sectionNumbers = new Set(SELLER_AGREEMENT.sections.map((_, index) => String(index + 1)));
    const paragraphNumbers = new Set(paragraphs.map((text) => /^(\d+\.\d+) /.exec(text)![1]));
    for (const text of paragraphs) {
      for (const match of text.matchAll(/\bsections? ((?:\d+(?:\.\d+)?(?:, | and )?)+)/g)) {
        for (const reference of match[1]!.split(/, | and /).filter(Boolean)) {
          const exists = reference.includes(".") ? paragraphNumbers.has(reference) : sectionNumbers.has(reference);
          expect(exists, `"${reference}" in: ${text.slice(0, 60)}`).toBe(true);
        }
      }
    }
  });

  it("uses the contact details of the public pages, and no placeholder text", () => {
    expect(fullText).toContain(businessContact.phone);
    expect(fullText).toContain(businessContact.email);
    expect(fullText).not.toMatch(/TODO|TBD|XXX|lorem|\[[A-Z ]{3,}\]|\{\{/i);
  });

  it("writes every amount of money as RWF with a space, as the founder approved", () => {
    expect(fullText).not.toMatch(/\bRwf\b|\bFRW\b|RWF\d/);
    expect(fullText).not.toMatch(/RWF 5000\b|RWF 15000\b/);
  });

  it("has a readable copy in docs/legal that matches it word for word", () => {
    const file = path.resolve(process.cwd(), "docs/legal", `SELLER-AGREEMENT-${SELLER_AGREEMENT.version}.md`);
    // Out of date? Run: npm run agreement:export
    expect(fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n")).toBe(agreementToMarkdown(SELLER_AGREEMENT));
  });

  it("says who decides lost or damaged goods, with no automatic split", () => {
    expect(fullText).toContain("BeautyBOX Operations decides each case. There is no automatic split.");
  });
});
