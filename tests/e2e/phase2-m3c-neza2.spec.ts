import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import pg from "pg";
import type { Locator } from "@playwright/test";
import { expect, test, type Browser, type Page } from "./fixtures";
import { appOrigin, axeViolations, expectNoHorizontalScroll } from "./helpers";

// Phase 2 M3c (Wave C, Task 4A): Neza 2.0 end to end in a real browser, against the local TEST
// database and the local simulated model.
//
// What is real and what is simulated: every page, API call, CSP header, service worker and database
// rule is the production build's own. The shops, their products, the bundle, the knowledge entry and
// the staff are synthetic rows in the local TEST database. Neza's "model" is the deterministic local
// one (profile synthetic-v1): it costs nothing and never contacts a provider.
//
// Isolation: Neza, the marketplace concierge, the marketplace and the shopper app are settings
// versions. This file writes them and puts every one of them back to "off" afterwards. Every shop
// made here is hidden again, and the bundle, the knowledge entry and the staff made here are removed
// or switched off, so the specs that run after this one see the Phase 1 shop as the seed left it.
//
// Every locator ends in .filter({ visible: true }) (AGENTS.md): React streaming briefly leaves hidden
// copies in the page, and Staff → Neza knowledge always holds each entry twice, as a table row for
// wide screens and as a card for phones, with only one of the two on screen.

const env = parseEnv(readFileSync(".env.test", "utf8"));

async function sql<T extends Record<string, unknown> = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> {
  const url = new URL(env.MIGRATION_DATABASE_URL!);
  if (env.APP_ENV !== "test" || url.pathname !== "/beautybox_test" || !["localhost", "127.0.0.1"].includes(url.hostname))
    throw new Error("Local TEST only");
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  try {
    return (await client.query(text, values)).rows as T[];
  } finally {
    await client.end();
  }
}

// ---- Settings (append-only versions, read uncached by the server) -----------------------------------

const SETTINGS_KEYS = [
  "marketplace_enabled", "same_day_cutoff_kigali",
  "neza_enabled", "neza_profile", "neza_currency", "neza_allowance_micros", "neza_marketplace_enabled",
  "pwa_install", "pwa_browse", "pwa_cart", "pwa_recovery", "pwa_push",
] as const;
type SettingsPatch = Partial<Record<(typeof SETTINGS_KEYS)[number], unknown>>;

/** Writes a new settings version that copies the latest one and changes only the given columns. */
async function patchSettings(patch: SettingsPatch) {
  await sql(
    `INSERT INTO commerce.settings_versions
     SELECT (jsonb_populate_record(NULL::commerce.settings_versions, to_jsonb(s) || jsonb_build_object(
       'id', gen_random_uuid(), 'version', s.version + 1, 'created_at', now(), 'reason', 'M3c browser test') || $1::jsonb)).*
     FROM commerce.settings_versions s ORDER BY s.version DESC LIMIT 1`,
    [JSON.stringify(patch)],
  );
}

const latestSettings = async () => (await sql(`SELECT ${SETTINGS_KEYS.join(", ")} FROM commerce.settings_versions ORDER BY version DESC LIMIT 1`))[0]!;

/** Neza on with the local simulated model. The chat needs a monthly allowance; this profile costs nothing real. */
const NEZA_ON: SettingsPatch = { neza_enabled: true, neza_profile: "synthetic-v1", neza_currency: "USD", neza_allowance_micros: 1_000_000 };
/** Phase 1 Neza: the chat is on, the marketplace and its concierge are off. */
const PHASE_1: SettingsPatch = { ...NEZA_ON, neza_marketplace_enabled: false, marketplace_enabled: false };
/** Neza 2.0: the marketplace is open and the concierge may search it. The cutoff is the published 16:30. */
const CONCIERGE: SettingsPatch = { ...NEZA_ON, neza_marketplace_enabled: true, marketplace_enabled: true, same_day_cutoff_kigali: "16:30" };

/** Every switch this file turns on, off: how the seed leaves the Phase 1 shop. */
const ALL_OFF = {
  marketplace_enabled: false, neza_enabled: false, neza_marketplace_enabled: false,
  pwa_install: false, pwa_browse: false, pwa_cart: false, pwa_recovery: false, pwa_push: false,
} satisfies SettingsPatch;

/**
 * What `afterAll` writes back, whatever a test did. It starts as "every switch off" so that a
 * `beforeAll` that fails before it has read the settings still leaves every switch off.
 */
let baseline: SettingsPatch = { ...ALL_OFF };

// ---- Synthetic shops ----------------------------------------------------------------------------------

const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
/** Minutes since midnight and the weekday key in Kigali (UTC+2, no daylight saving). */
function kigaliNow() {
  const shifted = new Date(Date.now() + 2 * 3600_000);
  return { minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(), day: DAY_KEYS[shifted.getUTCDay()]! };
}

/** Open all day, every day; with `closedToday`, shut today and tomorrow (five open days remain, safe across midnight). */
function weekHours(closedToday = false) {
  const open = { opens: "00:00", closes: "23:59" };
  const week: Record<string, unknown> = { timezone: "Africa/Kigali" };
  const todayIdx = DAY_KEYS.indexOf(kigaliNow().day);
  const closed = closedToday ? new Set([DAY_KEYS[todayIdx]!, DAY_KEYS[(todayIdx + 1) % 7]!]) : new Set<string>();
  for (const day of DAY_KEYS) week[day] = closed.has(day) ? null : open;
  return week;
}

/**
 * The running server reads the real clock. A shop open 00:00 to 23:59 is "open now" at any minute
 * except from 23:59 to midnight in Kigali. Nothing that reads "open now" starts from 23:54 to 00:01:
 * a run that reaches this in that window waits for 00:02 (at most 8 minutes), so whatever starts
 * before 23:54 has at least five minutes before the shops close. The test's time limit is extended
 * by the wait and one minute more, so a wait never uses up the time the test itself needs.
 */
async function awayFromKigaliMidnight() {
  const waitMinutes = () => {
    const { minutes } = kigaliNow();
    return minutes < 2 ? 2 - minutes : minutes >= 23 * 60 + 54 ? 24 * 60 + 2 - minutes : 0;
  };
  const wait = waitMinutes();
  if (wait === 0) return;
  test.setTimeout(test.info().timeout + (wait + 1) * 60_000);
  while (waitMinutes() > 0) await new Promise((resolve) => setTimeout(resolve, 15_000));
}

/**
 * Six letters, never a digit and never a "b": a shopper's message that holds a long run of digits or
 * something shaped like an order number ("BB" and eight characters) is answered with fixed wording
 * and never reaches Neza's model, and these tags are typed into the chat inside a shop's address.
 * No "a", "i", "l" or "o" either, so a tag cannot spell a word the simulated model reacts to
 * ("deal", "oil", "rash").
 */
function letters() {
  const alphabet = "cdefghjkmnprstuvwxyz";
  return Array.from({ length: 6 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join("");
}

/** Every shop made here says it is in this neighbourhood, so "shops in Gikondo" finds these and no seeded shop. */
const AREA = "Gikondo";

type Shop = { id: string; name: string; slug: string; products: { id: string; slug: string; title: string }[] };

/**
 * An approved marketplace shop with published products in stock at its own pickup point. Every
 * product is a lip product, so Neza's shelf search for "lip" in this shop finds it.
 */
async function makeShop(label: string, opts: { visible?: boolean; paused?: boolean; pending?: boolean; closedToday?: boolean; products?: string[] } = {}): Promise<Shop> {
  const tag = letters();
  const id = randomUUID();
  const name = `${label} ${tag.toUpperCase()}`;
  const slug = `e2e-m3c-${label.toLowerCase()}-${tag}`;
  await sql(
    `INSERT INTO commerce.sellers (id, name, is_active, type, status, slug, visible_to_shoppers, is_paused, neighborhood, bio, contact_email)
     VALUES ($1, $2, true, 'THIRD_PARTY', $9::commerce."SellerStatus", $3, $4, $5, $6, $7, $8)`,
    [id, name, slug, opts.visible ?? true, opts.paused ?? false, AREA, `${name} sells synthetic test goods from ${AREA}.`, `shop-${tag}@example.test`, opts.pending ? "PENDING_APPROVAL" : "APPROVED"],
  );
  const [location] = await sql<{ id: string }>(
    `INSERT INTO commerce.dispatch_locations (seller_id, label, address_text, lat, lng, hours, parcel_rules, is_active, approval_state, data_origin)
     VALUES ($1, 'Shop counter', 'KK 500 St, Gikondo (synthetic)', -1.975, 30.075, $2::jsonb, '{}', true, 'APPROVED', 'SYNTHETIC_DEMO') RETURNING id`,
    [id, JSON.stringify(weekHours(opts.closedToday))],
  );
  const products: Shop["products"] = [];
  for (const [index, kind] of (opts.products ?? ["Lip Balm"]).entries()) {
    const title = `${kind} ${tag.toUpperCase()}`;
    const productSlug = `e2e-m3c-${kind.toLowerCase().replace(/[^a-z]+/g, "-")}-${tag}`;
    const [product] = await sql<{ id: string }>(
      `INSERT INTO commerce.products (seller_id, category_id, slug, brand, title, description, data_origin, moderation_state, publish_state, published_at, content_reviewed_at)
       SELECT $1, c.id, $2, 'Synthetic Goods', $3, 'A synthetic test lip product. Not a real product.', 'SYNTHETIC_DEMO', 'APPROVED', 'PUBLISHED', now(), now()
       FROM commerce.categories c WHERE c.slug = 'makeup' RETURNING id`,
      [id, productSlug, title],
    );
    const [variant] = await sql<{ id: string }>(
      `INSERT INTO commerce.variants (product_id, sku, attributes, price_rwf, parcel_class, sort_order) VALUES ($1, $2, '{}', $3, 'STANDARD', 0) RETURNING id`,
      [product!.id, `E2E-M3C-${tag.toUpperCase()}-${index}`, 6_000 + index * 1_000],
    );
    const [lot] = await sql<{ id: string }>(
      `INSERT INTO commerce.inventory_lots (variant_id, location_id, ownership, is_vendor_managed, batch_reference, quantity_on_hand, review_state, data_origin)
       VALUES ($1, $2, 'OWNED', true, $3, 40, 'VERIFIED', 'SYNTHETIC_DEMO') RETURNING id`,
      [variant!.id, location!.id, `E2E-M3C-${tag.toUpperCase()}-${index}`],
    );
    await sql(
      `INSERT INTO commerce.inventory_movements (lot_id, type, on_hand_delta, reserved_delta, committed_delta, reason, actor_type)
       VALUES ($1, 'RECEIPT', 40, 0, 0, 'Synthetic test stock', 'SYSTEM')`,
      [lot!.id],
    );
    products.push({ id: product!.id, slug: productSlug, title });
  }
  return { id, name, slug, products };
}

// ---- People ---------------------------------------------------------------------------------------------

const DESKTOP = { width: 1280, height: 900 };
const WIDE = { width: 1440, height: 900 };
const PHONE = { width: 360, height: 780 };
const SMALL_PHONE = { width: 320, height: 640 };

type Role = "ADMIN" | "OPERATIONS" | "FINANCE" | "SUPPORT";

/** An active staff member in the TEST database, as its `x-test-staff` header value (signed in with two steps). */
async function staffMember(role: Role): Promise<string> {
  const authUserId = randomUUID();
  await sql(`INSERT INTO commerce.staff_members (auth_user_id, email, display_name, role) VALUES ($1, $2, $3, $4)`, [
    authUserId, `e2e-m3c-${role.toLowerCase()}-${authUserId.slice(0, 8)}@example.test`, `E2E M3c ${role}`, role,
  ]);
  return `${authUserId}:aal2`;
}

async function staffPage(browser: Browser, header: string, viewport = DESKTOP) {
  const context = await browser.newContext({ baseURL: appOrigin(), reducedMotion: "reduce", viewport, extraHTTPHeaders: { "x-test-staff": header } });
  return { context, page: await context.newPage() };
}

/** A shopper with no cookies yet: a new guest session, so its own chat allowance and conversation. */
async function shopperPage(browser: Browser, viewport: { width: number; height: number }, deviceScaleFactor = 1) {
  const context = await browser.newContext({ baseURL: appOrigin(), reducedMotion: "reduce", viewport, deviceScaleFactor });
  return { context, page: await context.newPage() };
}

/**
 * What a page wrote to the browser console as an error, and every error it did not catch. Kept in
 * a list that a test compares with the empty list once it has used the page. (The cspGuard fixture
 * separately fails any test whose page reports a Content-Security-Policy violation.)
 */
function consoleErrors(page: Page): string[] {
  const seen: string[] = [];
  page.on("pageerror", (error) => seen.push(`uncaught: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") seen.push(`console: ${message.text()}`);
  });
  return seen;
}

// ---- The chat -------------------------------------------------------------------------------------------

type Lang = "en" | "fr";

/** The words on Neza's cards (src/content/neza/messages.ts), as a shopper reads them. */
const WORDS = {
  en: {
    launcher: "Chat with Neza", close: "Close chat", language: "English",
    shops: "Shops", open: "Open now", closed: "Closed", products: (n: number) => `${n} ${n === 1 ? "product" : "products"}`,
    soldBy: "Sold by", bundles: "Bundles", saving: "Saving", ends: "Ends", kigaliTime: "Kigali time",
    estimate: "Kigali delivery estimate", sameDay: "Same-day delivery", nextMorning: "Next morning",
    fee: "Delivery fee", feeUnknown: "The fee depends on where we deliver.", cutoff: "Same-day cut-off", details: "Delivery details",
    sell: "Sell on BeautyBOX", sellAnswer: /^Beauty and personal-care shops in Kigali can apply to sell on BeautyBOX\./,
    rwf: /RWF\s1,500/,
    askShops: `Which shops are in ${AREA}?`, askProduct: (slug: string) => `Do you have lip balm at shop:${slug}?`,
    askBundles: (slug: string) => `Any bundles at shop:${slug}?`, askDelivery: "How much is delivery to Remera?",
    askSell: "How do I sell on BeautyBOX?",
    saysShops: "Here are shops you can visit:", saysBundles: "Here are the bundles available right now:", saysFee: /The delivery fee is RWF 1,500\./,
  },
  fr: {
    launcher: "Discuter avec Neza", close: "Fermer la discussion", language: "Français",
    shops: "Boutiques", open: "Ouvert", closed: "Fermé", products: (n: number) => `${n} ${n < 2 ? "produit" : "produits"}`,
    soldBy: "Vendu par", bundles: "Lots", saving: "Réduction", ends: "Se termine le", kigaliTime: "heure de Kigali",
    estimate: "Estimation de livraison à Kigali", sameDay: "Livraison le jour même", nextMorning: "Le lendemain matin",
    fee: "Frais de livraison", feeUnknown: "Les frais dépendent du lieu de livraison.", cutoff: "Limite pour le jour même", details: "Détails de la livraison",
    sell: "Vendre sur BeautyBOX", sellAnswer: /^Les boutiques de beauté et de soins de Kigali peuvent demander à vendre sur BeautyBOX\./,
    // French groups thousands with a narrow no-break space, which \s matches.
    rwf: /1\s500\sRWF/,
    askShops: `Quelles boutiques sont à ${AREA} ?`, askProduct: (slug: string) => `Avez-vous un rouge à lèvres à boutique:${slug} ?`,
    askBundles: (slug: string) => `Avez-vous des coffrets à boutique:${slug} ?`, askDelivery: "Combien coûte la livraison à Remera ?",
    askSell: "Comment vendre sur BeautyBOX ?",
    saysShops: "Voici des boutiques que vous pouvez visiter :", saysBundles: "Voici les coffrets disponibles en ce moment :", saysFee: /Les frais de livraison sont de 1\s500 RWF\./,
  },
} as const;

/** What POST /api/v1/neza/chat answered (CC-47, CC-56): only the parts these tests read. */
type Reply = {
  source: "answer" | "fixed";
  text: string;
  products: { title: string; seller?: { name: string; slug: string | null; isFirstParty: boolean } }[];
  shops?: { slug: string; name: string; openNow: boolean; nextOpenLabel: string | null; productCount: number; href: string }[];
  bundles?: { name: string; percentOff: number; productCount: number; href: string; shopName: string | null; shopSlug: string | null; endsAt: string | null }[];
  deliveryEstimate?: { window: string; cutoffKigali: string; bandLabel: string | null; feeRwf: number | null; extraStopFeeRwf: number | null; shopCount: number; href: string };
  actions: { kind: string; href?: string; label?: string }[];
};

const panel = (page: Page) => page.getByRole("dialog", { name: "Neza" }).filter({ visible: true });
const thread = (page: Page) => panel(page).getByTestId("neza-thread").filter({ visible: true });
/** Neza's replies, one bubble each. The shopper's own messages and the "typing" bubble are not counted. */
const replies = (page: Page) => thread(page).locator("[data-source]").filter({ visible: true });

async function openChat(page: Page, lang: Lang = "en") {
  await page.getByRole("button", { name: /^(?:Chat with Neza|Discuter avec Neza)$/ }).filter({ visible: true }).click();
  await expect(panel(page)).toBeVisible();
  await panel(page).getByRole("radio", { name: WORDS[lang].language, exact: true }).filter({ visible: true }).check();
  await expect(panel(page).getByRole("button", { name: WORDS[lang].close, exact: true }).filter({ visible: true })).toBeVisible();
}

/** Sends one message, waits for Neza's reply to be on screen and returns what the server answered. */
async function ask(page: Page, text: string): Promise<Reply> {
  const before = await replies(page).count();
  const answered = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/v1/neza/chat" && r.request().method() === "POST");
  const box = panel(page).getByRole("textbox", { name: /Type your message|Écrivez votre message/ }).filter({ visible: true });
  await box.fill(text);
  await box.press("Enter");
  const response = await answered;
  expect(response.status(), `Neza's answer to "${text}"`).toBe(200);
  const body = (await response.json()) as { code: string; reply: Reply };
  expect(body.code, `Neza's answer to "${text}"`).toBe("OK");
  await expect(replies(page)).toHaveCount(before + 1);
  return body.reply;
}

const shopCards = (page: Page, lang: Lang) => thread(page).getByRole("list", { name: WORDS[lang].shops, exact: true }).filter({ visible: true });
const bundleCards = (page: Page, lang: Lang) => thread(page).getByRole("list", { name: WORDS[lang].bundles, exact: true }).filter({ visible: true });
const estimates = (page: Page, lang: Lang) => thread(page).getByRole("region", { name: WORDS[lang].estimate, exact: true }).filter({ visible: true });
/** One card in a list of cards, by a name written on it. */
const cardOf = (list: Locator, name: string) => list.getByRole("listitem").filter({ hasText: name }).filter({ visible: true });

/** Horizontal overflow of one element's own content, in CSS px (0 when everything fits). */
const overflowOf = (target: Locator) => target.evaluate((el) => el.scrollWidth - el.clientWidth);

/** The inner box does not stick out of the outer one to the left or to the right. */
async function expectInside(inner: Locator, outer: Locator, what: string) {
  const [a, b] = [await inner.boundingBox(), await outer.boundingBox()];
  expect(a && b, `${what}: both boxes are on screen`).toBeTruthy();
  expect(a!.x, `${what}: left edge`).toBeGreaterThanOrEqual(b!.x - 0.5);
  expect(a!.x + a!.width, `${what}: right edge`).toBeLessThanOrEqual(b!.x + b!.width + 0.5);
}

/**
 * "24 Dec 2026, 18:00": a moment as Kigali reads it, written the way Neza's cards write it. The
 * words come from the page's own browser, which is what drew the card: Node.js carries its own
 * copy of the locale data, and the two can differ in a space or a full stop.
 */
function kigaliDateTime(page: Page, at: Date, lang: Lang): Promise<string> {
  return page.evaluate(
    ([iso, locale]) =>
      new Intl.DateTimeFormat(locale, {
        timeZone: "Africa/Kigali", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
      }).format(new Date(iso)),
    [at.toISOString(), lang === "fr" ? "fr-FR" : "en-GB"] as const,
  );
}

/**
 * Elements the console drew with a style attribute (DR-039: there are none), as short tags. Read
 * from the page as it is now, hidden elements included. The dialog's own frame is left out: the
 * dialog library sets its pointer and focus behaviour there from a script, which the policy allows.
 */
const styledElements = (page: Page) =>
  page.evaluate(() =>
    Array.from(document.querySelectorAll('#main [style], [role="dialog"] [style], [role="alertdialog"] [style]'), (el) =>
      `<${el.tagName.toLowerCase()} style="${el.getAttribute("style")}">`,
    ),
  );

function directive(csp: string, name: string): string {
  return csp.split(";").map((d) => d.trim()).find((d) => d.startsWith(`${name} `)) ?? "";
}

/**
 * How often shoppers have asked how to sell, in one language, over the last `days` UTC days with
 * the present day included: the days Staff → Neza knowledge counts for that range. A local database
 * that is not emptied between runs holds older days too, which a shorter range leaves out.
 */
async function sellingQuestions(lang: Lang, days = 7): Promise<number> {
  const [row] = await sql<{ total: string }>(
    `SELECT coalesce(sum(count), 0)::text AS total FROM commerce.neza_daily_counters
     WHERE event = 'VENDOR_ONBOARDING' AND locale = $1 AND day >= (now() AT TIME ZONE 'UTC')::date - ($2::int - 1)`,
    [lang, days],
  );
  return Number(row!.total);
}

// ---- The tests ------------------------------------------------------------------------------------------

test.describe.serial("Neza 2.0 mall concierge, staff knowledge console and shop pages offline", () => {
  /** Staff made here, as `x-test-staff` header values. */
  const staff = {} as Record<Role, string>;
  /** Open all day with two products and a live bundle. */
  let glow: Shop;
  /** Visible, but shut today and tomorrow. */
  let dusk: Shop;
  /** Approved but hidden from shoppers. */
  let veil: Shop;
  /** Approved and visible, paused by its owner. */
  let rest: Shop;
  /** Visible, but staff have not approved it yet. */
  let wait: Shop;
  /** The three shops no shopper may be offered, whatever is switched on. */
  let unseen: Shop[] = [];
  const bundle = { name: "", percentOff: 15, endsAt: new Date(0) };
  /** The knowledge entry staff write in the console: a fact with a price nothing else publishes. */
  const entry = { slug: "", title: "", body: "Gift wrapping costs RWF 1,800 for each order. Ask for it in the order note." };

  test.beforeAll(async () => {
    const found = await latestSettings();
    // Never "restore" a switch to on, whatever was found: the seeded shop has all of these off.
    baseline = { ...found, ...ALL_OFF };
    for (const role of ["ADMIN", "OPERATIONS", "FINANCE", "SUPPORT"] as const) staff[role] = await staffMember(role);

    glow = await makeShop("Glow", { products: ["Lip Balm", "Lip Gloss"] });
    dusk = await makeShop("Dusk", { closedToday: true });
    veil = await makeShop("Veil", { visible: false });
    rest = await makeShop("Rest", { paused: true });
    wait = await makeShop("Wait", { pending: true });
    unseen = [veil, rest, wait];

    // A live bundle of Glow's two products that ends in three days at 16:00 UTC, which is 18:00 in Kigali.
    const today = new Date();
    bundle.endsAt = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + 3, 16, 0, 0));
    bundle.name = `E2E M3c Duo ${glow.name.split(" ")[1]}`;
    const [row] = await sql<{ id: string }>(
      `INSERT INTO commerce.bundles (name, percent_off, starts_at, ends_at, data_origin, seller_id)
       VALUES ($1, $2, now() - interval '1 hour', $3, 'SYNTHETIC_DEMO', $4) RETURNING id`,
      [bundle.name, bundle.percentOff, bundle.endsAt.toISOString(), glow.id],
    );
    for (const [position, product] of glow.products.entries()) {
      await sql(`INSERT INTO commerce.bundle_items (bundle_id, product_id, position, seller_id) VALUES ($1, $2, $3, $4)`, [row!.id, product.id, position, glow.id]);
    }

    const tag = letters();
    entry.slug = `e2e-m3c-gift-wrap-${tag}`;
    entry.title = `Gift wrap ${tag.toUpperCase()}`;
  });

  test.afterAll(async () => {
    // Every step is tried, whatever an earlier one did: a step that fails must not leave the
    // switches on, a shop visible or a staff member active for the specs that run after this one.
    const errors: unknown[] = [];
    const step = async (run: () => Promise<unknown>) => {
      try {
        await run();
      } catch (err) {
        errors.push(err);
      }
    };

    await step(() => patchSettings(baseline));
    // Hidden, and none left waiting for approval: staff screens that count applications see nothing new.
    await step(() => sql(`UPDATE commerce.sellers SET visible_to_shoppers = false, status = 'APPROVED' WHERE slug LIKE 'e2e-m3c-%'`));
    // The schema owner may delete what the running application may only end or archive.
    await step(() => sql(`DELETE FROM commerce.bundle_items WHERE bundle_id IN (SELECT id FROM commerce.bundles WHERE name LIKE 'E2E M3c %')`));
    await step(() => sql(`DELETE FROM commerce.bundles WHERE name LIKE 'E2E M3c %'`));
    await step(() => sql(`DELETE FROM commerce.neza_knowledge_entries WHERE slug LIKE 'e2e-m3c-%'`));
    await step(() => sql(`UPDATE commerce.staff_members SET is_active = false WHERE email LIKE 'e2e-m3c-%'`));
    await step(async () => expect(await latestSettings(), "the switches this file leaves behind").toMatchObject(ALL_OFF));

    if (errors.length > 0) throw new AggregateError(errors, "M3c E2E cleanup failed");
  });

  // ---- 1. Off-switch isolation --------------------------------------------------------------------------

  test("with the concierge off, Neza answers as in Phase 1: no shop, bundle or delivery cards and no marketplace shop", async ({ page }) => {
    await patchSettings(PHASE_1);
    const marketplaceNames = [glow, dusk, ...unseen].flatMap((shop) => [shop.name, ...shop.products.map((p) => p.title)]);
    const noCards = async (reply: Reply) => {
      expect(reply).not.toHaveProperty("shops");
      expect(reply).not.toHaveProperty("bundles");
      expect(reply).not.toHaveProperty("deliveryEstimate");
      for (const lang of ["en", "fr"] as const) {
        await expect(shopCards(page, lang)).toHaveCount(0);
        await expect(bundleCards(page, lang)).toHaveCount(0);
        await expect(estimates(page, lang)).toHaveCount(0);
      }
    };

    await page.goto("/shop");
    await openChat(page);

    // Phase 1 chat still works: a shop fact, and the shelf search with BeautyBOX's own products.
    const about = await ask(page, "What is BeautyBOX?");
    expect(about.source).toBe("answer");
    await expect(thread(page).getByText(/beauty and personal-care shop in Kigali/).filter({ visible: true })).toBeVisible();

    const shelf = await ask(page, "Do you have lip balm?");
    expect(shelf.products.length).toBeGreaterThan(0);
    for (const card of shelf.products) expect(card, "a Phase 1 product card names no seller").not.toHaveProperty("seller");
    await expect(thread(page).getByText(/^Sold by /).filter({ visible: true })).toHaveCount(0);
    await noCards(shelf);

    // The three concierge questions get no card, and the seller question no button to /sell.
    await noCards(await ask(page, WORDS.en.askShops));
    await noCards(await ask(page, "Any bundles or deals?"));
    const delivery = await ask(page, WORDS.en.askDelivery);
    await noCards(delivery);
    expect(delivery).toMatchObject({ source: "answer", text: expect.stringContaining("checkout") });
    const sell = await ask(page, WORDS.en.askSell);
    expect(sell.actions).not.toContainEqual(expect.objectContaining({ href: "/sell" }));
    await expect(thread(page).getByRole("link", { name: WORDS.en.sell, exact: true }).filter({ visible: true })).toHaveCount(0);

    // Nothing of a marketplace shop was said or shown, in any reply of this conversation.
    const said = (await thread(page).innerText()).toLowerCase();
    for (const name of marketplaceNames) expect(said, `"${name}" in the conversation`).not.toContain(name.toLowerCase());
    await expectNoHorizontalScroll(page);
    expect(await axeViolations(page)).toEqual([]);

    // The concierge switch alone opens no marketplace shop: with the marketplace still closed, the
    // shop search and the bundle search find nothing of a shop shoppers may not see.
    await patchSettings({ ...PHASE_1, neza_marketplace_enabled: true });
    const stillClosed = await ask(page, WORDS.en.askShops);
    for (const shop of [glow, dusk, ...unseen]) expect((stillClosed.shops ?? []).map((s) => s.slug)).not.toContain(shop.slug);
    const noBundle = await ask(page, WORDS.en.askBundles(glow.slug));
    expect((noBundle.bundles ?? []).map((b) => b.name)).not.toContain(bundle.name);
    const after = (await thread(page).innerText()).toLowerCase();
    for (const name of marketplaceNames) expect(after, `"${name}" in the conversation`).not.toContain(name.toLowerCase());
  });

  // ---- 2. Staff knowledge console -----------------------------------------------------------------------

  test("finance and support cannot open Neza knowledge, and their menu does not offer it", async ({ browser }) => {
    for (const role of ["FINANCE", "SUPPORT"] as const) {
      const wide = await staffPage(browser, staff[role], DESKTOP);
      try {
        await wide.page.goto("/staff/neza-knowledge");
        await expect(wide.page.getByText("Your role does not include Neza knowledge.", { exact: true }).filter({ visible: true }), role).toBeVisible();
        await expect(wide.page.getByRole("heading", { name: "Neza knowledge", exact: true }).filter({ visible: true }), role).toHaveCount(0);
        await expect(wide.page.getByRole("button", { name: "New entry", exact: true }).filter({ visible: true }), role).toHaveCount(0);
        const menu = wide.page.getByRole("navigation", { name: "Staff" }).filter({ visible: true });
        await expect(menu.getByRole("link").filter({ visible: true }).first(), role).toBeVisible();
        await expect(menu.getByRole("link", { name: "Neza knowledge", exact: true }).filter({ visible: true }), role).toHaveCount(0);
        // Not in the page at all, hidden or not: the link is left out on the server.
        expect(await wide.page.content(), role).not.toContain('href="/staff/neza-knowledge"');
        // The staff API refuses the role too, whatever the screen shows.
        for (const path of ["/api/v1/staff/neza-knowledge", "/api/v1/staff/neza-knowledge/counters"]) {
          expect((await wide.page.request.get(path)).status(), `${role} ${path}`).toBe(403);
        }
      } finally {
        await wide.context.close();
      }

      const narrow = await staffPage(browser, staff[role], PHONE);
      try {
        await narrow.page.goto("/staff");
        const phoneMenu = narrow.page.getByRole("navigation", { name: "Staff" }).filter({ visible: true });
        await phoneMenu.locator("summary").filter({ visible: true }).click();
        await expect(phoneMenu.getByRole("link").filter({ visible: true }).first(), role).toBeVisible();
        await expect(phoneMenu.getByRole("link", { name: "Neza knowledge", exact: true }).filter({ visible: true }), role).toHaveCount(0);
      } finally {
        await narrow.context.close();
      }
    }
  });

  test("an administrator and operations reach Neza knowledge from the sidebar and from the phone menu", async ({ browser }) => {
    for (const role of ["ADMIN", "OPERATIONS"] as const) {
      const wide = await staffPage(browser, staff[role], DESKTOP);
      try {
        await wide.page.goto("/staff");
        const link = wide.page.getByRole("navigation", { name: "Staff" }).filter({ visible: true }).getByRole("link", { name: "Neza knowledge", exact: true }).filter({ visible: true });
        await expect(link, role).toHaveCount(1);
        await link.click();
        await expect(wide.page).toHaveURL(/\/staff\/neza-knowledge$/);
        await expect(wide.page.getByRole("heading", { level: 1, name: "Neza knowledge", exact: true }).filter({ visible: true }), role).toBeVisible();
        await expect(link, role).toHaveAttribute("aria-current", "page");
        expect((await wide.page.request.get("/api/v1/staff/neza-knowledge")).status(), role).toBe(200);
      } finally {
        await wide.context.close();
      }

      const narrow = await staffPage(browser, staff[role], PHONE);
      try {
        await narrow.page.goto("/staff");
        const phoneMenu = narrow.page.getByRole("navigation", { name: "Staff" }).filter({ visible: true });
        const phoneLink = phoneMenu.getByRole("link", { name: "Neza knowledge", exact: true }).filter({ visible: true });
        // Closed, the phone menu shows no link; the sidebar's copy is in the page but not on screen.
        await expect(phoneLink, role).toHaveCount(0);
        await phoneMenu.locator("summary").filter({ visible: true }).click();
        await expect(phoneLink, role).toHaveCount(1);
        await phoneLink.click();
        await expect(narrow.page).toHaveURL(/\/staff\/neza-knowledge$/);
        await expect(narrow.page.getByRole("heading", { level: 1, name: "Neza knowledge", exact: true }).filter({ visible: true }), role).toBeVisible();
      } finally {
        await narrow.context.close();
      }
    }
  });

  test("the knowledge console keeps the strict style policy and passes WCAG 2.2 AA at 1280px and 360px", async ({ browser }) => {
    for (const viewport of [DESKTOP, PHONE]) {
      const { context, page } = await staffPage(browser, staff.ADMIN, viewport);
      try {
        const errors = consoleErrors(page);
        const at = `${viewport.width}px`;

        // DR-039: one strict style rule, no inline style attribute, no <style> without the nonce, no Turnstile.
        const response = await page.request.get("/staff/neza-knowledge");
        expect(response.status(), at).toBe(200);
        const csp = response.headers()["content-security-policy"] ?? "";
        const style = directive(csp, "style-src");
        expect(style, at).toContain("'nonce-");
        expect(style, at).not.toContain("'unsafe-inline'");
        expect(csp, at).not.toMatch(/style-src-attr|style-src-elem/);
        expect(csp, at).not.toContain("challenges.cloudflare.com");
        const html = await response.text();
        expect(html.match(/<[a-z][^>]*\sstyle="[^"]*"/gi) ?? [], `inline style attributes at ${at}`).toEqual([]);
        expect(html.match(/<style(?![^>]*\snonce=)[^>]*>/gi) ?? [], `<style> elements without a nonce at ${at}`).toEqual([]);
        expect(html, at).not.toContain("challenges.cloudflare.com");

        await page.goto("/staff/neza-knowledge");
        await expect(page.getByRole("heading", { level: 1, name: "Neza knowledge", exact: true }).filter({ visible: true })).toBeVisible();
        expect(await styledElements(page), `elements with a style attribute at ${at}`).toEqual([]);
        await expectNoHorizontalScroll(page);
        expect(await axeViolations(page), `the console at ${at}`).toEqual([]);

        // The same with the entry form open (a dialog), which is where the fields are.
        await page.getByRole("button", { name: "New entry", exact: true }).filter({ visible: true }).click();
        const form = page.getByRole("dialog", { name: "New entry" }).filter({ visible: true });
        await expect(form.getByLabel("Short name").filter({ visible: true })).toBeVisible();
        expect(await styledElements(page), `elements with a style attribute in the form at ${at}`).toEqual([]);
        await expectNoHorizontalScroll(page);
        expect(await axeViolations(page), `the entry form at ${at}`).toEqual([]);
        await form.getByRole("button", { name: "Cancel", exact: true }).filter({ visible: true }).click();
        await expect(form).toHaveCount(0);
        expect(errors, `browser console errors at ${at}`).toEqual([]);
        // The cspGuard fixture fails this test if either page reported a CSP violation.
      } finally {
        await context.close();
      }
    }
  });

  test("an entry reaches Neza only while it is published: draft, published, archived", async ({ browser, page: shopper }) => {
    await patchSettings(PHASE_1);
    const name = `${entry.title} (English)`;
    const { context, page } = await staffPage(browser, staff.ADMIN, DESKTOP);
    try {
      const errors = consoleErrors(page);

      /** The entry's row in the table (wide screens). The phone cards hold the same entry, off screen here. */
      const row = page.getByRole("row").filter({ hasText: entry.title }).filter({ visible: true });
      const status = async () => (await sql<{ status: string }>(`SELECT status FROM commerce.neza_knowledge_entries WHERE slug = $1 AND locale = 'en'`, [entry.slug]))[0]?.status;
      /**
       * Asks the shopper's Neza for the price only this entry publishes. The simulated model always
       * answers "That one costs RWF 1,800."; BeautyBOX's own check lets that through only while the
       * price is published in the language of the conversation.
       */
      const priceCheck = async (lang: Lang = "en") => {
        await shopper.goto("/shop");
        await openChat(shopper, lang);
        return ask(shopper, "price check");
      };
      /**
       * The success notice on the page. The same words are also sent to the workspace's live region
       * for screen readers, which is a second element with the same text.
       */
      const saved = (message: string) => page.getByText(message, { exact: true }).and(page.locator(":not([aria-live])")).filter({ visible: true });
      /** Publish or archive: a confirmation that asks for a reason. */
      const transition = async (action: "Publish" | "Archive", title: string, done: string) => {
        await row.getByRole("button", { name: `${action} ${name}`, exact: true }).filter({ visible: true }).click();
        const confirm = page.getByRole("alertdialog", { name: title }).filter({ visible: true });
        await expect(confirm.getByText(entry.slug, { exact: true }).filter({ visible: true })).toBeVisible();
        // A reason is asked for before anything changes.
        await confirm.getByRole("button", { name: action, exact: true }).filter({ visible: true }).click();
        await expect(confirm.getByText("Give a reason for the change.").filter({ visible: true })).toBeVisible();
        expect(await axeViolations(page), `the "${title}" confirmation`).toEqual([]);
        await confirm.getByLabel("Reason for this change").filter({ visible: true }).fill(`Browser test: ${action.toLowerCase()} the synthetic entry`);
        await confirm.getByRole("button", { name: action, exact: true }).filter({ visible: true }).click();
        await expect(saved(`${done}: ${name}.`)).toBeVisible();
        await expect(confirm).toHaveCount(0);
      };

      // Before the entry exists, Neza cannot confirm the price: the model's answer is replaced.
      const unknown = await priceCheck();
      expect(unknown.source, "RWF 1,800 is published nowhere before this test").toBe("fixed");

      // Create: an English draft with a plain fact (no markup, address or personal detail).
      await page.goto("/staff/neza-knowledge");
      await page.getByRole("button", { name: "New entry", exact: true }).filter({ visible: true }).click();
      const form = page.getByRole("dialog", { name: "New entry" }).filter({ visible: true });
      await expect(form.getByText("Neza does not read a draft. Publish it when the words are ready.").filter({ visible: true })).toBeVisible();
      await expect(form.getByLabel("Language").filter({ visible: true })).toHaveValue("en");
      await form.getByLabel("Short name").filter({ visible: true }).fill(entry.slug);
      await form.getByLabel("Topic").filter({ visible: true }).selectOption("FAQ");
      await form.getByLabel("Title", { exact: true }).filter({ visible: true }).fill(entry.title);
      await form.getByLabel("What Neza may say, in English").filter({ visible: true }).fill(entry.body);
      await form.getByRole("button", { name: "Save draft", exact: true }).filter({ visible: true }).click();
      await expect(saved(`Draft saved: ${name}.`)).toBeVisible();
      await expect(form).toHaveCount(0);
      await expect(row).toHaveCount(1);
      await expect(row.getByText("Draft", { exact: true }).filter({ visible: true })).toBeVisible();
      await expect(row.getByText(entry.body, { exact: true }).filter({ visible: true })).toBeVisible();
      expect(await status()).toBe("DRAFT");
      expect((await priceCheck()).source, "a draft is not read by Neza").toBe("fixed");

      // Publish, with a reason: Neza answers from the entry at once.
      await transition("Publish", "Publish this entry", "Published");
      await expect(row.getByText("Published", { exact: true }).filter({ visible: true })).toBeVisible();
      await expect(row.getByRole("button", { name: `Publish ${name}`, exact: true }).filter({ visible: true })).toHaveCount(0);
      expect(await status()).toBe("PUBLISHED");
      const published = await priceCheck();
      expect(published).toMatchObject({ source: "answer", text: "That one costs RWF 1,800." });
      await expect(replies(shopper).last()).toHaveAttribute("data-source", "answer");
      await expect(replies(shopper).last()).toContainText("That one costs RWF 1,800.");
      // The English entry is not what Neza reads in French: the same answer is still unconfirmed there.
      expect((await priceCheck("fr")).source, "an English entry is not French knowledge").toBe("fixed");

      // Archive, with a reason: Neza stops answering from it at once.
      await transition("Archive", "Archive this entry", "Archived");
      await expect(row.getByText("Archived", { exact: true }).filter({ visible: true })).toBeVisible();
      await expect(row.getByRole("button", { name: `Publish again ${name}`, exact: true }).filter({ visible: true })).toBeVisible();
      await expect(row.getByRole("button", { name: `Edit ${name}`, exact: true }).filter({ visible: true })).toHaveCount(0);
      expect(await status()).toBe("ARCHIVED");
      const archived = await priceCheck();
      expect(archived.source, "an archived entry is not read by Neza").toBe("fixed");
      expect(archived.text).not.toContain("1,800");
      expect(errors, "browser console errors in the knowledge console").toEqual([]);
    } finally {
      await context.close();
    }

    // On a phone the same entry is a stacked card, not a table row.
    const phone = await staffPage(browser, staff.ADMIN, PHONE);
    try {
      await phone.page.goto("/staff/neza-knowledge");
      const card = cardOf(phone.page.getByRole("list", { name: "Neza knowledge entries", exact: true }).filter({ visible: true }), entry.title);
      await expect(card).toHaveCount(1);
      await expect(card.getByRole("heading", { name: entry.title, exact: true }).filter({ visible: true })).toBeVisible();
      await expect(card.getByText("Archived", { exact: true }).filter({ visible: true })).toBeVisible();
      await expect(card.getByText(entry.slug, { exact: true }).filter({ visible: true })).toBeVisible();
      await expect(card.getByRole("button", { name: `Publish again ${name}`, exact: true }).filter({ visible: true })).toBeVisible();
      await expect(phone.page.getByRole("region", { name: "Neza knowledge entries", exact: true }).filter({ visible: true }), "the table stays off a phone").toHaveCount(0);
      await expectInside(card, phone.page.locator("#main").filter({ visible: true }), "the entry card on a phone");
      await expectNoHorizontalScroll(phone.page);
      expect(await axeViolations(phone.page)).toEqual([]);
    } finally {
      await phone.context.close();
    }
  });

  // ---- 3. The concierge switch in Staff settings --------------------------------------------------------

  test("an administrator switches the marketplace concierge on in Staff settings, and it stays on", async ({ browser }) => {
    await patchSettings(PHASE_1);
    const { context, page } = await staffPage(browser, staff.ADMIN, DESKTOP);
    const concierge = page.getByRole("checkbox", { name: /^Let Neza search shops, bundles and Kigali delivery estimates/ }).filter({ visible: true });
    const save = async (on: boolean) => {
      await concierge.setChecked(on);
      await page.getByLabel("Reason for this change").filter({ visible: true }).fill(`Browser test: marketplace concierge ${on ? "on" : "off"}`);
      await page.getByRole("button", { name: "Save new version", exact: true }).filter({ visible: true }).click();
      await expect(page.getByText("Saved as a new settings version.").filter({ visible: true })).toBeVisible();
      await page.reload();
      await expect(page.getByRole("heading", { name: "Settings", exact: true }).filter({ visible: true })).toBeVisible();
      if (on) await expect(concierge).toBeChecked();
      else await expect(concierge).not.toBeChecked();
      expect((await latestSettings()).neza_marketplace_enabled).toBe(on);
      expect((await (await page.request.get("/api/v1/staff/settings")).json()).nezaMarketplaceEnabled).toBe(on);
    };

    try {
      await page.goto("/staff/settings");
      await expect(page.getByRole("heading", { name: "Settings", exact: true }).filter({ visible: true })).toBeVisible();
      await expect(concierge).not.toBeChecked();
      await save(true);
      // The switch changed nothing else: Neza is still on, the marketplace still closed.
      expect(await latestSettings()).toMatchObject({ neza_enabled: true, marketplace_enabled: false, neza_marketplace_enabled: true });
      await save(false);
    } finally {
      try {
        await patchSettings({ neza_marketplace_enabled: false });
      } finally {
        await context.close();
      }
    }
  });

  // ---- 4. Mall concierge flows --------------------------------------------------------------------------

  for (const lang of ["en", "fr"] as const) {
    const w = WORDS[lang];
    const viewport = lang === "en" ? DESKTOP : SMALL_PHONE;

    test(`${lang === "en" ? "in English at 1280px" : "in French at 320px"}, Neza finds shops, a shop's products, bundles and a Kigali delivery estimate`, async ({ page }) => {
      await awayFromKigaliMidnight();
      await patchSettings(CONCIERGE);
      const errors = consoleErrors(page);
      await page.setViewportSize(viewport);
      await page.goto("/shop");
      await openChat(page, lang);

      // Shops: the two a shopper may open, each with its hours and product count. The hidden, the paused and the unapproved shop are not there.
      const found = await ask(page, w.askShops);
      expect(found.shops?.map((s) => s.slug).sort()).toEqual([dusk.slug, glow.slug].sort());
      await expect(replies(page).last()).toContainText(w.saysShops);
      const shops = shopCards(page, lang).last();
      await expect(shops.getByRole("listitem").filter({ visible: true })).toHaveCount(2);
      const open = cardOf(shops, glow.name);
      await expect(open.getByRole("link", { name: glow.name, exact: true }).filter({ visible: true })).toHaveAttribute("href", `/shops/${glow.slug}`);
      await expect(open.getByText(w.open, { exact: true }).filter({ visible: true })).toBeVisible();
      await expect(open.getByText(AREA, { exact: true }).filter({ visible: true })).toBeVisible();
      const count = open.getByText(w.products(2), { exact: true }).filter({ visible: true });
      await expect(count).toBeVisible();
      await expect(count).toHaveCSS("font-variant-numeric", "tabular-nums");
      const shut = cardOf(shops, dusk.name);
      await expect(shut.getByRole("link", { name: dusk.name, exact: true }).filter({ visible: true })).toHaveAttribute("href", `/shops/${dusk.slug}`);
      await expect(shut.getByText(w.closed, { exact: true }).filter({ visible: true })).toBeVisible();
      await expect(shut.getByText(w.products(1), { exact: true }).filter({ visible: true })).toBeVisible();
      const closedShop = found.shops!.find((s) => s.slug === dusk.slug)!;
      expect(closedShop.openNow).toBe(false);
      if (closedShop.nextOpenLabel) await expect(shut).toContainText(closedShop.nextOpenLabel);
      for (const shop of unseen) await expect(thread(page).getByText(shop.name).filter({ visible: true }), `${shop.name} is not offered`).toHaveCount(0);

      // Bundles: what is saved, how many products, whose it is and when it ends, in Kigali time.
      const deals = await ask(page, w.askBundles(glow.slug));
      expect(deals.bundles).toHaveLength(1);
      expect(deals.bundles![0]).toMatchObject({
        name: bundle.name, percentOff: bundle.percentOff, productCount: 2, href: `/shops/${glow.slug}`, shopName: glow.name, shopSlug: glow.slug, endsAt: bundle.endsAt.toISOString(),
      });
      await expect(replies(page).last()).toContainText(w.saysBundles);
      const deal = cardOf(bundleCards(page, lang).last(), bundle.name);
      await expect(deal.getByRole("link", { name: bundle.name, exact: true }).filter({ visible: true })).toHaveAttribute("href", `/shops/${glow.slug}`);
      const saving = deal.getByText(`-${bundle.percentOff}%`).filter({ visible: true });
      await expect(saving).toHaveText(`${w.saving} -${bundle.percentOff}%`);
      await expect(saving).toHaveCSS("font-variant-numeric", "tabular-nums");
      await expect(deal.getByText(w.products(2), { exact: true }).filter({ visible: true })).toBeVisible();
      await expect(deal.getByText(`${w.soldBy} ${glow.name}`, { exact: true }).filter({ visible: true })).toBeVisible();
      const ends = deal.locator("time").filter({ visible: true });
      await expect(ends).toHaveAttribute("datetime", bundle.endsAt.toISOString());
      const endsAt = await kigaliDateTime(page, bundle.endsAt, lang);
      await expect(ends).toHaveText(endsAt);
      await expect(ends).toContainText("18:00");
      await expect(ends).toHaveCSS("font-variant-numeric", "tabular-nums");
      await expect(deal).toContainText(`${w.ends} ${endsAt} (${w.kigaliTime})`);

      // A BeautyBOX bag to Remera: same day, the fee of its distance band, and the 16:30 cutoff.
      const own = await ask(page, w.askDelivery);
      expect(own.deliveryEstimate).toMatchObject({ window: "SAME_DAY", cutoffKigali: "16:30", bandLabel: "0-2 km", feeRwf: 1500, extraStopFeeRwf: null, shopCount: 1, href: "/help/delivery-returns" });
      await expect(replies(page).last()).toContainText(w.saysFee);
      const estimate = estimates(page, lang).last();
      await expect(estimate.getByText(w.sameDay, { exact: true }).filter({ visible: true })).toBeVisible();
      const fee = estimate.getByText(w.rwf).filter({ visible: true });
      await expect(fee).toBeVisible();
      await expect(fee).toHaveCSS("font-variant-numeric", "tabular-nums");
      await expect(estimate).toContainText(w.fee);
      await expect(estimate).toContainText("0-2 km");
      const cutoff = estimate.getByText("16:30", { exact: true }).filter({ visible: true });
      await expect(cutoff).toBeVisible();
      await expect(cutoff).toHaveCSS("font-variant-numeric", "tabular-nums");
      await expect(estimate).toContainText(w.cutoff);
      await expect(estimate).toContainText(`16:30 (${w.kigaliTime})`);
      await expect(estimate.getByRole("link", { name: w.details, exact: true }).filter({ visible: true })).toHaveAttribute("href", "/help/delivery-returns");

      // A bag from a marketplace shop that is shut today: the next morning, and no fee before checkout.
      const theirs = await ask(page, lang === "en" ? `Can you deliver to Remera from shop:${dusk.slug}?` : `Pouvez-vous livrer à Remera depuis boutique:${dusk.slug} ?`);
      expect(theirs.deliveryEstimate).toMatchObject({ window: "NEXT_MORNING", cutoffKigali: "16:30", bandLabel: null, feeRwf: null, shopCount: 1 });
      await expect(replies(page).last()).toContainText(lang === "en" ? "Your exact delivery fee is shown at checkout before you pay." : "Vos frais de livraison exacts s'affichent au paiement, avant de payer.");
      const later = estimates(page, lang).last();
      await expect(later.getByText(w.nextMorning, { exact: true }).filter({ visible: true })).toBeVisible();
      await expect(later.getByText(w.feeUnknown, { exact: true }).filter({ visible: true })).toBeVisible();
      await expect(later).not.toContainText("RWF");
      await expect(later.getByText("16:30", { exact: true }).filter({ visible: true })).toBeVisible();

      // With cards of every kind in the conversation: nothing scrolls sideways and WCAG 2.2 AA holds.
      await expectNoHorizontalScroll(page);
      expect(await overflowOf(thread(page)), "sideways overflow of the conversation").toBeLessThanOrEqual(1);
      expect(await axeViolations(page)).toEqual([]);

      // A shop's products say who sells them; the shop's name closes the chat and opens the shop.
      const shelf = await ask(page, w.askProduct(glow.slug));
      expect(shelf.products.map((p) => [p.title, p.seller]).sort()).toEqual(
        glow.products.map((p) => [p.title, { name: glow.name, slug: glow.slug, isFirstParty: false }]).sort(),
      );
      const product = thread(page).getByRole("listitem").filter({ hasText: glow.products[0]!.title }).filter({ visible: true });
      await expect(product.getByText(`${w.soldBy} ${glow.name}`, { exact: true }).filter({ visible: true })).toBeVisible();
      const seller = product.getByRole("link", { name: glow.name, exact: true }).filter({ visible: true });
      await expect(seller).toHaveAttribute("href", `/shops/${glow.slug}`);
      await expectNoHorizontalScroll(page);
      expect(await axeViolations(page)).toEqual([]);
      await seller.click();
      await expect(page).toHaveURL(new RegExp(`/shops/${glow.slug}$`));
      await expect(panel(page)).toHaveCount(0);
      await expect(page.locator("#main").filter({ visible: true })).toContainText(glow.name);
      await expect(page.locator("#main").filter({ visible: true })).toContainText(glow.products[0]!.title);
      expect(errors, "browser console errors").toEqual([]);
    });
  }

  test("a seller question gets BeautyBOX's own answer and a button to /sell, in English and French, and staff see it counted", async ({ browser, page }) => {
    await patchSettings(CONCIERGE);
    const before = { en: await sellingQuestions("en"), fr: await sellingQuestions("fr") };
    // What Staff → Neza knowledge counted for each of its ranges before the two questions below.
    const RANGES = [7, 14, 90, 30] as const;
    const counted = {} as Record<(typeof RANGES)[number], number>;
    for (const range of RANGES) counted[range] = (await sellingQuestions("en", range)) + (await sellingQuestions("fr", range));

    for (const lang of ["en", "fr"] as const) {
      const w = WORDS[lang];
      await page.goto("/shop");
      await openChat(page, lang);
      const reply = await ask(page, w.askSell);
      expect(reply).toMatchObject({ source: "fixed", products: [], actions: [{ kind: "link", href: "/sell", label: w.sell }] });
      expect(reply.text).toMatch(w.sellAnswer);
      await expect(replies(page).last()).toHaveAttribute("data-source", "fixed");
      await expect(replies(page).last()).toContainText(reply.text);
      const button = thread(page).getByRole("link", { name: w.sell, exact: true }).filter({ visible: true });
      await expect(button).toHaveAttribute("href", "/sell");
      expect(await axeViolations(page)).toEqual([]);
      // One question, one count, in the language it was asked in.
      expect(await sellingQuestions(lang)).toBe(before[lang] + 1);
      if (lang === "fr") {
        await button.click();
        await expect(page).toHaveURL(/\/sell$/);
        await expect(panel(page)).toHaveCount(0);
      }
    }
    expect(await sellingQuestions("en"), "the French question is not counted as an English one").toBe(before.en + 1);

    // Staff → Neza knowledge shows the total of each range, as aligned figures, on a desktop and on a phone.
    const total = (range: (typeof RANGES)[number]) => String(counted[range] + 2);
    for (const viewport of [DESKTOP, PHONE]) {
      const desk = await staffPage(browser, staff.ADMIN, viewport);
      try {
        await desk.page.goto("/staff/neza-knowledge");
        const counters = desk.page.getByRole("region", { name: "What shoppers asked" }).filter({ visible: true });
        const selling = counters.getByText("Questions about selling", { exact: true }).filter({ visible: true }).locator("xpath=following-sibling::dd").filter({ visible: true });
        const days = counters.getByRole("group", { name: "Days to count" }).filter({ visible: true });
        await expect(days.getByRole("button", { name: "30 days", exact: true }).filter({ visible: true })).toHaveAttribute("aria-pressed", "true");
        await expect(selling).toHaveText(total(30));
        const totals = counters.locator("dl").filter({ visible: true });
        for (const range of RANGES) {
          const choice = days.getByRole("button", { name: `${range} days`, exact: true }).filter({ visible: true });
          // Each range is fetched. While it loads, the buttons are disabled and the totals are marked
          // busy and drawn faded, still holding the last range's figures: nothing is read, and no
          // contrast is measured below, before the answer is on the page.
          const loaded = desk.page.waitForResponse(
            (r) => r.url().includes("/api/v1/staff/neza-knowledge/counters") && r.request().method() === "GET" && r.status() === 200,
          );
          await choice.click();
          await loaded;
          await expect(choice, `${range} days at ${viewport.width}px`).toBeEnabled();
          await expect(totals, `${range} days at ${viewport.width}px`).not.toHaveAttribute("aria-busy", "true");
          await expect(choice).toHaveAttribute("aria-pressed", "true");
          await expect(days.getByRole("button", { pressed: true }).filter({ visible: true })).toHaveCount(1);
          await expect(selling, `${range} days at ${viewport.width}px`).toHaveText(total(range));
          await expect(selling).toHaveCSS("font-variant-numeric", "tabular-nums");
        }
        await expect(counters.getByText("Counts only: no message or shopper is recorded.", { exact: false }).filter({ visible: true })).toBeVisible();
        await expectNoHorizontalScroll(desk.page);
        expect(await overflowOf(counters), `sideways overflow of the counters at ${viewport.width}px`).toBeLessThanOrEqual(1);
        // The last range has loaded (see the loop): the totals are at full strength when they are scanned.
        expect(await axeViolations(desk.page), `the counters at ${viewport.width}px`).toEqual([]);
      } finally {
        await desk.context.close();
      }
    }
  });

  test("the chat with every kind of card fits and passes WCAG 2.2 AA from 320px to 1440px, and in a 1440px window at 200% zoom", async ({ browser }) => {
    // Six pages, well inside four minutes together. A page that would start from 23:54 to 00:01 in
    // Kigali first waits for 00:02 (see awayFromKigaliMidnight), which adds its own wait, eight
    // minutes at most and once in a run, to this limit.
    test.setTimeout(240_000);
    await patchSettings(CONCIERGE);
    const sweep: { lang: Lang; viewport: { width: number; height: number }; zoom?: number }[] = [
      { lang: "en", viewport: SMALL_PHONE },
      { lang: "fr", viewport: SMALL_PHONE },
      { lang: "fr", viewport: PHONE },
      { lang: "en", viewport: DESKTOP },
      { lang: "fr", viewport: WIDE },
      // A 1440px window at 200% zoom: half as many CSS pixels, each drawn twice as large.
      { lang: "fr", viewport: { width: WIDE.width / 2, height: WIDE.height / 2 }, zoom: 2 },
    ];
    for (const { lang, viewport, zoom = 1 } of sweep) {
      const w = WORDS[lang];
      const at = `${lang} at ${viewport.width * zoom}px${zoom === 1 ? "" : ` and ${zoom * 100}% zoom`}`;
      // Before every page, not once for the six: each one asks which shops are open now.
      await awayFromKigaliMidnight();
      const { context, page } = await shopperPage(browser, viewport, zoom);
      try {
        const errors = consoleErrors(page);
        await page.goto("/shop");
        await openChat(page, lang);
        await ask(page, w.askShops);
        await ask(page, w.askBundles(glow.slug));
        await ask(page, w.askDelivery);
        await ask(page, w.askProduct(glow.slug));

        const pills = [
          { pill: cardOf(shopCards(page, lang), glow.name).getByText(w.open, { exact: true }).filter({ visible: true }), card: cardOf(shopCards(page, lang), glow.name) },
          { pill: cardOf(shopCards(page, lang), dusk.name).getByText(w.closed, { exact: true }).filter({ visible: true }), card: cardOf(shopCards(page, lang), dusk.name) },
          { pill: cardOf(bundleCards(page, lang), bundle.name).getByText(`-${bundle.percentOff}%`).filter({ visible: true }), card: cardOf(bundleCards(page, lang), bundle.name) },
          { pill: estimates(page, lang).getByText(w.sameDay, { exact: true }).filter({ visible: true }), card: estimates(page, lang) },
        ];
        for (const [index, { pill, card }] of pills.entries()) {
          await pill.scrollIntoViewIfNeeded();
          await expect(pill, `pill ${index} ${at}`).toBeVisible();
          await expectInside(pill, card, `pill ${index} in its card, ${at}`);
          await expectInside(card, thread(page), `card ${index} in the conversation, ${at}`);
          expect(await overflowOf(pill), `sideways overflow inside pill ${index}, ${at}`).toBeLessThanOrEqual(1);
        }
        const product = thread(page).getByRole("listitem").filter({ hasText: glow.products[0]!.title }).filter({ visible: true });
        await expectInside(product, thread(page), `the product card in the conversation, ${at}`);
        expect(await overflowOf(thread(page)), `sideways overflow of the conversation, ${at}`).toBeLessThanOrEqual(1);
        await expectInside(panel(page), page.locator("body").filter({ visible: true }), `the chat on the page, ${at}`);
        await expectNoHorizontalScroll(page);
        expect(await axeViolations(page), at).toEqual([]);
        expect(errors, `browser console errors, ${at}`).toEqual([]);
      } finally {
        await context.close();
      }
    }
  });

  test("at 200% zoom on a 320px phone, the French cards wrap their labels and nothing runs past a card's edge", async ({ browser }) => {
    await awayFromKigaliMidnight();
    await patchSettings(CONCIERGE);
    // A browser at 200% zoom lays the page out in half as many CSS pixels and draws each one twice
    // as large: a 320px-wide phone becomes a 160px-wide page at two device pixels each. Nothing is
    // injected into the page, so the strict style policy is the one under test here too.
    //
    // 160 CSS pixels is half the narrowest width WCAG 2.2 asks a page to reflow at (320, criterion
    // 1.4.10), and the chat's own header and toolbar do not fit there. This test is therefore only
    // about the shop, bundle and delivery cards inside the conversation: at the narrowest width a
    // card can get, a label wraps inside its pill and no pill, name, time or amount is wider than
    // its card. Whole-page fit and WCAG 2.2 AA are checked from 320px up in the test above.
    const lang = "fr";
    const w = WORDS[lang];
    // The chat is opened and switched to French at 320 CSS pixels, where its toolbar fits, and only
    // then is the page narrowed to 160: at 160 the "Français" choice sits at the chat's right edge.
    const { context, page } = await shopperPage(browser, SMALL_PHONE, 2);
    try {
      await page.goto("/shop");
      await openChat(page, lang);
      await page.setViewportSize({ width: 160, height: 320 });
      await expect.poll(() => page.evaluate(() => window.innerWidth), "the page is 160 CSS pixels wide").toBe(160);
      await expect(panel(page)).toBeVisible();
      await ask(page, w.askShops);
      await ask(page, w.askBundles(glow.slug));
      await ask(page, w.askDelivery);

      const shop = cardOf(shopCards(page, lang), glow.name);
      const shut = cardOf(shopCards(page, lang), dusk.name);
      const deal = cardOf(bundleCards(page, lang), bundle.name);
      const estimate = estimates(page, lang);
      const pills = [
        { pill: shop.getByText(w.open, { exact: true }).filter({ visible: true }), card: shop, what: "Ouvert" },
        { pill: shut.getByText(w.closed, { exact: true }).filter({ visible: true }), card: shut, what: "Fermé" },
        { pill: deal.getByText(`-${bundle.percentOff}%`).filter({ visible: true }), card: deal, what: "the saving" },
        { pill: estimate.getByText(w.sameDay, { exact: true }).filter({ visible: true }), card: estimate, what: "Livraison le jour même" },
      ];
      for (const { pill, card, what } of pills) {
        await pill.scrollIntoViewIfNeeded();
        await expect(pill, what).toBeVisible();
        await expectInside(pill, card, `the "${what}" pill in its card at 200%`);
        await expectInside(card, thread(page), `the card of "${what}" in the conversation at 200%`);
        expect(await overflowOf(pill), `sideways overflow inside the "${what}" pill at 200%`).toBeLessThanOrEqual(1);
        expect(await overflowOf(card), `sideways overflow of the card of "${what}" at 200%`).toBeLessThanOrEqual(1);
      }
      // The longest label no longer fits on one line here: it wraps inside its pill instead of widening the card.
      const longest = pills[3]!.pill;
      const lines = await longest.evaluate((el) => {
        const tops = new Set<number>();
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const range = document.createRange();
          range.selectNodeContents(node);
          for (const rect of range.getClientRects()) tops.add(Math.round(rect.top));
        }
        return tops.size;
      });
      expect(lines, 'lines of "Livraison le jour même" at 200%').toBeGreaterThan(1);
      // Long shop and bundle names wrap too: every link and fact stays inside its card.
      for (const [inner, card, what] of [
        [shop.getByRole("link", { name: glow.name, exact: true }).filter({ visible: true }), shop, "the shop's name"],
        [deal.getByRole("link", { name: bundle.name, exact: true }).filter({ visible: true }), deal, "the bundle's name"],
        [deal.locator("time").filter({ visible: true }), deal, "the bundle's end time"],
        [estimate.getByText(w.rwf).filter({ visible: true }), estimate, "the delivery fee"],
        [estimate.getByRole("link", { name: w.details, exact: true }).filter({ visible: true }), estimate, "the delivery details link"],
      ] as const) {
        await expectInside(inner, card, `${what} at 200%`);
      }
      expect(await overflowOf(thread(page)), "sideways overflow of the conversation at 200%").toBeLessThanOrEqual(1);
    } finally {
      await context.close();
    }
  });

  // ---- 5. Shop pages in the shopper app, offline --------------------------------------------------------

  test("the shopper app keeps the shop list and a shop it has seen for offline use, and drops a shop that is gone", async ({ page, context }) => {
    await patchSettings({ marketplace_enabled: true, pwa_browse: true, neza_enabled: false, neza_marketplace_enabled: false });
    await page.setViewportSize(PHONE);

    type Fetched = { status: number; cache: string | null; offlineAt: string | null; body: Record<string, unknown> | null } | null;
    /** GET from the page, through its service worker. Null when the request failed (offline, nothing saved). */
    const get = (path: string): Promise<Fetched> =>
      page.evaluate(async (url) => {
        try {
          const response = await fetch(url, { cache: "no-store" });
          return {
            status: response.status,
            cache: response.headers.get("Cache-Control"),
            offlineAt: response.headers.get("X-BeautyBOX-Offline"),
            body: await response.json().catch(() => null),
          };
        } catch {
          return null;
        }
      }, path);
    const slugsOf = (list: Fetched) => ((list?.body?.items ?? []) as { slug: string }[]).map((s) => s.slug);
    const shopPath = `/api/v1/shops/${glow.slug}`;

    try {
      // The storefront registers the worker and hands it the "browse offline" setting.
      await page.goto("/shop");
      await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), undefined, { timeout: 15_000 });
      await expect
        .poll(() =>
          page.evaluate(async () => {
            // Never open the database before the app has made it: an open without a version
            // would create "beautybox-shop" at version 1 with no stores, and the app's own
            // open at version 1 would then never run the upgrade that makes them.
            const dbs = await indexedDB.databases();
            if (!dbs.some((d) => d.name === "beautybox-shop" && (d.version ?? 0) >= 1)) return false;
            const db = await new Promise<IDBDatabase>((resolve, reject) => {
              const req = indexedDB.open("beautybox-shop");
              req.onsuccess = () => resolve(req.result);
              req.onerror = () => reject(req.error);
            });
            try {
              if (!db.objectStoreNames.contains("policy")) return false;
              const saved = db.transaction("policy").objectStore("policy").get("shop");
              return await new Promise<boolean>((resolve) => {
                saved.onsuccess = () => resolve(saved.result?.pwaBrowse === true);
                saved.onerror = () => resolve(false);
              });
            } finally {
              db.close();
            }
          }),
        )
        .toBe(true);

      // Online: both answers are public and name only shops a shopper may see.
      const list = await get("/api/v1/shops");
      expect(list).toMatchObject({ status: 200, offlineAt: null });
      expect(list!.cache).toMatch(/\bpublic\b/);
      expect(slugsOf(list)).toEqual(expect.arrayContaining([glow.slug, dusk.slug]));
      for (const shop of unseen) expect(slugsOf(list), `${shop.name} is not listed`).not.toContain(shop.slug);
      const one = await get(shopPath);
      expect(one).toMatchObject({ status: 200, offlineAt: null, body: { status: "OPEN", shop: { slug: glow.slug, name: glow.name } } });
      expect(one!.cache).toMatch(/\bpublic\b/);

      // Offline: the same two answers come back from this device, marked with when they were saved.
      await context.setOffline(true);
      const savedList = await get("/api/v1/shops");
      expect(savedList?.status).toBe(200);
      expect(Number(savedList!.offlineAt), "the saved list says when it was saved").toBeGreaterThan(0);
      expect(savedList!.cache).toBe("no-store");
      expect(slugsOf(savedList)).toEqual(slugsOf(list));
      const savedOne = await get(shopPath);
      expect(savedOne).toMatchObject({ status: 200, body: { status: "OPEN", shop: { slug: glow.slug, name: glow.name } } });
      expect(Number(savedOne!.offlineAt), "the saved shop says when it was saved").toBeGreaterThan(0);
      // A shop this device never opened, shops no shopper may see, and an address with a query are not served offline.
      for (const path of [`/api/v1/shops/${dusk.slug}`, ...[veil, wait].map((shop) => `/api/v1/shops/${shop.slug}`), "/api/v1/shops?page=2"]) {
        expect(await get(path), `${path} offline`).toBeNull();
      }
      await context.setOffline(false);

      // Online again: an address nobody has is a plain 404, not a saved answer.
      const nobody = await get("/api/v1/shops/nonexistent-shop-check");
      expect(nobody).toMatchObject({ status: 404, offlineAt: null });
      for (const shop of [veil, wait]) expect((await get(`/api/v1/shops/${shop.slug}`))?.status, `${shop.name} answers like an address nobody has`).toBe(404);
      // A shop its owner paused says so, and nothing more.
      expect(await get(`/api/v1/shops/${rest.slug}`)).toMatchObject({ status: 200, body: { status: "PAUSED", slug: rest.slug } });

      // Staff hide the shop: its address answers 404, and every saved copy that names it goes.
      await sql(`UPDATE commerce.sellers SET visible_to_shoppers = false WHERE id = $1`, [glow.id]);
      const gone = await get(shopPath);
      expect(gone).toMatchObject({ status: 404, offlineAt: null });
      await context.setOffline(true);
      expect(await get(shopPath), "the hidden shop's saved page").toBeNull();
      expect(await get("/api/v1/shops"), "the saved list that named the hidden shop").toBeNull();
      await context.setOffline(false);
      expect(slugsOf(await get("/api/v1/shops")), "the hidden shop is no longer listed").not.toContain(glow.slug);
    } finally {
      await context.setOffline(false);
      await sql(`UPDATE commerce.sellers SET visible_to_shoppers = true WHERE id = $1`, [glow.id]);
      await patchSettings({ pwa_browse: false, marketplace_enabled: false });
    }
  });
});
