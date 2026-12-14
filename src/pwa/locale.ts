export type Language = "en" | "fr";
export const localeKey = "bb_pwa_language";
export function savedLanguage(): Language {
  try {
    const saved = localStorage.getItem(localeKey);
    if (saved === "en" || saved === "fr") return saved;
  } catch {
    /* private browsing */
  }
  return navigator.language?.startsWith("fr") ? "fr" : "en";
}
export const amount = (price: number, lang: Language) =>
  "RWF " + price.toLocaleString(lang === "fr" ? "fr-FR" : "en-US");
