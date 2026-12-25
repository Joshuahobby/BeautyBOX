import { describe, expect, it } from "vitest";
import {
  EMAIL_TEMPLATES,
  renderEmail,
} from "@/modules/notifications/email-templates";

const base = {
  recipientName: "Aline",
  reference: "BB-TEST-0001",
  amount: "RWF 12,500",
  link: "https://shop.example/order-access#token=abc",
  supportPhone: "+250 788 641 811",
  supportEmail: "care@beautyboxmarket.com",
  supportHours: "24 hours a day, 7 days a week",
};

describe("order e-mail wording (DR-059)", () => {
  it("has a message for every notification event", () => {
    expect(Object.keys(EMAIL_TEMPLATES).sort()).toEqual(
      [
        "ACCESS_LINK",
        "DELIVERY_PROBLEM",
        "ORDER_CONFIRMED",
        "ORDER_DISPATCHED",
        "ORDER_ON_HOLD",
        "REFUND_CONFIRMED",
        "RETURN_APPROVED",
        "RETURN_CLOSED",
        "RETURN_DECLINED",
        "RETURN_REQUESTED",
      ].sort(),
    );
  });

  it("carries the private link, support contact and PIN warning", () => {
    const m = renderEmail("ORDER_CONFIRMED", base)!;
    expect(m.subject).toContain("BB-TEST-0001");
    expect(m.text).toContain(base.link);
    expect(m.text).toContain("+250 788 641 811");
    expect(m.text).toContain("never asks for your mobile-money PIN");
    expect(m.html).toContain(`href="${base.link}"`);
  });

  it("refuses to render a link message without a link, and leaves links out of others", () => {
    expect(renderEmail("ORDER_CONFIRMED", { ...base, link: null })).toBeNull();
    const refund = renderEmail("REFUND_CONFIRMED", { ...base, link: null })!;
    expect(refund.text).not.toContain("order-access");
    expect(renderEmail("NOT_AN_EVENT", base)).toBeNull();
  });

  it("escapes customer-entered text in the HTML version", () => {
    const m = renderEmail("ORDER_CONFIRMED", {
      ...base,
      recipientName: '<img src=x onerror="alert(1)">',
    })!;
    expect(m.html).not.toContain("<img");
    expect(m.html).toContain("&lt;img");
  });

  it("reads as a plain receipt: order lines and total, a text link, no button or coloured card (DR-061)", () => {
    const m = renderEmail("ORDER_CONFIRMED", {
      ...base,
      lines: [{ title: "Makeup Sponge Pair", quantity: 1, total: "RWF 4,000" }],
      products: "RWF 4,000",
      delivery: "RWF 2,900",
      amount: "RWF 6,900",
    })!;
    expect(m.subject).toBe("Your BeautyBOX order BB-TEST-0001 is confirmed");
    expect(m.text).toContain("1 x Makeup Sponge Pair: RWF 4,000");
    expect(m.text).toContain("Total paid: RWF 6,900");
    expect(m.html).toContain("1 x Makeup Sponge Pair: RWF 4,000");
    expect(m.html).not.toMatch(/background|border-radius|<img|<table/i);
    // Other messages carry no order summary.
    const dispatched = renderEmail("ORDER_DISPATCHED", base)!;
    expect(dispatched.text).not.toContain("Total paid");
  });

  it("omits the help block when no contact is configured", () => {
    const m = renderEmail("ORDER_ON_HOLD", {
      ...base,
      supportPhone: null,
      supportEmail: null,
    })!;
    expect(m.text).not.toContain("Need help?");
  });

  it("states the link's validity once, with the forwarding warning (OD-005, DR-085)", () => {
    const m = renderEmail("ORDER_CONFIRMED", base)!;
    expect(m.text.match(/for 7 days/g)).toHaveLength(1);
    expect(m.text).not.toContain("After you open it");
    expect(m.text).toContain("Please do not forward it: anyone with the link can see your order.");
    expect(m.text).not.toContain("didn't request");
    expect(m.html).not.toContain("After you open it");
  });

  it("asks only a new-link recipient whether they requested it, naming a contact that exists", () => {
    const withPhone = renderEmail("ACCESS_LINK", base)!;
    expect(withPhone.text).toContain(`Didn't request this? Phone: ${base.supportPhone}.`);
    expect(withPhone.html).toContain("Didn&#39;t request this?");

    const emailOnly = renderEmail("ACCESS_LINK", { ...base, supportPhone: null })!;
    expect(emailOnly.text).toContain(`Didn't request this? E-mail: ${base.supportEmail}.`);

    const noContact = renderEmail("ACCESS_LINK", { ...base, supportPhone: null, supportEmail: null })!;
    expect(noContact.text).toContain("Didn't request this? Contact BeautyBOX support.");
    expect(noContact.text).not.toContain("details below");
    expect(noContact.text).not.toContain("Need help?");
  });

  it("tells the shopper about each step of a return request, with a link where there is something to read (DR-203)", () => {
    const received = renderEmail("RETURN_REQUESTED", { ...base, link: null })!;
    expect(received.text).toContain("We have received your return request for order BB-TEST-0001.");
    expect(received.text).not.toContain("order-access");
    for (const event of ["RETURN_APPROVED", "RETURN_DECLINED", "RETURN_CLOSED"]) {
      expect(renderEmail(event, { ...base, link: null })).toBeNull();
      expect(renderEmail(event, base)!.text).toContain(base.link);
    }
    expect(renderEmail("RETURN_APPROVED", base)!.text).toContain("then confirm your refund");
    expect(renderEmail("RETURN_DECLINED", base)!.text).toContain("Open your order to read why.");
    // Its items were approved and then not accepted, or never came: it is not said that we refused it.
    expect(renderEmail("RETURN_CLOSED", base)!.text).toContain("We have closed your return request for order BB-TEST-0001. Open your order to read why.");
  });

  it.each(["ORDER_ON_HOLD", "DELIVERY_PROBLEM"])("%s points to the details below only when they are shown", (event) => {
    const withContact = renderEmail(event, { ...base, link: null })!;
    expect(withContact.text).toContain("Please contact us using the details below.");
    expect(withContact.text).toContain("Need help?");

    const emailOnly = renderEmail(event, { ...base, link: null, supportPhone: null })!;
    expect(emailOnly.text).toContain("Please contact us using the details below.");

    const noContact = renderEmail(event, { ...base, link: null, supportPhone: null, supportEmail: null })!;
    expect(noContact.text).toContain("Please contact BeautyBOX support.");
    expect(noContact.text).not.toContain("details below");
    expect(noContact.text).not.toContain("Need help?");
  });
});
