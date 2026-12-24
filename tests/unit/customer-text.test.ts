import { describe, expect, it } from "vitest";
import { cleanText } from "@/modules/customers/text";

// What shoppers type into their account is shown to staff and riders, so nothing invisible may stay in it.

describe("cleanText", () => {
  it("removes control, bidirectional and zero-width characters", () => {
    for (const code of [0x00ad, 0x061c, 0x200b, 0x200e, 0x200f, 0x202a, 0x202e, 0x2060, 0x2066, 0x2069, 0xfeff, 0x3164, 0xe0041]) {
      expect(cleanText(`Am${String.fromCodePoint(code)}ina`), code.toString(16)).toBe("Amina");
    }
    for (const code of [0x00, 0x07, 0x09, 0x0a, 0x1b, 0x7f, 0x85, 0x2028]) expect(cleanText(`Kigali${String.fromCodePoint(code)}Heights`), code.toString(16)).toBe("Kigali Heights");
    expect(cleanText("  a \t\n b  ")).toBe("a b");
  });

  it("leaves nothing of a text that only looks empty", () => {
    for (const text of ["\u200B", "\u200D\u200D", " \u202E ", "\uFE0F", "\u200C", "\u3164"]) expect(cleanText(text)).toBe("");
  });

  it("keeps ordinary names and joined emoji as they are", () => {
    for (const text of [
      "Uwimana N'Diaye-Müller", "José", "Jose\u0301", "O’Brien", "李雷", "محمد", "می\u200Cخواهم", "क्\u200Dष", "ශ්\u200Dරී",
      "👩\u200D👩\u200D👧", "👩🏾\u200D🔬", "👩\u200D❤\uFE0F\u200D👩", "🏳\uFE0F\u200D🌈", "1\uFE0F\u20E3", "🇷🇼",
    ]) expect(cleanText(text)).toBe(text);
    // Between Latin letters a joiner only hides something.
    expect(cleanText("Am\u200Di\u200Cna")).toBe("Amina");
  });

  it("keeps line breaks only where they are wanted", () => {
    expect(cleanText(" Ring\u0007 twice \r\n\r\n then  wait\u202E \u2028 go\n", { lines: true })).toBe("Ring twice\n\nthen wait\ngo");
    expect(cleanText("Ring\ntwice")).toBe("Ring twice");
  });
});
