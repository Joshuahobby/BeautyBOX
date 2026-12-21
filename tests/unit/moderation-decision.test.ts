import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));

const { ModerationDecision } = await import("@/components/staff/ModerationDecision");

const render = (decisions: ("APPROVE" | "REJECT" | "SUSPEND")[]) =>
  renderToStaticMarkup(createElement(ModerationDecision, { productId: "p1", version: 1, criteriaText: "Check the label.", checks: [], decisions }));

// Final fix wave C5: the Rwanda FDA answer is a real choice, not a box left unticked by default.
describe("the moderation decision's Rwanda FDA answer", () => {
  it("asks Yes or No under the approved label, with neither chosen, and holds the pause until one is", () => {
    const html = render(["APPROVE", "REJECT", "SUSPEND"]);
    expect(html).toMatch(/<legend>This pause is for a Rwanda FDA reason<\/legend>/);
    const radios = html.match(/<input type="radio" name="moderation-fda"[^>]*>/g) ?? [];
    expect(radios).toHaveLength(2);
    for (const radio of radios) expect(radio).not.toMatch(/checked=""/);
    expect(html).toMatch(/<span>Yes<\/span>/);
    expect(html).toMatch(/<span>No<\/span>/);
    expect(html).not.toMatch(/<input type="checkbox"[^>]*>\s*<span>This pause is for a Rwanda FDA reason/);
    // Pause waits for the answer; the other decisions do not.
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*Pause product/);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*Approve product/);
    expect(html).toContain("When the answer is Yes,");
    expect(html).not.toContain("When ticked while pausing");
  });

  it("shows no FDA question when pausing is not available", () => {
    expect(render(["APPROVE"])).not.toContain("Rwanda FDA reason");
  });
});
