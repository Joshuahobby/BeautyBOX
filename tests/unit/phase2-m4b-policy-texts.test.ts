import { describe, expect, it } from "vitest";
import { currentFaqs } from "@/content/help-faq";
import { FAQS } from "@/content/marketplace";
import { POLICIES, policyFor, type PolicyTopic } from "@/content/policies";
import { buildKnowledge, type KnowledgeFacts } from "@/modules/neza/knowledge";
import { RETURN_REASONS } from "@/app/(shop)/orders/[orderId]/return-copy";
import { RETURN_WINDOW_HOURS } from "@/modules/returns/policy";

// Phase 2 M4b (DR-203, DR-204, DR-206): the texts about return requests and reviews, approved on 25 December 2026.
// Until a switch is on, the policy of today stays as it is, word for word (shopper-account-privacy.test.ts holds
// its checksum). What we keep stays explained after a switch goes off again.

type On = NonNullable<Parameters<typeof policyFor>[1]>;
const TOPICS = Object.keys(POLICIES) as PolicyTopic[];
const NEW = ["Asking for a return on your order page", "If you ask for a return", "If you write or report a review"];
const headings = (topic: PolicyTopic, on: On = {}) => policyFor(topic, on)!.sections.map((s) => s.heading);
const words = (topic: PolicyTopic, on: On = {}) => policyFor(topic, on)!.sections.flatMap((s) => [s.heading, ...s.paragraphs]).join("\n");
const paragraphs = (topic: PolicyTopic, on: On = {}) => policyFor(topic, on)!.sections.flatMap((s) => s.paragraphs);

describe("the texts about returns and reviews", () => {
  it("change nothing while both switches are off or unknown", () => {
    for (const topic of TOPICS) {
      expect(policyFor(topic)).toBe(POLICIES[topic]);
      expect(policyFor(topic, { returnRequests: false, reviews: false })).toBe(POLICIES[topic]);
      for (const heading of NEW) expect(words(topic, { accounts: true })).not.toContain(heading);
    }
    expect(words("privacy", { accounts: true })).toContain("Last updated: 24 December 2026.");
    expect(policyFor("constructor", { returnRequests: true, reviews: true })).toBeNull();
  });

  it("never change the terms, and reviews do not change the returns policy", () => {
    expect(policyFor("terms", { accounts: true, returnRequests: true, reviews: true })).toBe(POLICIES.terms);
    expect(policyFor("delivery-returns", { accounts: true, reviews: true })).toBe(POLICIES["delivery-returns"]);
  });

  it("say how to ask for a return, and keep the approved rules", () => {
    const on: On = { returnRequests: true };
    expect(headings("delivery-returns", on).filter((h) => !headings("delivery-returns").includes(h))).toEqual([NEW[0]]);
    const text = words("delivery-returns", on);
    for (const said of ["within seven days of delivery", "unopened and sealed", "never more than the delivery fee of your order", "you do not pay for the collection", "up to five times"]) {
      expect(text, said).toContain(said);
    }
    expect(RETURN_WINDOW_HOURS).toBe(7 * 24);
    expect(RETURN_REASONS).toHaveLength(5);
    // One sentence more says where to ask; every other paragraph is the approved one.
    const kept = new Set(paragraphs("delivery-returns", on));
    const changed = paragraphs("delivery-returns").filter((p) => !kept.has(p));
    expect(changed).toHaveLength(1);
    const how = "within seven days of delivery: 7 times 24 hours from the moment the delivery is confirmed.";
    expect(changed[0]).toContain(`contact us ${how}`);
    expect(text).toContain(`For a change-of-mind return, ask on your order page or contact us ${how}`);
    expect(FAQS.find((faq) => faq.q === "Can I return something?")!.a).toContain(how);
  });

  it("go on saying what we keep after a switch went off again, but not how to ask", () => {
    const off: On = { requestsKept: true, reviewsKept: true };
    expect(words("privacy", off)).toBe(words("privacy", { returnRequests: true, reviews: true }));
    expect(words("privacy", { reviewsKept: true })).toBe(words("privacy", { reviews: true }));
    expect(policyFor("delivery-returns", off)).toBe(POLICIES["delivery-returns"]);
    expect(policyFor("terms", off)).toBe(POLICIES.terms);
  });

  it("say what we keep and who sees it, with any other switch on or off", () => {
    for (const accounts of [false, true]) for (const reviews of [false, true]) for (const returnRequests of [false, true]) {
      const on = { accounts, reviews, returnRequests };
      const added = headings("privacy", on).filter((h) => !headings("privacy").includes(h));
      expect(added, JSON.stringify(on)).toEqual([...(accounts ? ["Your account, if you create one"] : []), ...(returnRequests ? [NEW[1]] : []), ...(reviews ? [NEW[2]] : [])]);
      const text = words("privacy", on);
      expect(text.match(/Last updated: /g)).toHaveLength(1);
      expect(text).toContain(`Last updated: ${returnRequests || reviews ? "25" : accounts ? "24" : "13"} December 2026.`);
      expect(text.includes("delivery, return and refund updates")).toBe(returnRequests);
      expect(text.includes("when your saved orders, returns and any refunds are finished")).toBe(accounts && returnRequests);
      // The request itself stays with the order, and the notice says so.
      expect(text.includes("support messages and return information are kept only as long as needed")).toBe(!returnRequests);
      expect(text.includes("Delivery details and support messages are kept only as long as needed to complete the order and deal with any claim about it, then deleted or anonymised. A return request stays with the record of your order.")).toBe(returnRequests);
      // The French part about the app is not touched.
      expect(policyFor("privacy", on)!.sections.filter((s) => s.language === "fr")).toEqual(POLICIES.privacy.sections.filter((s) => s.language === "fr"));
    }
    const text = words("privacy", { returnRequests: true, reviews: true });
    for (const said of [
      "It does not see who asked, the reason or what you wrote",
      // Only an answer carries a link: "we have received your request" does not.
      "E-mails about the return do not repeat your words or our answer. When we answer, the e-mail has a link to your order page.",
      // returns/retention.ts and reviews/retention.ts keep these two.
      "Your request stays with the record of your order. We erase what you wrote, and our message to you, 12 months after the request is closed.",
      "We delete a report 90 days after our staff have dealt with it, or after the review was removed.",
      // What reviews/sellers.ts compares.
      "we compare the e-mail address and any Google connection of your account, and the e-mail address and phone numbers of the order, with those of the shops on BeautyBOX",
      "Verified purchase",
      "we erase the words and the name of your reviews",
      "The stars stay and still count",
      "a code worked out from your network address",
    ]) expect(text, said).toContain(said);
  });

  it("are what Neza answers from, as the pages do", () => {
    const facts: KnowledgeFacts = { deliveryPromise: null, support: null, paymentMethods: null, dispatchHours: null, policiesPublished: true };
    const text = (on: Partial<KnowledgeFacts>) => buildKnowledge({ ...facts, ...on }).map((item) => `${item.title}\n${item.text}`).join("\n");
    for (const heading of NEW) expect(text({ switches: { accounts: true } })).not.toContain(heading);
    const all = text({ switches: { returnRequests: true, reviews: true } });
    for (const heading of NEW) expect(all).toContain(heading);
    // The question about accounts is there only while they are on, for Neza and on the Help page.
    expect(all).not.toContain("Do I need an account?");
    expect(text({ switches: { accounts: true } })).toContain("Do I need an account?");
    expect(currentFaqs(null).map((faq) => faq.id)).not.toContain("account");
    expect(currentFaqs("Same day", true).map((faq) => faq.id).slice(0, 2)).toEqual(["place-order", "account"]);
  });
});
