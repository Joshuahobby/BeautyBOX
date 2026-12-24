import { describe, expect, it } from "vitest";
import { csvDocument } from "@/lib/csv";

// Phase 2 M4a Task 4: the CSV a shop (or Finance) downloads and opens in a spreadsheet.

const BOM = "\uFEFF";

describe("csvDocument", () => {
  it("starts with a UTF-8 byte order mark and ends every row with CRLF", () => {
    expect(csvDocument([["Date", "Amount (RWF)"], ["2026-12-01", 5000]])).toBe(`${BOM}Date,Amount (RWF)\r\n2026-12-01,5000\r\n`);
    expect(csvDocument([])).toBe(BOM);
    expect(csvDocument([[], ["a"]])).toBe(`${BOM}\r\na\r\n`);
    expect(csvDocument([["Umuhoza Été", ""]])).toBe(`${BOM}Umuhoza Été,\r\n`);
  });

  it("escapes quotes, commas and line breaks, and neutralises cells starting with = + - @ tab", () => {
    expect(csvDocument([['Say "hello"', "a,b", "two\nlines", "cr\rhere"]])).toBe(`${BOM}"Say ""hello""","a,b","two\nlines","cr\rhere"\r\n`);
    // A spreadsheet would run these as formulas: each is kept as text with a leading apostrophe.
    expect(csvDocument([["=1+2", "+250", "-cmd", "@SUM(A1)", "\tindented"]])).toBe(`${BOM}'=1+2,'+250,'-cmd,'@SUM(A1),'\tindented\r\n`);
    expect(csvDocument([["\rstart"]])).toBe(`${BOM}"'\rstart"\r\n`);
    // Neutralised first, then quoted.
    expect(csvDocument([['=HYPERLINK("x","y")']])).toBe(`${BOM}"'=HYPERLINK(""x"",""y"")"\r\n`);
    // Only the first character decides; inside a cell these are ordinary text.
    expect(csvDocument([["a=b", "Order 1-2", "me@example.test"]])).toBe(`${BOM}a=b,Order 1-2,me@example.test\r\n`);
  });

  it("never changes an amount: numbers are written as they are, debits included", () => {
    expect(csvDocument([[-2000, 0, 18000]])).toBe(`${BOM}-2000,0,18000\r\n`);
  });
});
