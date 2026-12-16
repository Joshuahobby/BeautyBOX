import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SellerAgreementPanel } from "@/components/vendor/SellerAgreementPanel";
import { AGREEMENT_NOT_PUBLISHED, AGREEMENT_SUMMARY } from "@/lib/seller-agreement";

const render = (agreement: Parameters<typeof SellerAgreementPanel>[0]["agreement"]) =>
  renderToStaticMarkup(createElement(SellerAgreementPanel, { agreement, agreed: true, onAgreedChange: () => undefined }));

describe("the Seller Agreement on the last step", () => {
  it("never asks a seller to say they read a text that is not published", () => {
    const html = render(null);
    expect(html).toContain(AGREEMENT_NOT_PUBLISHED);
    expect(html).not.toMatch(/I have read/);
    // Nothing can be ticked, whatever the form held before.
    expect(html).toMatch(/<input type="checkbox"[^>]*disabled=""/);
    expect(html).not.toMatch(/<input type="checkbox"[^>]*checked=""/);
    for (const point of AGREEMENT_SUMMARY) expect(html).toContain(point.replace(/&/g, "&amp;"));
  });

  it("asks for the tick, naming the version, once the text is published", () => {
    const html = render({ version: "2026-12-v1", title: "Synthetic agreement", sections: [] });
    expect(html).toContain("I have read and I accept the BeautyBOX Seller Agreement (version 2026-12-v1).");
    expect(html).not.toContain(AGREEMENT_NOT_PUBLISHED);
    expect(html).toContain("Read full Seller Agreement");
  });
});
