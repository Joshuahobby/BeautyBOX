import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import pg from "pg";
import { expect, test, type Browser, type Page } from "./fixtures";
import { addSimpleToCart, adminHeader, appOrigin, axeViolations, expectNoHorizontalScroll, pay } from "./helpers";

// Phase 2 M3b-2 (Wave C): the marketplace screens end to end, in a real browser against the local
// TEST database.
//
// What is real and what is simulated: every page, API call, CSP header and database rule is the
// production build's own. The shops, their products, the shopper and the staff are synthetic rows
// written straight into the local TEST database; payments go to the fake MoMo provider and e-mail to
// the fake sender. Nothing here reaches pawaPay, an SMS gateway or a hosted database.
//
// Isolation: the marketplace switch, the same-day cutoff, the shop limit and Neza are settings
// versions that this file writes and puts back after every test, and every shop made here is hidden
// again, so the specs that run after this one see the Phase 1 shop exactly as the seed left it.
test.describe.configure({ mode: "serial" });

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
  "marketplace_enabled", "same_day_cutoff_kigali", "shop_closing_buffer_minutes", "max_vendors_per_order",
  "trusted_payout_hold_hours", "new_vendor_payout_hold_hours",
  "neza_enabled", "neza_profile", "neza_currency", "neza_allowance_micros",
] as const;
type SettingsPatch = Partial<Record<(typeof SETTINGS_KEYS)[number], unknown>>;

/** Writes a new settings version that copies the latest one and changes only the given columns. */
async function patchSettings(patch: SettingsPatch) {
  await sql(
    `INSERT INTO commerce.settings_versions
     SELECT (jsonb_populate_record(NULL::commerce.settings_versions, to_jsonb(s) || jsonb_build_object(
       'id', gen_random_uuid(), 'version', s.version + 1, 'created_at', now(), 'reason', 'M3b-2 browser test') || $1::jsonb)).*
     FROM commerce.settings_versions s ORDER BY s.version DESC LIMIT 1`,
    [JSON.stringify(patch)],
  );
}

/** The marketplace open, with the latest cutoff and the shortest closing buffer the settings allow. */
const OPEN_BEFORE_CUTOFF: SettingsPatch = { marketplace_enabled: true, same_day_cutoff_kigali: "23:59", shop_closing_buffer_minutes: 15 };
const NEZA_ON: SettingsPatch = { neza_enabled: true, neza_profile: "synthetic-v1", neza_currency: "USD", neza_allowance_micros: 1_000_000 };

let baseline: SettingsPatch = {};
/** Staff this file switched off for the solo-admin payout approval; switched back on after each test. */
let parkedStaff: string[] = [];

test.beforeAll(async () => {
  const [row] = await sql(`SELECT ${SETTINGS_KEYS.join(", ")} FROM commerce.settings_versions ORDER BY version DESC LIMIT 1`);
  // The seeded shop has the marketplace closed; never "restore" it to open, whatever was found.
  baseline = { ...row, marketplace_enabled: false };
});

test.afterEach(async () => {
  await patchSettings(baseline);
  await sql(`UPDATE commerce.sellers SET visible_to_shoppers = false WHERE slug LIKE 'e2e-m3b2-%'`);
  if (parkedStaff.length > 0) {
    await sql(`UPDATE commerce.staff_members SET is_active = true WHERE id = ANY($1::uuid[])`, [parkedStaff]);
    parkedStaff = [];
  }
});

// ---- Synthetic shops ----------------------------------------------------------------------------------

const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
/** Minutes since midnight and the weekday key in Kigali (UTC+2, no daylight saving). */
function kigaliNow() {
  const shifted = new Date(Date.now() + 2 * 3600_000);
  return { minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(), day: DAY_KEYS[shifted.getUTCDay()]! };
}

/** Open all day, every day; with `closedToday`, shut today and tomorrow (5 open days so parseHours accepts it, safe across midnight). */
function weekHours(closedToday = false) {
  const open = { opens: "00:00", closes: "23:59" };
  const week: Record<string, unknown> = { timezone: "Africa/Kigali" };
  const todayIdx = DAY_KEYS.indexOf(kigaliNow().day);
  const closed = closedToday ? new Set([DAY_KEYS[todayIdx]!, DAY_KEYS[(todayIdx + 1) % 7]!]) : new Set<string>();
  for (const day of DAY_KEYS) week[day] = closed.has(day) ? null : open;
  return week;
}

/**
 * The running server reads the real clock, so the cutoff checks set the cutoff itself: "00:00" for
 * "after cutoff" and "23:59" for "before cutoff", with shops open 00:00 to 23:59. That holds at
 * any minute except around Kigali midnight (23:58 to 00:01). A run that hits that window waits
 * for 00:02 (at most 4 minutes), with the test's time limit extended by the wait.
 */
async function awayFromKigaliMidnight() {
  const waitMinutes = () => {
    const { minutes } = kigaliNow();
    return minutes < 2 ? 2 - minutes : minutes >= 23 * 60 + 58 ? 24 * 60 + 2 - minutes : 0;
  };
  const wait = waitMinutes();
  if (wait === 0) return;
  test.setTimeout(test.info().timeout + (wait + 1) * 60_000);
  while (waitMinutes() > 0) await new Promise((resolve) => setTimeout(resolve, 15_000));
}

/** The server's own field format (AES-256-GCM, "v1.<iv>.<ciphertext>.<tag>"), so staff can read the destination. */
function sealField(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(env.DATA_ENCRYPTION_KEY!, "base64"), iv);
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), ciphertext.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".");
}

type Shop = {
  id: string;
  name: string;
  slug: string;
  authUserId: string;
  locationId: string;
  productSlug: string;
  productTitle: string;
  priceRwf: number;
  bio: string;
  contactEmail: string;
  payoutSealed: string;
};

const rwf = (amount: number) => `RWF ${amount.toLocaleString("en-US")}`;

/**
 * An approved marketplace shop with one published product in stock at its own pickup point, a seller
 * who can sign in, and a payout account that is old enough to pay to but not yet verified by staff.
 */
async function makeShop(label: string, opts: { visible?: boolean; paused?: boolean; priceRwf?: number } = {}): Promise<Shop> {
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const id = randomUUID();
  const authUserId = randomUUID();
  const name = `${label} ${tag}`;
  const slug = `e2e-m3b2-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${tag.toLowerCase()}`;
  const priceRwf = opts.priceRwf ?? 12_000;
  const bio = `${name} sells synthetic test goods from Kimironko.`;
  const contactEmail = `shop-${tag.toLowerCase()}@example.test`;
  const payoutSealed = sealField("+250788000" + String(100 + Math.floor(Math.random() * 900)));
  await sql(
    `INSERT INTO commerce.sellers (id, name, is_active, type, status, slug, visible_to_shoppers, is_paused, neighborhood, bio, contact_email,
       payout_method, payout_destination_encrypted, payout_destination_masked, payout_account_holder_name, payout_account_updated_at)
     VALUES ($1, $2, true, 'THIRD_PARTY', 'APPROVED', $3, $4, $5, 'Kimironko', $6, $7,
       'MTN_MOMO_RWA', $8, '•••• ••• 042', 'Synthetic Holder', now() - interval '3 days')`,
    [id, name, slug, opts.visible ?? true, opts.paused ?? false, bio, contactEmail, payoutSealed],
  );
  await sql(`INSERT INTO commerce.seller_memberships (seller_id, auth_user_id, email, display_name) VALUES ($1, $2, $3, 'Synthetic seller')`, [
    id, authUserId, `${authUserId}@example.test`,
  ]);
  const [location] = await sql<{ id: string }>(
    `INSERT INTO commerce.dispatch_locations (seller_id, label, address_text, lat, lng, hours, parcel_rules, is_active, approval_state, data_origin)
     VALUES ($1, 'Shop counter', 'KG 11 Ave, Kimironko (synthetic)', -1.945, 30.065, $2::jsonb, '{}', true, 'APPROVED', 'SYNTHETIC_DEMO') RETURNING id`,
    [id, JSON.stringify(weekHours())],
  );
  const productSlug = `e2e-m3b2-balm-${tag.toLowerCase()}`;
  const productTitle = `Shea Balm ${tag}`;
  const [product] = await sql<{ id: string }>(
    `INSERT INTO commerce.products (seller_id, category_id, slug, brand, title, description, data_origin, moderation_state, publish_state, published_at, content_reviewed_at)
     SELECT $1, c.id, $2, 'Synthetic Goods', $3, 'A synthetic test balm. Not a real product.', 'SYNTHETIC_DEMO', 'APPROVED', 'PUBLISHED', now(), now()
     FROM commerce.categories c WHERE c.slug = 'makeup' RETURNING id`,
    [id, productSlug, productTitle],
  );
  const [variant] = await sql<{ id: string }>(
    `INSERT INTO commerce.variants (product_id, sku, attributes, price_rwf, parcel_class, sort_order) VALUES ($1, $2, '{}', $3, 'STANDARD', 0) RETURNING id`,
    [product!.id, `E2E-${tag}`, priceRwf],
  );
  const [lot] = await sql<{ id: string }>(
    `INSERT INTO commerce.inventory_lots (variant_id, location_id, ownership, is_vendor_managed, batch_reference, quantity_on_hand, review_state, data_origin)
     VALUES ($1, $2, 'OWNED', true, $3, 40, 'VERIFIED', 'SYNTHETIC_DEMO') RETURNING id`,
    [variant!.id, location!.id, `E2E-${tag}`],
  );
  await sql(
    `INSERT INTO commerce.inventory_movements (lot_id, type, on_hand_delta, reserved_delta, committed_delta, reason, actor_type)
     VALUES ($1, 'RECEIPT', 40, 0, 0, 'Synthetic test stock', 'SYSTEM')`,
    [lot!.id],
  );
  return { id, name, slug, authUserId, locationId: location!.id, productSlug, productTitle, priceRwf, bio, contactEmail, payoutSealed };
}

// ---- People ---------------------------------------------------------------------------------------------

const DESKTOP = { width: 1300, height: 900 };
const PHONE = { width: 360, height: 780 };

async function sellerPage(browser: Browser, shop: Shop, viewport = PHONE) {
  const context = await browser.newContext({ baseURL: appOrigin(), reducedMotion: "reduce", viewport });
  await context.addCookies([{ name: "bb_test_vendor", value: `${shop.authUserId}:aal1`, url: appOrigin(), httpOnly: true, sameSite: "Lax" }]);
  return { context, page: await context.newPage() };
}

async function staffPage(browser: Browser, header: string, viewport = DESKTOP) {
  const context = await browser.newContext({ baseURL: appOrigin(), reducedMotion: "reduce", viewport, extraHTTPHeaders: { "x-test-staff": header } });
  return { context, page: await context.newPage() };
}

/** One confirmed staff action: open it, fill it, confirm it, and wait for the dialog to close. */
async function staffAction(page: Page, trigger: string, confirm: string, fill?: (dialog: ReturnType<Page["getByRole"]>) => Promise<void>, alert = false) {
  const button = page.getByRole("button", { name: trigger, exact: true }).filter({ visible: true });
  await expect(button, `staff action "${trigger}"`).toBeVisible();
  await button.click();
  const dialog = page.getByRole(alert ? "alertdialog" : "dialog").filter({ visible: true });
  await expect(dialog).toBeVisible();
  if (fill) await fill(dialog);
  await dialog.getByRole("button", { name: confirm, exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

// ---- The shopper's checkout ---------------------------------------------------------------------------

const RECIPIENT = { name: "Demo Recipient", phone: "0788 555 111", email: "buyer@example.com" };

async function fillDetails(page: Page, email: string | null) {
  await expect(page.getByRole("heading", { name: "Your details" }).filter({ visible: true })).toBeVisible();
  await page.getByLabel("Recipient name").filter({ visible: true }).fill(RECIPIENT.name);
  await page.getByLabel("Delivery phone").filter({ visible: true }).fill(RECIPIENT.phone);
  if (email !== null) await page.getByLabel("E-mail address").filter({ visible: true }).fill(email);
  await page.getByRole("button", { name: "Continue to delivery" }).filter({ visible: true }).click();
}

async function pinKimironko(page: Page) {
  await page.getByLabel(/Search for a place/).filter({ visible: true }).fill("Kimironko");
  await page.getByRole("button", { name: /Kimironko/ }).filter({ visible: true }).first().click();
  await expect(page.getByRole("status").filter({ hasText: "Pin set to" }).filter({ visible: true })).toBeVisible();
}

/** Buys one item from each given shop as a guest and returns the paid order. */
async function buyFromShops(page: Page, shops: Shop[]): Promise<{ orderId: string; url: string }> {
  for (const shop of shops) await addSimpleToCart(page, shop.productSlug);
  await page.goto("/cart");
  await page.getByRole("button", { name: "Continue to checkout" }).filter({ visible: true }).click();
  await fillDetails(page, RECIPIENT.email);
  await pinKimironko(page);
  await page.getByRole("button", { name: "Continue to payment" }).filter({ visible: true }).click();
  await expect(page.getByRole("heading", { name: "Review and pay" }).filter({ visible: true })).toBeVisible();
  await pay(page, "+250788123000");
  await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/, { timeout: 90_000 });
  await expect(page.getByRole("heading", { name: "Your order is confirmed" }).filter({ visible: true })).toBeVisible();
  const url = page.url();
  return { orderId: url.slice(url.lastIndexOf("/") + 1), url };
}

/** The shop's part of an order: its id and the reference the seller and the shopper see. */
async function sliceOf(orderId: string, shop: Shop) {
  const [slice] = await sql<{ id: string; reference: string; subtotal_rwf: string }>(
    `SELECT id, reference, subtotal_rwf FROM commerce.vendor_orders WHERE order_id = $1 AND seller_id = $2`,
    [orderId, shop.id],
  );
  expect(slice, `${shop.name} has a part of order ${orderId}`).toBeTruthy();
  return { id: slice!.id, reference: slice!.reference, subtotalRwf: Number(slice!.subtotal_rwf) };
}

/** The seller accepts the order and marks it ready, on the focused order screen. */
async function acceptAndMarkReady(page: Page, vendorOrderId: string) {
  await page.goto(`/vendor/orders/${vendorOrderId}`);
  await page.getByRole("button", { name: "Accept order", exact: true }).filter({ visible: true }).click();
  await expect(page.getByText("Order accepted. Pack the items, then mark the order ready.").filter({ visible: true })).toBeVisible();
  await page.getByRole("button", { name: "Mark ready for rider", exact: true }).filter({ visible: true }).click();
  await expect(page.getByText("Order marked ready. Ask the rider for their pickup code before you hand over the bag.").filter({ visible: true })).toBeVisible();
}

/** Every "pickupCode" in the dispatch brief, by the name of the shop it belongs to. */
function codesByShop(brief: unknown, names: string[]): Map<string, string> {
  const found = new Map<string, string>();
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(walk);
    const record = node as Record<string, unknown>;
    const code = record.pickupCode as { spaced?: unknown } | null | undefined;
    const name = Object.values(record).find((value): value is string => typeof value === "string" && names.includes(value));
    if (name && code && typeof code.spaced === "string") found.set(name, code.spaced.replace(/\s/g, ""));
    Object.values(record).forEach(walk);
  };
  walk(brief);
  return found;
}

// ---- a. The off switch -------------------------------------------------------------------------------

test("off switch: with the marketplace closed the shop is the Phase 1 shop", async ({ page }) => {
  test.setTimeout(240_000);
  // An approved, visible shop with stock exists, and still nothing of it may show.
  const shop = await makeShop("Kigali Glow");
  await page.setViewportSize(DESKTOP);

  await page.goto("/shops");
  await expect(page.getByRole("heading", { level: 1, name: "Marketplace shops coming soon" }).filter({ visible: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Shop all products" }).filter({ visible: true })).toBeVisible();
  await expect(page.getByText(shop.name)).toHaveCount(0);

  expect((await page.goto(`/shops/${shop.slug}`))?.status(), "a shop page while the marketplace is closed").toBe(404);
  expect((await page.goto(`/products/${shop.productSlug}`))?.status(), "a marketplace product while the marketplace is closed").toBe(404);
  const [firstParty] = await sql<{ slug: string }>(
    `SELECT slug FROM commerce.sellers WHERE type = 'FIRST_PARTY' AND slug IS NOT NULL LIMIT 1`,
  );
  const firstPartySlug = firstParty?.slug ?? "beautybox-official";
  expect((await page.goto(`/shops/${firstPartySlug}`))?.status(), "a first-party shop page while the marketplace is closed").toBe(404);

  // The category row is there, without "Shops".
  await page.goto("/");
  const categoryRow = page.locator("nav").filter({ hasText: "Made in Rwanda" }).filter({ visible: true }).first();
  await expect(categoryRow).toBeVisible();
  await expect(categoryRow.getByText("Shops", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Shops", exact: true }).filter({ visible: true })).toHaveCount(0);

  // Product cards and the product page say nothing about a seller.
  await page.goto("/shop?category=makeup");
  await expect(page.getByRole("heading", { level: 1 }).filter({ visible: true })).toBeVisible();
  await expect(page.getByRole("link", { name: /./ }).filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByText(/Sold by/)).toHaveCount(0);
  await expect(page.getByText(shop.productTitle)).toHaveCount(0);
  await page.goto(`/shop?q=${encodeURIComponent(shop.productTitle)}`);
  await expect(page.getByText(/Sold by/)).toHaveCount(0);

  await addSimpleToCart(page, "pure-zen-cleanser");
  await expect(page.getByText(/Sold by/)).toHaveCount(0);

  // The cart is one plain list: no shop groups, no "save for later", no cutoff banner.
  await page.goto("/cart");
  await expect(page.getByRole("button", { name: "Continue to checkout" }).filter({ visible: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /Save shop for later/ })).toHaveCount(0);
  await expect(page.getByText(/Kigali cutoff/)).toHaveCount(0);

  // Checkout keeps the recipient's e-mail optional, and the order goes through without one.
  await page.getByRole("button", { name: "Continue to checkout" }).filter({ visible: true }).click();
  await expect(page.getByRole("heading", { name: "Your details" }).filter({ visible: true })).toBeVisible();
  await expect(page.getByText("Add email for order updates (optional)").filter({ visible: true })).toBeVisible();
  await expect(page.getByText(/Required for marketplace orders/)).toHaveCount(0);
  await fillDetails(page, null);
  await pinKimironko(page);
  await expect(page.getByText(/shop pickups/)).toHaveCount(0);
  await page.getByRole("button", { name: "Continue to payment" }).filter({ visible: true }).click();
  await expect(page.getByRole("heading", { name: "Review and pay" }).filter({ visible: true })).toBeVisible();
  await expect(page.getByText(/Sold by/)).toHaveCount(0);
  await pay(page, "+250788123000");
  await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/, { timeout: 90_000 });
  await expect(page.getByRole("heading", { name: "Your order is confirmed" }).filter({ visible: true })).toBeVisible();
});

// ---- b. Shops, product cards and the cart ----------------------------------------------------------

test("shoppers browse shops, see who sells a product, and manage a bag from several shops", async ({ page }) => {
  test.setTimeout(420_000);
  await awayFromKigaliMidnight();
  const [glow, naturals, resting, unlisted, third, fourth, fifth] = await Promise.all([
    makeShop("Kigali Glow"),
    makeShop("Nyamirambo Naturals"),
    makeShop("Resting Rose", { paused: true }),
    makeShop("Unlisted Lily", { visible: false }),
    makeShop("Remera Roots"),
    makeShop("Gisozi Glam"),
    makeShop("Kacyiru Care"),
  ]);
  await patchSettings(OPEN_BEFORE_CUTOFF);
  await page.setViewportSize(DESKTOP);

  // The directory, reached from the header.
  await page.goto("/");
  await page.getByRole("link", { name: "Shops", exact: true }).filter({ visible: true }).first().click();
  await expect(page).toHaveURL(/\/shops$/);
  await expect(page.getByRole("heading", { level: 1, name: "Shops on BeautyBOX" }).filter({ visible: true })).toBeVisible();
  const directory = page.getByRole("list", { name: "Shops on BeautyBOX" }).filter({ visible: true });
  await expect(directory.getByRole("link", { name: glow.name }).filter({ visible: true }).first()).toBeVisible();
  await expect(directory.getByRole("link", { name: naturals.name }).filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByText(unlisted.name)).toHaveCount(0);

  // An open shop's page.
  await directory.getByRole("link", { name: glow.name }).filter({ visible: true }).first().click();
  await expect(page).toHaveURL(new RegExp(`/shops/${glow.slug}$`));
  await expect(page.getByRole("heading", { level: 1, name: glow.name }).filter({ visible: true })).toBeVisible();
  await expect(page.getByText("Kimironko, Kigali").filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByText(glow.bio).filter({ visible: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: `Products from ${glow.name}` }).filter({ visible: true })).toBeVisible();
  await expect(page.getByRole("link", { name: new RegExp(glow.productTitle) }).filter({ visible: true }).first()).toBeVisible();

  // A paused shop keeps a warm page and gives nothing else away.
  expect((await page.goto(`/shops/${resting.slug}`))?.status()).toBe(200);
  await expect(page.getByRole("heading", { level: 1, name: `${resting.name} is taking a short break` }).filter({ visible: true })).toBeVisible();
  await expect(page.getByText(/This shop is not taking orders right now/).filter({ visible: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Browse all shops" }).filter({ visible: true })).toBeVisible();
  await expect(page.getByText(resting.bio)).toHaveCount(0);
  await expect(page.getByText(resting.contactEmail)).toHaveCount(0);
  await expect(page.getByText(resting.productTitle)).toHaveCount(0);
  await expect(page.getByText("Kimironko, Kigali")).toHaveCount(0);
  expect((await page.goto(`/products/${resting.productSlug}`))?.status(), "a paused shop's product").toBe(404);

  // A shop staff have not shown to shoppers does not exist for them.
  expect((await page.goto(`/shops/${unlisted.slug}`))?.status()).toBe(404);

  // "Sold by" on the product card and the product page.
  await page.goto(`/shop?q=${encodeURIComponent(glow.productTitle)}`);
  await expect(page.getByText(`Sold by ${glow.name}`).filter({ visible: true }).first()).toBeVisible();
  await page.goto(`/products/${glow.productSlug}`);
  const soldBy = page.getByText(`Sold by ${glow.name}`).filter({ visible: true }).first();
  await expect(soldBy).toBeVisible();
  await expect(soldBy.getByRole("link", { name: glow.name })).toHaveAttribute("href", `/shops/${glow.slug}`);
  await page.goto("/products/pure-zen-cleanser");
  await expect(page.getByRole("button", { name: "Add to cart", exact: true }).filter({ visible: true })).toBeVisible();
  await expect(page.getByText(/Sold by/)).toHaveCount(0);

  // A bag from two shops and BeautyBOX: one group per shop.
  await addSimpleToCart(page, glow.productSlug);
  await addSimpleToCart(page, naturals.productSlug);
  await addSimpleToCart(page, "pure-zen-cleanser");
  await page.goto("/cart");
  for (const shop of [glow, naturals]) {
    await expect(page.getByRole("heading", { level: 2, name: shop.name }).filter({ visible: true })).toBeVisible();
    await expect(page.getByRole("list", { name: `Items from ${shop.name}` }).filter({ visible: true }).getByText(shop.productTitle).first()).toBeVisible();
  }
  await expect(page.getByRole("list", { name: `Items from ${glow.name}` }).getByText(naturals.productTitle)).toHaveCount(0);

  // Before a delivery place is known, the cart asks for one.
  await expect(page.getByText("Choose where in Kigali we deliver to see your delivery fee before checkout.").filter({ visible: true })).toBeVisible();
  await page.getByRole("button", { name: "Choose Kigali location" }).filter({ visible: true }).click();
  await expect(page.getByRole("dialog").filter({ visible: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog").filter({ visible: true })).toHaveCount(0);

  // Before the cutoff, with every shop open: no banner at all.
  await expect(page.getByText(/Kigali cutoff/)).toHaveCount(0);
  await expect(page.getByText(/is closed now/)).toHaveCount(0);

  // A closed shop says so in its own words, and that is not the cutoff banner.
  await sql(`UPDATE commerce.dispatch_locations SET hours = $2::jsonb WHERE id = $1`, [naturals.locationId, JSON.stringify(weekHours(true))]);
  await page.reload();
  await expect(page.getByText(`${naturals.name} is closed now, so this order waits until it opens.`, { exact: false }).filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByText(/Kigali cutoff/)).toHaveCount(0);

  // After the cutoff the banner is about the time of day, and the closed-shop note steps aside.
  await patchSettings({ same_day_cutoff_kigali: "00:00" });
  await page.reload();
  await expect(page.getByText(/After 00:00 Kigali cutoff/).filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByText(/arrives tomorrow morning/).filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByText(/is closed now/)).toHaveCount(0);
  await sql(`UPDATE commerce.dispatch_locations SET hours = $2::jsonb WHERE id = $1`, [naturals.locationId, JSON.stringify(weekHours())]);
  await patchSettings({ same_day_cutoff_kigali: "23:59" });
  await page.reload();
  await expect(page.getByText(/Kigali cutoff/)).toHaveCount(0);

  // Save a whole shop for later, then bring it back.
  const saved = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/v1/cart/save-shop" && response.request().method() === "POST");
  await page.getByRole("button", { name: `Save shop for later: ${naturals.name}` }).filter({ visible: true }).click();
  expect((await saved).ok(), "POST /api/v1/cart/save-shop").toBe(true);
  await expect(page.getByText(`${naturals.name} saved for later (1 item).`).filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: naturals.name })).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 2, name: glow.name }).filter({ visible: true })).toBeVisible();
  await page.getByRole("button", { name: "Move back to cart" }).filter({ visible: true }).click();
  await expect(page.getByRole("heading", { level: 2, name: naturals.name }).filter({ visible: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Move back to cart" })).toHaveCount(0);

  // The fifth shop: the item is added, and a dialog names the shops and points to the cart.
  await addSimpleToCart(page, third.productSlug);
  await addSimpleToCart(page, fourth.productSlug);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await page.goto(`/products/${fifth.productSlug}`);
  await page.getByRole("button", { name: "Add to cart", exact: true }).filter({ visible: true }).click();
  const limit = page.getByRole("alertdialog", { name: "Too many shops for one delivery" }).filter({ visible: true });
  await expect(limit).toBeVisible();
  await expect(limit.getByText("Shops in your bag now:")).toBeVisible();
  for (const shop of [glow, naturals, third, fourth, fifth]) await expect(limit.getByText(shop.name, { exact: true })).toBeVisible();
  await limit.getByRole("link", { name: "Review your cart" }).click();
  await expect(page).toHaveURL(/\/cart$/);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(page.getByText("Too many shops for one delivery").filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue to checkout", exact: true }).filter({ visible: true })).toHaveCount(0);
  // Recovery: one shop saved for later and the bag can be checked out again.
  await page.getByRole("button", { name: `Save shop for later: ${fifth.name}` }).filter({ visible: true }).click();
  await expect(page.getByText(`${fifth.name} saved for later (1 item).`).filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByText("Too many shops for one delivery")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Continue to checkout", exact: true }).filter({ visible: true })).toBeEnabled();
});

// ---- b. Checkout, the seller, dispatch and the payout -----------------------------------------------

test("a two-shop order: required e-mail, one delivery fee, seller pickup codes, trip dispatch and a paid payout", async ({ page, browser }) => {
  test.setTimeout(600_000);
  await awayFromKigaliMidnight();
  const glow = await makeShop("Kigali Glow", { priceRwf: 20_000 });
  const naturals = await makeShop("Nyamirambo Naturals", { priceRwf: 30_000 });
  // No payout hold in this run: the ledger is append-only, so an earning cannot be aged afterwards,
  // and the server reads the real clock. With a zero hold the earning is payable once delivery is confirmed.
  await patchSettings({ ...OPEN_BEFORE_CUTOFF, trusted_payout_hold_hours: 0, new_vendor_payout_hold_hours: 0 });

  // --- Shopper: checkout ---
  await page.setViewportSize(PHONE);
  await addSimpleToCart(page, glow.productSlug);
  await addSimpleToCart(page, naturals.productSlug);
  await page.goto("/cart");
  await page.getByRole("button", { name: "Continue to checkout" }).filter({ visible: true }).click();
  const details = page.getByRole("heading", { name: "Your details" }).filter({ visible: true });
  await expect(details).toBeVisible();
  // The e-mail is a plain required field here, not an optional extra.
  await expect(page.getByText("Add email for order updates (optional)")).toHaveCount(0);
  await expect(page.getByText("Required for marketplace orders so we can send your receipt and private tracking link.").filter({ visible: true })).toBeVisible();
  await fillDetails(page, null);
  await expect(page.getByText("Enter your e-mail address. We send your receipt and private tracking link there.").filter({ visible: true }).first()).toBeVisible();
  await expect(details).toBeVisible();
  await fillDetails(page, "not-an-email");
  await expect(page.getByText("Enter a valid e-mail address, such as name@example.com.").filter({ visible: true }).first()).toBeVisible();
  await expect(details).toBeVisible();
  // An address the browser's light check lets through and the server refuses: the shopper is taken
  // back to step 1 with the field marked, not left on the delivery step with a dead button.
  await fillDetails(page, "buyer@example.c");
  await pinKimironko(page);
  await page.getByRole("button", { name: "Continue to payment" }).filter({ visible: true }).click();
  await expect(details).toBeVisible();
  await expect(page.getByText(/Enter a valid e-mail address/).filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByRole("heading", { name: "Review and pay" })).toHaveCount(0);
  await fillDetails(page, RECIPIENT.email);
  await expect(page.getByLabel(/Search for a place/).filter({ visible: true })).toBeVisible();
  if ((await page.getByRole("status").filter({ hasText: "Pin set to" }).filter({ visible: true }).count()) === 0) await pinKimironko(page);

  await page.getByRole("button", { name: "Continue to payment" }).filter({ visible: true }).click();
  await expect(page.getByRole("heading", { name: "Review and pay" }).filter({ visible: true })).toBeVisible();
  // One delivery fee for two shop pickups.
  await expect(page.getByText("One delivery fee, 2 shop pickups").filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByText("BeautyBOX covers extra shop pickups").filter({ visible: true }).first()).toBeVisible();
  const legs = page.getByText("One delivery fee, 2 shop pickups").filter({ visible: true }).first().locator("xpath=following-sibling::ul[1]");
  await expect(legs.getByRole("listitem")).toHaveCount(2);
  for (const shop of [glow, naturals]) {
    await expect(legs.getByText(shop.name).first()).toBeVisible();
    await expect(page.getByText(`Sold by ${shop.name}`).filter({ visible: true }).first()).toBeVisible();
  }
  await expectNoHorizontalScroll(page);
  const payLabel = (await page.getByRole("button", { name: /^Pay RWF/ }).filter({ visible: true }).textContent()) ?? "";
  const totalRwf = Number(payLabel.replace(/\D/g, ""));
  // The total is the two items plus exactly one delivery fee (a second fee would be at least RWF 1,000 more).
  const feeRwf = totalRwf - glow.priceRwf - naturals.priceRwf;
  expect(feeRwf, "one delivery fee on top of the items").toBeGreaterThan(0);

  await pay(page, "+250788123000");
  await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/, { timeout: 90_000 });
  await expect(page.getByRole("heading", { name: "Your order is confirmed" }).filter({ visible: true })).toBeVisible();
  const orderId = page.url().slice(page.url().lastIndexOf("/") + 1);
  const [order] = await sql<{ reference: string; delivery_rwf: string; total_rwf: string; products_rwf: string }>(
    `SELECT reference, delivery_rwf, total_rwf, products_rwf FROM commerce.orders WHERE id = $1`,
    [orderId],
  );
  expect(Number(order!.total_rwf)).toBe(totalRwf);
  expect(Number(order!.products_rwf)).toBe(glow.priceRwf + naturals.priceRwf);
  expect(Number(order!.delivery_rwf), "the shopper pays one delivery fee").toBe(feeRwf);
  const glowSlice = await sliceOf(orderId, glow);
  const naturalsSlice = await sliceOf(orderId, naturals);

  // --- Seller (360px phone): the list, then the focused order screen ---
  const seller = await sellerPage(browser, glow);
  await seller.page.goto("/vendor/orders");
  await expect(seller.page.getByRole("heading", { level: 1, name: "Orders" }).filter({ visible: true })).toBeVisible();
  await expect(seller.page.getByRole("link", { name: /^Money/ }).filter({ visible: true })).toHaveCount(1);
  await seller.page.getByRole("list", { name: "Your orders" }).getByRole("link", { name: new RegExp(glowSlice.reference) }).filter({ visible: true }).first().click();
  await expect(seller.page).toHaveURL(new RegExp(`/vendor/orders/${glowSlice.id}$`));
  await expect(seller.page.getByRole("heading", { level: 1, name: `Order ${glowSlice.reference}` }).filter({ visible: true })).toBeVisible();
  // Focused screen: the five-tab bar is gone and a back bar takes its place.
  await expect(seller.page.getByRole("link", { name: "Back to orders" }).filter({ visible: true })).toBeVisible();
  await expect(seller.page.getByRole("link", { name: /^Money/ }).filter({ visible: true })).toHaveCount(0);
  await expect(seller.page.getByRole("link", { name: /^Home/ }).filter({ visible: true })).toHaveCount(0);
  // The seller sees the goods, never the shopper.
  await expect(seller.page.getByText(glow.productTitle).filter({ visible: true }).first()).toBeVisible();
  await expect(seller.page.getByText(RECIPIENT.name)).toHaveCount(0);
  await acceptAndMarkReady(seller.page, glowSlice.id);
  const codeField = seller.page.locator("#pickup-code").filter({ visible: true });
  await expect(codeField).toBeVisible();
  const codeFontPx = await codeField.evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
  expect(codeFontPx, "pickup code digits at 360px").toBeGreaterThanOrEqual(36);
  await expectNoHorizontalScroll(seller.page);

  const otherSeller = await sellerPage(browser, naturals);
  await acceptAndMarkReady(otherSeller.page, naturalsSlice.id);

  // --- Staff: the order page carries no pickup code until the brief is asked for ---
  const admin = await adminHeader();
  const staff = await staffPage(browser, admin);
  const firstHtml = await (await staff.context.request.get(`/staff/orders/${orderId}`)).text();
  expect(firstHtml).toContain(order!.reference);
  expect(firstHtml, "the page as first sent holds no pickup code").not.toContain("Rider pickup code");
  await staff.page.goto(`/staff/orders/${orderId}`);
  await expect(staff.page.getByRole("heading", { name: `Order ${order!.reference}` }).filter({ visible: true })).toBeVisible();
  await expect(staff.page.getByRole("img", { name: /Rider pickup code/ })).toHaveCount(0);

  // Trip-scoped dispatch: once the order is being prepared, the rider is assigned to trip 1, not to
  // "the order" (the order-level rider steps are not offered on a marketplace order).
  await staffAction(staff.page, "Start preparation", "Start preparation");
  await expect(staff.page.getByRole("button", { name: "Assign rider for trip 1", exact: true }).filter({ visible: true })).toBeVisible();
  await expect(staff.page.getByRole("button", { name: "Assign rider", exact: true })).toHaveCount(0);
  await staffAction(staff.page, "Assign rider for trip 1", "Assign rider", async (dialog) => {
    await dialog.getByLabel("Rider reference").fill("RIDER-E2E-1");
  });
  await expect(staff.page.getByRole("button", { name: "Change rider for trip 1", exact: true }).filter({ visible: true })).toBeVisible();
  // No handover while a shop's bag is uncollected.
  await expect(staff.page.getByRole("button", { name: "Record handover for trip 1", exact: true })).toHaveCount(0);
  await expect(staff.page.getByText("Confirm every shop pickup on this trip before the handover.").filter({ visible: true }).first()).toBeVisible();

  const briefResponse = staff.page.waitForResponse((response) => new URL(response.url()).pathname.endsWith(`/staff/orders/${orderId}/dispatch-brief`));
  await staff.page.getByRole("button", { name: "Load dispatch brief", exact: true }).filter({ visible: true }).click();
  const codes = codesByShop(await (await briefResponse).json(), [glow.name, naturals.name]);
  expect([...codes.keys()].sort()).toEqual([glow.name, naturals.name].sort());
  const shown = staff.page.getByRole("img", { name: /^Rider pickup code: \d, \d, \d, \d$/ }).filter({ visible: true });
  await expect(shown).toHaveCount(2);
  for (const code of codes.values()) {
    expect(code).toMatch(/^\d{4}$/);
    // Read out digit by digit, and shown spaced out.
    await expect(staff.page.getByRole("img", { name: `Rider pickup code: ${code.split("").join(", ")}`, exact: true }).filter({ visible: true })).toBeVisible();
    expect(firstHtml).not.toContain(code.split("").join("  "));
    expect(firstHtml).not.toContain(code.split("").join(", "));
  }

  // --- Seller: a wrong code is refused, the rider's real code is accepted ---
  const realCode = codes.get(glow.name)!;
  const wrongCode = String((Number(realCode) + 1) % 10_000).padStart(4, "0");
  await seller.page.reload();
  await codeField.fill(wrongCode);
  await seller.page.getByRole("button", { name: "Confirm rider pickup", exact: true }).filter({ visible: true }).click();
  await expect(seller.page.locator("#pickup-code-error").filter({ visible: true })).toContainText("That code is not right.");
  await expect(seller.page.getByText("Pickup confirmed. The rider has the sealed bag.")).toHaveCount(0);
  await expect(seller.page.locator("#pickup-code-tries").filter({ visible: true })).toHaveText("4 tries left");
  await codeField.fill(realCode);
  await seller.page.getByRole("button", { name: "Confirm rider pickup", exact: true }).filter({ visible: true }).click();
  await expect(seller.page.getByText("Pickup confirmed. The rider has the sealed bag.").filter({ visible: true })).toBeVisible();
  await otherSeller.page.reload();
  await otherSeller.page.locator("#pickup-code").filter({ visible: true }).fill(codes.get(naturals.name)!);
  await otherSeller.page.getByRole("button", { name: "Confirm rider pickup", exact: true }).filter({ visible: true }).click();
  await expect(otherSeller.page.getByText("Pickup confirmed. The rider has the sealed bag.").filter({ visible: true })).toBeVisible();
  await otherSeller.context.close();

  // --- Staff: handover and delivery of trip 1 ---
  await staff.page.reload();
  await staffAction(staff.page, "Record handover for trip 1", "Confirm handover");
  await expect(staff.page.getByRole("button", { name: "Confirm delivery of trip 1", exact: true }).filter({ visible: true })).toBeVisible();
  await staffAction(staff.page, "Confirm delivery of trip 1", "Confirm delivery");
  await expect(staff.page.getByRole("button", { name: "Confirm delivery of trip 1", exact: true })).toHaveCount(0);
  await expect.poll(async () => (await sql<{ state: string }>(`SELECT state FROM commerce.vendor_orders WHERE id = $1`, [glowSlice.id]))[0]?.state).toBe("DELIVERED");

  // --- Finance: verify the destination, then reserve, approve and record the payout ---
  // Delivery posted the shop's earning to the ledger (the item price less BeautyBOX's commission).
  await expect.poll(async () => (await sql(`SELECT 1 FROM commerce.vendor_ledger_entries WHERE seller_id = $1 AND type = 'EARNING'`, [glow.id])).length).toBe(1);
  const [earning] = await sql<{ amount_rwf: string; payable: boolean }>(
    `SELECT amount_rwf, available_at <= now() AS payable FROM commerce.vendor_ledger_entries WHERE seller_id = $1 AND type = 'EARNING'`,
    [glow.id],
  );
  expect(earning!.payable, "with a zero hold the earning is payable at once").toBe(true);
  const earnedRwf = Number(earning!.amount_rwf);
  expect(earnedRwf).toBeGreaterThan(0);
  expect(earnedRwf).toBeLessThanOrEqual(glow.priceRwf);
  const named = `${rwf(earnedRwf)} to ${glow.name}`;

  await staff.page.goto(`/staff/vendors/${glow.id}`);
  await expect(staff.page.getByRole("heading", { level: 1, name: glow.name }).filter({ visible: true })).toBeVisible();
  await expect(staff.page.getByText("Not verified yet").filter({ visible: true }).first()).toBeVisible();
  await staffAction(
    staff.page,
    "Verify payout destination",
    "Verify destination",
    async (dialog) => {
      await expect(dialog.getByText(/•••• ••• 042/)).toBeVisible();
      await dialog.getByLabel("How you confirmed it").fill("Called the shop on the number on file and read the last digits back.");
    },
    true,
  );
  await expect(staff.page.getByText(/^Verified /).filter({ visible: true }).first()).toBeVisible();
  await expect(staff.page.getByRole("button", { name: "Verify payout destination", exact: true })).toHaveCount(0);

  // One finance approver in this run: every other payout approver in the local test database is parked.
  const adminAuthId = admin.split(":")[0]!;
  parkedStaff = (
    await sql<{ id: string }>(
      `UPDATE commerce.staff_members SET is_active = false WHERE is_active AND role IN ('ADMIN', 'FINANCE') AND auth_user_id <> $1 RETURNING id`,
      [adminAuthId],
    )
  ).map((row) => row.id);
  await staff.page.goto("/staff/finance");
  await staffAction(staff.page, `Reserve payout for ${glow.name}`, "Reserve payout");
  // Approving and recording a payout cannot be undone, so both ask in an alert dialog.
  await staffAction(
    staff.page,
    `Approve payout of ${named}`,
    "Approve payout",
    async (dialog) => {
      await dialog.getByLabel("Why you are approving your own payout").fill("Only finance approver on shift for the pilot payout run.");
    },
    true,
  );
  const transfer = `MOMO-E2E-${glow.slug.slice(-6).toUpperCase()}`;
  await staffAction(
    staff.page,
    `Record outcome of the payout of ${named}`,
    "Record outcome",
    async (dialog) => {
      await dialog.getByLabel("What happened").selectOption("PAID");
      await dialog.getByLabel("Transfer reference").fill(transfer);
      await dialog.getByLabel("Note").fill("Sent from the business mobile money account.");
    },
    true,
  );
  await expect.poll(async () => (await sql<{ state: string }>(`SELECT state FROM commerce.vendor_payouts WHERE seller_id = $1`, [glow.id]))[0]?.state).toBe("PAID");
  // Finance screens show the masked destination only.
  expect(await staff.page.content()).not.toContain(glow.payoutSealed);
  await staff.context.close();

  // --- Seller: the payout on the Money tab, with nothing of the shopper and nothing encrypted ---
  await seller.page.goto("/vendor/money");
  await expect(seller.page.getByRole("heading", { level: 1, name: "Money" }).filter({ visible: true })).toBeVisible();
  const payouts = seller.page.locator("section").filter({ has: seller.page.getByRole("heading", { name: "Payouts", exact: true }) }).filter({ visible: true });
  await expect(payouts.getByText("Paid", { exact: true }).filter({ visible: true })).toBeVisible();
  await expect(payouts.getByText(new RegExp(transfer)).filter({ visible: true })).toBeVisible();
  await expect(payouts.getByText(rwf(earnedRwf), { exact: false }).filter({ visible: true }).first()).toBeVisible();
  await expect(seller.page.getByText("Verified by BeautyBOX").filter({ visible: true })).toBeVisible();
  const moneyHtml = await seller.page.content();
  const moneyText = await seller.page.locator("body").innerText();
  for (const secret of [RECIPIENT.name, RECIPIENT.phone, "788555111", "0788555111", RECIPIENT.email, "Kimironko Market"]) {
    expect(moneyHtml, `the Money page says nothing of the shopper (${secret})`).not.toContain(secret);
    expect(moneyText).not.toContain(secret);
  }
  expect(moneyHtml, "no encrypted payout destination in the page").not.toContain(glow.payoutSealed);
  expect(moneyHtml).not.toMatch(/v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}/);
  await expectNoHorizontalScroll(seller.page);
  await seller.context.close();
});

// ---- b. Pilot visibility --------------------------------------------------------------------------------

test("an admin shows an approved shop to shoppers and hides it again", async ({ page, browser }) => {
  test.setTimeout(240_000);
  await awayFromKigaliMidnight();
  const shop = await makeShop("Unlisted Lily", { visible: false });
  await patchSettings(OPEN_BEFORE_CUTOFF);
  expect((await page.goto(`/shops/${shop.slug}`))?.status()).toBe(404);

  const staff = await staffPage(browser, await adminHeader());
  await staff.page.goto(`/staff/vendors/${shop.id}`);
  const visibility = staff.page.locator("dt", { hasText: "Visible to shoppers" }).locator("xpath=following-sibling::dd[1]").filter({ visible: true });
  await expect(visibility).toHaveText("Off");
  await staffAction(staff.page, "Show shop to shoppers", "Show shop", async (dialog) => {
    await dialog.getByLabel("Reason").fill("Joined the pilot after the shop visit.");
  });
  await expect(visibility).toHaveText("On");

  expect((await page.goto(`/shops/${shop.slug}`))?.status()).toBe(200);
  await expect(page.getByRole("heading", { level: 1, name: shop.name }).filter({ visible: true })).toBeVisible();
  await page.goto("/shops");
  await expect(page.getByRole("link", { name: shop.name }).filter({ visible: true }).first()).toBeVisible();

  await staffAction(staff.page, "Hide shop from shoppers", "Hide shop", async (dialog) => {
    await dialog.getByLabel("Reason").fill("Shop asked to leave the pilot.");
  });
  await expect(visibility).toHaveText("Off");
  expect((await page.goto(`/shops/${shop.slug}`))?.status()).toBe(404);
  expect((await page.goto(`/products/${shop.productSlug}`))?.status()).toBe(404);
  await staff.context.close();
});

// ---- c. Item Out of Stock and the shopper's choice (F1) ---------------------------------------------

for (const path of [
  { answer: "DELIVER_REMAINING", button: "Deliver remaining items", outcome: "You chose to have your remaining items delivered." },
  { answer: "CANCEL_REST", button: "Cancel rest of order", outcome: "You cancelled the rest of this order. We are refunding the remaining items." },
] as const) {
  test(`Item Out of Stock: the seller cancels their items and the shopper chooses ${path.answer}`, async ({ page, browser }) => {
    test.setTimeout(420_000);
    await awayFromKigaliMidnight();
    const glow = await makeShop("Kigali Glow", { priceRwf: 20_000 });
    const naturals = await makeShop("Nyamirambo Naturals", { priceRwf: 30_000 });
    await patchSettings(OPEN_BEFORE_CUTOFF);
    const { orderId, url } = await buyFromShops(page, [glow, naturals]);
    const slice = await sliceOf(orderId, naturals);
    expect(slice.subtotalRwf).toBe(naturals.priceRwf);

    // The seller's focused order screen at 360px: the destructive step sits well clear of the main one.
    const seller = await sellerPage(browser, naturals);
    await seller.page.goto(`/vendor/orders/${slice.id}`);
    const primary = seller.page.getByRole("button", { name: "Accept order", exact: true }).filter({ visible: true });
    const outOfStock = seller.page.getByRole("button", { name: "Item Out of Stock", exact: true }).filter({ visible: true });
    await expect(primary).toBeVisible();
    await expect(outOfStock).toBeVisible();
    const primaryBox = (await primary.boundingBox())!;
    const outOfStockBox = (await outOfStock.boundingBox())!;
    expect(outOfStockBox.y - (primaryBox.y + primaryBox.height), "gap between the main button and Item Out of Stock, in CSS px").toBeGreaterThanOrEqual(24);

    // The confirmation names the exact shop order and the money.
    await outOfStock.click();
    const confirm = seller.page.getByRole("alertdialog", { name: `Cancel order ${slice.reference}?` }).filter({ visible: true });
    await expect(confirm).toBeVisible();
    await expect(confirm.getByText(`The shopper will be refunded ${rwf(slice.subtotalRwf)} for your items. This cannot be undone.`)).toBeVisible();
    expect(await axeViolations(seller.page)).toEqual([]);
    await confirm.getByRole("button", { name: "Keep order", exact: true }).click();
    await expect(confirm).toHaveCount(0);
    await expect.poll(async () => (await sql<{ state: string }>(`SELECT state FROM commerce.vendor_orders WHERE id = $1`, [slice.id]))[0]?.state).toBe("PAID_PENDING_ACCEPT");
    await outOfStock.click();
    await confirm.getByRole("button", { name: "Cancel my items", exact: true }).click();
    await expect(seller.page.getByText("Order cancelled. The shopper will be refunded for your items.").filter({ visible: true })).toBeVisible();
    await seller.context.close();
    await expect.poll(async () => (await sql<{ s: string }>(`SELECT shopper_choice_state AS s FROM commerce.orders WHERE id = $1`, [orderId]))[0]?.s).toBe("PENDING");

    // More than half the order is gone, so the shopper is asked what to do with the rest.
    await page.goto(url);
    await expect(page.getByText("Choose what happens to the rest of your order").filter({ visible: true }).first()).toBeVisible();
    expect(await axeViolations(page)).toEqual([]);
    await page.getByRole("button", { name: path.button, exact: true }).filter({ visible: true }).click();
    if (path.answer === "CANCEL_REST") {
      const sure = page.getByRole("alertdialog", { name: "Cancel the rest of this order?" }).filter({ visible: true });
      await expect(sure).toBeVisible();
      await sure.getByRole("button", { name: "Cancel rest of order", exact: true }).click();
    }
    await expect(page.getByText(path.outcome).filter({ visible: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Deliver remaining items", exact: true })).toHaveCount(0);
    const [after] = await sql<{ s: string }>(`SELECT shopper_choice_state AS s FROM commerce.orders WHERE id = $1`, [orderId]);
    expect(after!.s).toBe(path.answer);
    const [kept] = await sql<{ state: string }>(`SELECT state FROM commerce.vendor_orders WHERE order_id = $1 AND seller_id = $2`, [orderId, glow.id]);
    if (path.answer === "CANCEL_REST") expect(kept!.state).toBe("CANCELLED_BEFORE_PICKUP");
    else expect(kept!.state).not.toBe("CANCELLED_BEFORE_PICKUP");
  });
}

// ---- d. Layout, CSP, console and accessibility ------------------------------------------------------

/** Each axe violation as one readable line: the rule and the elements it names. */
function violationSummary(violations: Awaited<ReturnType<typeof axeViolations>>): string[] {
  return violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(" ")).join(" | ")}`);
}

test("the category row still fits on one line once \"Shops\" is added, from 1024px to 1440px", async ({ page }) => {
  await awayFromKigaliMidnight();
  await makeShop("Kigali Glow");
  await patchSettings(OPEN_BEFORE_CUTOFF);
  for (const width of [1024, 1100, 1200, 1299, 1300, 1319, 1320, 1339, 1340, 1360, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/");
    const row = page.locator("nav ul").filter({ hasText: "Made in Rwanda" }).filter({ visible: true }).first();
    await expect(row.getByRole("link", { name: "Shops", exact: true }).filter({ visible: true })).toBeVisible();
    const fit = await row.evaluate((list) => {
      const style = getComputedStyle(list);
      const box = list.getBoundingClientRect();
      const entries = [...list.children].filter((item) => getComputedStyle(item).display !== "none").map((item) => item.getBoundingClientRect());
      return {
        pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        // How far the last entry runs past the row's own content edge, into the page gutter.
        pastContentEdge: Math.round(Math.max(...entries.map((entry) => entry.right)) - (box.right - parseFloat(style.paddingRight))),
        lines: new Set(entries.map((entry) => Math.round(entry.top))).size,
        // Nothing is clipped, so a focus ring on the first or last entry stays whole.
        clips: style.overflowX !== "visible" || style.overflowY !== "visible",
      };
    });
    expect(fit, `category row at ${width}px`).toEqual({ pageOverflow: 0, pastContentEdge: expect.any(Number), lines: 1, clips: false });
    expect(fit.pastContentEdge, `category row at ${width}px: CSS px past its content edge`).toBeLessThanOrEqual(0);
  }
});

test("marketplace screens fit from 320px to 1440px and at 200% zoom, with no CSP, console or accessibility problems", async ({ page, browser }) => {
  test.setTimeout(900_000);
  await awayFromKigaliMidnight();
  const glow = await makeShop("Kigali Glow", { priceRwf: 20_000 });
  const naturals = await makeShop("Nyamirambo Naturals", { priceRwf: 30_000 });
  const resting = await makeShop("Resting Rose", { paused: true });
  await patchSettings({ ...OPEN_BEFORE_CUTOFF, ...NEZA_ON });

  // One real order, taken to "ready", so the seller's pickup-code form and the staff trip cards exist.
  const { orderId } = await buyFromShops(page, [glow, naturals]);
  const slice = await sliceOf(orderId, glow);
  const setUp = await sellerPage(browser, glow);
  await acceptAndMarkReady(setUp.page, slice.id);
  await setUp.context.close();
  const admin = await adminHeader();

  const problems: string[] = [];
  const watch = (who: string, target: Page) => {
    target.on("console", (message) => {
      if (message.type() === "error") problems.push(`${who} console error at ${new URL(target.url()).pathname}: ${message.text()}`);
    });
    target.on("pageerror", (error) => problems.push(`${who} page error at ${new URL(target.url()).pathname}: ${error.message}`));
  };

  type Screen = { path: string; ready: (target: Page) => Promise<void> };
  const heading = (name: string | RegExp) => async (target: Page) => {
    await expect(target.getByRole("heading", { level: 1, name }).filter({ visible: true })).toBeVisible();
  };
  const shopperScreens: Screen[] = [
    { path: "/", ready: async (target) => expect(target.getByRole("heading", { level: 1 }).filter({ visible: true })).toBeVisible() },
    { path: "/shops", ready: heading("Shops on BeautyBOX") },
    { path: `/shops/${glow.slug}`, ready: heading(glow.name) },
    { path: `/shops/${resting.slug}`, ready: heading(`${resting.name} is taking a short break`) },
    { path: `/shop?q=${encodeURIComponent(glow.productTitle)}`, ready: async (target) => expect(target.getByText(`Sold by ${glow.name}`).filter({ visible: true }).first()).toBeVisible() },
    { path: `/products/${glow.productSlug}`, ready: async (target) => expect(target.getByText(`Sold by ${glow.name}`).filter({ visible: true }).first()).toBeVisible() },
    { path: "/cart", ready: async (target) => expect(target.getByRole("heading", { level: 2, name: naturals.name }).filter({ visible: true })).toBeVisible() },
    { path: "/checkout", ready: async (target) => expect(target.getByRole("heading", { name: "Your details" }).filter({ visible: true })).toBeVisible() },
    { path: `/orders/${orderId}`, ready: async (target) => expect(target.getByText(glow.name).filter({ visible: true }).first()).toBeVisible() },
  ];
  const sellerScreens: Screen[] = [
    { path: "/vendor/orders", ready: heading("Orders") },
    { path: `/vendor/orders/${slice.id}`, ready: async (target) => expect(target.locator("#pickup-code").filter({ visible: true })).toBeVisible() },
    { path: "/vendor/money", ready: heading("Money") },
  ];
  const staffScreens: Screen[] = [
    { path: `/staff/orders/${orderId}`, ready: async (target) => expect(target.getByRole("button", { name: "Load dispatch brief", exact: true }).filter({ visible: true })).toBeVisible() },
    { path: `/staff/vendors/${glow.id}`, ready: heading(glow.name) },
    { path: "/staff/finance", ready: async (target) => expect(target.getByText(glow.name).filter({ visible: true }).first()).toBeVisible() },
  ];

  // The shopper keeps the browser that placed the order (it holds the private order access) and a
  // fresh two-shop bag for the cart and checkout screens.
  await addSimpleToCart(page, glow.productSlug);
  await addSimpleToCart(page, naturals.productSlug);
  // /checkout opens only once a checkout has been started from the cart.
  await page.goto("/cart");
  await page.getByRole("button", { name: "Continue to checkout" }).filter({ visible: true }).click();
  await expect(page.getByRole("heading", { name: "Your details" }).filter({ visible: true })).toBeVisible();
  watch("shopper", page);
  const seller = await sellerPage(browser, glow);
  watch("seller", seller.page);
  const staff = await staffPage(browser, admin);
  watch("staff", staff.page);

  const WIDTHS = [320, 360, 1024, 1300, 1440];
  const AXE_AT = new Set([360, 1440]);
  const sweep = async (who: string, target: Page, screens: Screen[], width: number, label: string, axe: boolean) => {
    for (const screen of screens) {
      await target.goto(screen.path);
      await screen.ready(target);
      const overflow = await target.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      // Soft checks: one run reports every screen and width that fails, not only the first.
      expect.soft(overflow, `${who} ${screen.path} at ${label}: horizontal overflow in CSS px`).toBeLessThanOrEqual(0);
      if (axe) expect.soft(violationSummary(await axeViolations(target)), `${who} ${screen.path} at ${label}: WCAG 2.2 A/AA`).toEqual([]);
    }
  };
  for (const width of WIDTHS) {
    for (const [who, target, screens] of [["shopper", page, shopperScreens], ["seller", seller.page, sellerScreens], ["staff", staff.page, staffScreens]] as const) {
      await target.setViewportSize({ width, height: 900 });
      await sweep(who, target, screens, width, `${width}px`, AXE_AT.has(width));
    }
  }

  // The staff trip cards and the dispatch brief once it is open, at the narrowest and a wide width.
  for (const width of [320, 1300]) {
    await staff.page.setViewportSize({ width, height: 900 });
    await staff.page.goto(`/staff/orders/${orderId}`);
    await staff.page.getByRole("button", { name: "Load dispatch brief", exact: true }).filter({ visible: true }).click();
    await expect(staff.page.getByRole("img", { name: /^Rider pickup code:/ }).filter({ visible: true }).first()).toBeVisible();
    await expectNoHorizontalScroll(staff.page);
    expect.soft(violationSummary(await axeViolations(staff.page)), `staff dispatch brief at ${width}px: WCAG 2.2 A/AA`).toEqual([]);
  }

  // 200% zoom of a 1440px window: 720 CSS px wide at twice the pixel density.
  const zoomed = { viewport: { width: 720, height: 450 }, deviceScaleFactor: 2 };
  const zoomSeller = await browser.newContext({ baseURL: appOrigin(), reducedMotion: "reduce", ...zoomed });
  await zoomSeller.addCookies([{ name: "bb_test_vendor", value: `${glow.authUserId}:aal1`, url: appOrigin(), httpOnly: true, sameSite: "Lax" }]);
  const zoomStaff = await browser.newContext({ baseURL: appOrigin(), reducedMotion: "reduce", ...zoomed, extraHTTPHeaders: { "x-test-staff": admin } });
  // The shopper's zoomed browser carries the same guest session, so the cart and order pages open.
  const zoomShopper = await browser.newContext({ baseURL: appOrigin(), reducedMotion: "reduce", ...zoomed, storageState: await page.context().storageState() });
  for (const [who, context, screens] of [["shopper", zoomShopper, shopperScreens], ["seller", zoomSeller, sellerScreens], ["staff", zoomStaff, staffScreens]] as const) {
    const target = await context.newPage();
    watch(who, target);
    await sweep(who, target, screens, 720, "200% zoom (720px)", true);
    await context.close();
  }
  await seller.context.close();
  await staff.context.close();

  expect(problems, "console errors and page errors").toEqual([]);
});

test("the Neza launcher stays out of seller, sign-in and checkout screens and from under open dialogs", async ({ page, browser }) => {
  test.setTimeout(300_000);
  await awayFromKigaliMidnight();
  const glow = await makeShop("Kigali Glow");
  const naturals = await makeShop("Nyamirambo Naturals");
  // A shop limit of one, so the second shop's item opens the shop-limit alert dialog.
  await patchSettings({ ...OPEN_BEFORE_CUTOFF, ...NEZA_ON, max_vendors_per_order: 1 });
  await page.setViewportSize(PHONE);
  const launcher = (target: Page) => target.getByRole("button", { name: "Chat with Neza", exact: true }).filter({ visible: true });
  const noLauncher = async (target: Page) => {
    await expect(target.locator("main, h1").filter({ visible: true }).first()).toBeVisible();
    await expect(target.getByTestId("neza-launcher")).toHaveCount(0);
    await expect(launcher(target)).toHaveCount(0);
  };

  // Control: it is on the shop pages, so its absence elsewhere means something.
  await page.goto("/shops");
  await expect(launcher(page)).toBeVisible();

  await addSimpleToCart(page, glow.productSlug);
  await page.goto("/cart");
  await expect(launcher(page)).toBeVisible();

  // A dialog opened from the cart covers the corner the launcher sits in.
  await page.getByRole("button", { name: "Choose Kigali location" }).filter({ visible: true }).click();
  await expect(page.getByRole("dialog").filter({ visible: true })).toBeVisible();
  await expect(launcher(page)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog").filter({ visible: true })).toHaveCount(0);
  await expect(launcher(page)).toBeVisible();

  // The same for an alert dialog.
  await page.goto(`/products/${naturals.productSlug}`);
  await expect(launcher(page)).toBeVisible();
  await page.getByRole("button", { name: "Add to cart", exact: true }).filter({ visible: true }).click();
  const limit = page.getByRole("alertdialog", { name: "Too many shops for one delivery" }).filter({ visible: true });
  await expect(limit).toBeVisible();
  await expect(launcher(page)).toHaveCount(0);
  await limit.getByRole("button", { name: "Keep shopping", exact: true }).click();
  await expect(limit).toHaveCount(0);

  // Checkout and its sub-paths.
  await page.goto("/cart");
  await page.getByRole("button", { name: `Save shop for later: ${naturals.name}` }).filter({ visible: true }).click();
  await expect(page.getByText(`${naturals.name} saved for later (1 item).`).filter({ visible: true }).first()).toBeVisible();
  await page.getByRole("button", { name: "Continue to checkout" }).filter({ visible: true }).click();
  await expect(page).toHaveURL(/\/checkout/);
  await expect(page.getByRole("heading", { name: "Your details" }).filter({ visible: true })).toBeVisible();
  await noLauncher(page);

  // Sign-in and seller sign-up paths, signed out.
  for (const path of ["/login", "/login/reset", "/sell", "/vendor/sign-in"]) {
    await page.goto(path);
    await noLauncher(page);
  }

  // The seller workspace, signed in.
  const seller = await sellerPage(browser, glow);
  for (const path of ["/vendor", "/vendor/orders", "/vendor/money"]) {
    await seller.page.goto(path);
    await noLauncher(seller.page);
  }
  await seller.context.close();
});
