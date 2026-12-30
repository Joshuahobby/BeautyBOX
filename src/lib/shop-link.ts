/** Paths and names the shop itself uses. A seller slug may never shadow one of them. */
const RESERVED_SLUGS: readonly string[] = [
  "shop", "staff", "vendor", "vendors", "sell", "seller", "sellers", "api", "media", "admin", "beautybox", "help",
  "cart", "checkout", "orders", "order", "payment", "payments", "order-access", "launching-soon", "about", "account",
  "login", "logout", "signin", "signup", "support", "contact", "terms", "privacy", "search", "static", "assets", "home",
];

const SLUG_MAX = 60;

// Letters that have no accent to drop: written out the way French and German spell them without it.
const SPELLED_OUT: Record<string, string> = { œ: "oe", Œ: "OE", æ: "ae", Æ: "AE", ß: "ss", ẞ: "SS" };

/** Normalize a name for a URL. Accents are dropped ("Élise" gives "elise", "Cœur" gives "coeur"). */
export function slugFrom(name: string): string {
  return name
    .replace(/[œŒæÆßẞ]/g, (letter) => SPELLED_OUT[letter]!)
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, SLUG_MAX)
    .replace(/-+$/, "");
}

/** Keep the preview and the server in sync, including short names and reserved routes. */
export function shopLinkFrom(name: string): string {
  const base = slugFrom(name);
  if (!base) return "beauty-shop";
  return base.length < 3 || RESERVED_SLUGS.includes(base) ? base + "-shop" : base;
}

export function suffixedShopLink(base: string, suffix: string): string {
  return base.slice(0, SLUG_MAX - suffix.length - 1).replace(/-+$/, "") + "-" + suffix;
}
