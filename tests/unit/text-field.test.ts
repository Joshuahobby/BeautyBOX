import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TextField } from "@/components/ui/TextField";

// The seller's product and shop forms name the field's own error and help in aria-describedby themselves.
const describedBy = (props: Partial<Parameters<typeof TextField>[0]>) =>
  /aria-describedby="([^"]*)"/.exec(renderToStaticMarkup(createElement(TextField, { id: "price", label: "Price", ...props })))?.[1];

describe("what a field is described by", () => {
  it("names every text once, the error first", () => {
    expect(describedBy({ error: "Enter a price.", "aria-describedby": "price-error price-keep" })).toBe("price-error price-keep");
    expect(describedBy({ error: "Taken.", help: "Lower case.", "aria-describedby": "price-error price-help preview" })).toBe("price-error price-help preview");
    expect(describedBy({ help: "Help.", "aria-describedby": "price-keep" })).toBe("price-keep price-help");
    expect(describedBy({})).toBeUndefined();
  });
});
