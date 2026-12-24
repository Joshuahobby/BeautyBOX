// What a shopper types into their account (a name, an address, notes for the rider) is shown to staff and
// riders, so nothing invisible may stay in it: control characters, the ones that turn the reading direction
// round, and zero-width ones. Clean before any length or blank check (Phase 2 M4a, DR-201).

/** Scripts in which a zero-width joiner or non-joiner between two letters changes how a word is written. */
const JOINING = ["Arabic", "Syriac", "Devanagari", "Bengali", "Gurmukhi", "Gujarati", "Oriya", "Tamil", "Telugu", "Kannada", "Malayalam", "Sinhala"]
  .map((script) => `\\p{Script_Extensions=${script}}`).join("");

/** Characters that show nothing but belong where they are: in a joined or coloured emoji, a keycap, or a word. */
const KEPT = [
  "(?<=\\p{Extended_Pictographic}[\\uFE0F\\p{Emoji_Modifier}]?)\\u200D(?=\\p{Extended_Pictographic})",
  "(?<=\\p{Extended_Pictographic})\\uFE0F",
  "(?<=[0-9#*])\\uFE0F(?=\\u20E3)",
  `(?<=[${JOINING}])[\\u200C\\u200D](?=[${JOINING}])`,
].join("|");
const INVISIBLE = new RegExp(`(${KEPT})|[\\p{Default_Ignorable_Code_Point}\\uFFF9-\\uFFFB]`, "gu");

/** The text as it reads, on one line. With `lines`, its line breaks stay (at most one empty line in a row). */
export function cleanText(value: string, { lines = false }: { lines?: boolean } = {}): string {
  const visible = value
    .replace(/\r\n?|[\u0085\u2028\u2029]/g, "\n")
    .replace(/\p{Cc}/gu, (control) => (lines && control === "\n" ? control : " "))
    .replace(INVISIBLE, (_, kept: string | undefined) => kept ?? "");
  return visible.split("\n").map((line) => line.replace(/\s+/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
