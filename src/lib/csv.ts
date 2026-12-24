// CSV for a spreadsheet (RFC 4180): UTF-8 with a byte order mark so Excel reads names right, and
// CRLF after every row. A text cell that a spreadsheet would run as a formula is kept as text with
// a leading apostrophe. Numbers are written as they are, so a debit stays a negative amount.

const FORMULA_START = /^[=+\-@\t\r]/;
const NEEDS_QUOTES = /[",\r\n]/;

function cell(value: string | number): string {
  if (typeof value === "number") return String(value);
  const text = FORMULA_START.test(value) ? `'${value}` : value;
  return NEEDS_QUOTES.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function csvDocument(rows: readonly (readonly (string | number)[])[]): string {
  return `\uFEFF${rows.map((row) => `${row.map(cell).join(",")}\r\n`).join("")}`;
}
