import { describe, expect, it } from "vitest";
import { isSavedRecipient } from "@/app/(shop)/checkout/recipient";

// Back and Continue on the checkout page: details that the server already has are not saved and quoted again.

const saved = { name: "Demo Recipient", phone: "+250788555111", email: "buyer@example.com", landmark: "Blue gate", instructions: "Call first.\nThen ring." };
const typed = { ...saved };

describe("whether the recipient is the one that was saved", () => {
  it("reads what is typed as the server keeps it", () => {
    expect(isSavedRecipient(saved, typed)).toBe(true);
    // Two spaces, a tab, an invisible character, another kind of line break: the server cleans them.
    expect(isSavedRecipient(saved, { ...typed, landmark: " Blue  gate " })).toBe(true);
    expect(isSavedRecipient(saved, { ...typed, landmark: "Blue\u200B\tgate" })).toBe(true);
    expect(isSavedRecipient(saved, { ...typed, instructions: "Call  first. \r\nThen ring." })).toBe(true);
    expect(isSavedRecipient(saved, { ...typed, name: "Demo\u200B  Recipient " })).toBe(true);
    expect(isSavedRecipient(saved, { ...typed, email: " Buyer@Example.com " })).toBe(true);
  });

  it("notices every change, a line break in the instructions too", () => {
    expect(isSavedRecipient(saved, { ...typed, name: "Demo" })).toBe(false);
    expect(isSavedRecipient(saved, { ...typed, phone: "+250788555112" })).toBe(false);
    expect(isSavedRecipient(saved, { ...typed, email: "" })).toBe(false);
    expect(isSavedRecipient(saved, { ...typed, landmark: "Red gate" })).toBe(false);
    expect(isSavedRecipient(saved, { ...typed, instructions: "Call first. Then ring." })).toBe(false);
  });

  it("takes nothing typed for nothing saved, and has nothing to compare before the first save", () => {
    const bare = { name: "Demo Recipient", phone: "+250788555111" };
    expect(isSavedRecipient(bare, { ...typed, email: "", landmark: "  ", instructions: "\n" })).toBe(true);
    expect(isSavedRecipient(null, typed)).toBe(false);
  });
});
