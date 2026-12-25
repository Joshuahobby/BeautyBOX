import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { BAG, button, buy, COMB, confirmed, expectSoundAt, field, guard, heading, link, patchSettings, refused, setStock, sql, text } from "./account-helpers";
import { expect, test, type Browser, type Page } from "./fixtures";
import { addSimpleToCart, adminHeader, appOrigin, axeViolations, expectNoHorizontalScroll, pay } from "./helpers";

// Phase 2 M4b Task 8B (DR-203): return requests in a real browser against the production build. The shopper is a
// guest: the order page of their own browser is all they need. Synthetic data on the local TEST database; an order
// is bought through the real checkout, and its delivery is then written by SQL (tests/e2e/phase2-m3a-returns.spec.ts
// and phase2-m3b2-marketplace.spec.ts take an order through the staff steps). Nothing is sent and no money moves.
test.describe.configure({ mode: "serial" });

const PHONE = { width: 390, height: 844 };
const WIDTHS = [320, 390, 768, 1440];
const LATE = /The last day to ask for a return of this order was \d{1,2} \w+ \d{4}/;
const ASKED = "We'll review your request and write to you. Please keep the item and its packaging.";
const APPROVED = "We'll contact you to arrange collection. Please keep the item and its packaging.";
const LONG = "x".repeat(120);
const rwf = (amount: number) => `RWF ${amount.toLocaleString("en-US")}`;

const COLUMNS = ["return_requests_enabled", "marketplace_enabled", "same_day_cutoff_kigali", "shop_closing_buffer_minutes", "notifications_enabled", "min_payout_rwf"];
let before: Record<string, unknown> = {};

test.beforeAll(async () => {
  before = (await sql(`SELECT ${COLUMNS.join(", ")} FROM commerce.settings_versions ORDER BY version DESC LIMIT 1`))[0]!;
});
test.beforeEach(async () => {
  await patchSettings({ return_requests_enabled: true, notifications_enabled: true });
  await setStock([COMB, BAG], 20);
});
test.afterEach(async () => {
  await sql("UPDATE commerce.sellers SET visible_to_shoppers = false WHERE slug LIKE 'e2e-m4b-%'");
  // No open request of one test is seen by the next one, which reads queues and the menu of the whole shop.
  await sql("UPDATE commerce.return_requests SET state = 'CANCELLED', version = version + 1 WHERE state IN ('REQUESTED', 'APPROVED')");
  await patchSettings(before);
});

// ---- People and orders ------------------------------------------------------------------------------------

async function staffPage(browser: Browser, role: "OPERATIONS" | "FINANCE" | "SUPPORT", viewport = { width: 1440, height: 900 }) {
  const id = randomUUID();
  await sql("INSERT INTO commerce.staff_members (auth_user_id, email, display_name, role) VALUES ($1, $2, $3, $4)", [id, `${id}@example.test`, `E2E ${role}`, role]);
  const context = await browser.newContext({ baseURL: appOrigin(), reducedMotion: "reduce", viewport, extraHTTPHeaders: { "x-test-staff": `${id}:aal2` } });
  return { context, page: await context.newPage() };
}

/** Writes the delivery, this many days ago, as the staff steps would, with every shop's earning ready to pay. */
async function deliver(orderId: string, daysAgo = 1) {
  const at = new Date(Date.now() - daysAgo * 86_400_000);
  await sql(
    `INSERT INTO commerce.fulfillments (order_id, state, rider_reference, assigned_at, collected_at, delivered_at, delivered_confirmed_at, updated_at)
     VALUES ($1, 'DELIVERED', 'RIDER-E2E', $2, $2, $2, $2, now())
     ON CONFLICT (order_id, sequence) DO UPDATE SET state = 'DELIVERED', rider_reference = 'RIDER-E2E', assigned_at = $2, collected_at = $2, delivered_at = $2, delivered_confirmed_at = $2`,
    [orderId, at],
  );
  await sql("UPDATE commerce.vendor_orders SET state = 'DELIVERED', accepted_at = $2, delivered_confirmed_at = $2, payout_hold_hours_snapshot = 0, version = version + 1 WHERE order_id = $1", [orderId, at]);
  await sql(
    `INSERT INTO commerce.vendor_ledger_entries (seller_id, type, amount_rwf, available_at, vendor_order_id, dedupe_key, created_at)
     SELECT seller_id, 'EARNING', vendor_net_rwf, $2, id, 'earning:' || id, $2 FROM commerce.vendor_orders WHERE order_id = $1 AND seller_type = 'THIRD_PARTY'`,
    [orderId, at],
  );
  await sql("UPDATE commerce.orders SET state = 'DELIVERED', version = version + 1 WHERE id = $1", [orderId]);
}
/** As if this much time went by since the delivery and the request. */
const daysPass = async (orderId: string, days: number) => {
  await sql("UPDATE commerce.fulfillments SET delivered_at = delivered_at - $2 * interval '1 day', delivered_confirmed_at = delivered_confirmed_at - $2 * interval '1 day' WHERE order_id = $1", [orderId, days]);
  await sql("UPDATE commerce.return_requests SET created_at = created_at - $2 * interval '1 day' WHERE order_id = $1", [orderId, days]);
};
const requestsOf = (orderId: string) =>
  sql<{ id: string; state: string; reason: string; sealed: boolean; details: string }>("SELECT id, state, reason, sealed, details FROM commerce.return_requests WHERE order_id = $1 ORDER BY created_at", [orderId]);
const feeOf = async (orderId: string) => Number((await sql<{ fee: string }>("SELECT delivery_rwf AS fee FROM commerce.orders WHERE id = $1", [orderId]))[0]!.fee);
const lineOf = async (orderId: string, title: string) => {
  const [line] = await sql<{ id: string; total: string }>("SELECT id, line_total_rwf AS total FROM commerce.order_lines WHERE order_id = $1 AND title = $2", [orderId, title]);
  return { id: line!.id, total: Number(line!.total) };
};
const titleOf = async (slug: string) => (await sql<{ title: string }>("SELECT title FROM commerce.products WHERE slug = $1", [slug]))[0]!.title;

/** A guest's delivered order, open in their own browser. */
async function deliveredOrder(page: Page, slugs = [COMB], daysAgo = 1) {
  const order = await buy(page, slugs);
  await deliver(order.id, daysAgo);
  await page.goto(order.path);
  await expect(heading(page, "Returns")).toBeVisible();
  return order;
}

const dialogOf = (page: Page, name = "Ask for a return") => page.getByRole("dialog", { name }).filter({ visible: true });
const next = (page: Page) => button(page, "Continue").click();
/** The request at the top of the order page. */
const request = (page: Page) => page.getByRole("list", { name: "Your return requests" }).filter({ visible: true }).getByRole("listitem").filter({ has: page.locator("[data-request]") }).first();

/** Asks for one unit of the given item, for a reason that is not a change of mind. */
async function askFor(page: Page, title: string, reason = "It is faulty") {
  await button(page, "Ask for a return").click();
  await button(page, `One more ${title}`).click();
  await next(page);
  await page.getByRole("radio", { name: reason }).check();
  await next(page);
  await next(page);
  await dialogOf(page).getByRole("button", { name: "Ask for a return", exact: true }).click();
  await expect(text(page, ASKED).first()).toBeVisible();
  await button(page, "Close").click();
  await expect(dialogOf(page)).toHaveCount(0);
  await expect(request(page)).toContainText("Waiting for our answer");
}

/** The dialog and what is behind it, at one more width: no sideways scroll, no accessibility finding, 44 px targets. */
async function dialogSound(page: Page, name: string, where: string, widths = [320, 390]) {
  const own = page.viewportSize()!;
  for (const width of [...widths, own.width]) {
    await page.setViewportSize({ width, height: own.height });
    const dialog = dialogOf(page, name);
    const box = await dialog.evaluate((el: HTMLElement) => ({
      overflow: el.scrollWidth - el.clientWidth,
      small: [...el.querySelectorAll<HTMLElement>("button, textarea, label:has(input[type=radio]), label:has(input[type=checkbox]), input[type=text]")]
        .filter((control) => control.checkVisibility() && control.getBoundingClientRect().height < 43.5).map((control) => control.textContent),
    }));
    expect(box, `${where} at ${width} px`).toEqual({ overflow: 0, small: [] });
    await expectNoHorizontalScroll(page);
    expect((await axeViolations(page)).map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), `${where} at ${width} px`).toEqual([]);
    await shot(page, `${where}-${width}`);
  }
}
/** A picture of a screen, for the review: only with BB_M4A_EVIDENCE set to a folder. */
const shot = async (page: Page, name: string) => {
  if (process.env.BB_M4A_EVIDENCE) await page.screenshot({ path: path.join(process.env.BB_M4A_EVIDENCE, `dialog-${name.replace(/\W+/g, "-")}.png`) });
};

/** The key and the answer of every ask that leaves the page. */
function asksOf(page: Page) {
  const keys: string[] = [];
  page.on("request", (sent) => { if (sent.method() === "POST" && /\/return-requests$/.test(sent.url())) keys.push(sent.headers()["idempotency-key"]!); });
  return keys;
}
/** The next ask reaches the shop, and its answer never reaches the browser. */
const loseAnswer = (page: Page) =>
  page.route(/\/return-requests$/, async (route) => { expect((await route.fetch()).status()).toBe(201); await route.abort(); }, { times: 1 });
/** Where the focus is after the button that had it is gone, and what a screen reader hears. */
async function expectSaid(page: Page, words: string) {
  const section = page.getByRole("region", { name: "Returns" });
  await expect(section.getByRole("status")).toHaveText(words);
  await expect(section.getByRole("heading", { name: "Returns" })).toBeFocused();
}

/** The staff queue, with the row or card of one order. */
const inQueue = (page: Page, reference: string) => page.locator("[data-return-request]").filter({ hasText: reference }).filter({ visible: true });
async function act(page: Page, reference: string, action: string, confirm: string, message?: string) {
  await inQueue(page, reference).getByRole("button", { name: new RegExp(`^${action}`) }).filter({ visible: true }).click();
  const dialog = page.getByRole("dialog").filter({ visible: true });
  if (message !== undefined) await dialog.getByLabel(/Message to the shopper/).fill(message);
  await dialog.getByRole("button", { name: confirm, exact: true }).click();
  return dialog;
}

// ---- The marketplace shop of the two-part request ----------------------------------------------------------

const env = parseEnv(readFileSync(".env.test", "utf8"));
/** The server's own field format, so that Finance can read the synthetic payout account. */
function sealField(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(env.DATA_ENCRYPTION_KEY!, "base64"), iv);
  const sealed = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), sealed.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".");
}

/** An approved shop with a verified payout account, one seller who can sign in and one product. */
async function makeShop() {
  const tag = randomUUID().slice(0, 6);
  const [id, authUserId] = [randomUUID(), randomUUID()];
  const shop = { id, authUserId, name: `Kigali Glow ${tag}`, slug: `e2e-m4b-balm-${tag}`, title: `Shea Balm ${tag}`, priceRwf: 20_000 };
  await sql(
    `INSERT INTO commerce.sellers (id, name, is_active, type, status, slug, visible_to_shoppers, neighborhood, contact_email, payout_method, payout_destination_encrypted,
       payout_destination_masked, payout_account_holder_name, payout_account_updated_at, payout_destination_verified_at)
     VALUES ($1, $2, true, 'THIRD_PARTY', 'APPROVED', $3, true, 'Kimironko', $4, 'MTN_MOMO_RWA', $5, '•••• ••• 042', 'Synthetic Holder', now() - interval '3 days', now() - interval '2 days')`,
    [id, shop.name, `e2e-m4b-${tag}`, `shop-${tag}@example.test`, sealField("+250788000042")],
  );
  await sql("INSERT INTO commerce.seller_memberships (seller_id, auth_user_id, email, display_name) VALUES ($1, $2, $3, 'Synthetic seller')", [id, authUserId, `${authUserId}@example.test`]);
  const hours = { timezone: "Africa/Kigali", ...Object.fromEntries(["sun", "mon", "tue", "wed", "thu", "fri", "sat"].map((day) => [day, { opens: "00:00", closes: "23:59" }])) };
  const [location] = await sql<{ id: string }>(
    `INSERT INTO commerce.dispatch_locations (seller_id, label, address_text, lat, lng, hours, parcel_rules, is_active, approval_state, data_origin)
     VALUES ($1, 'Shop counter', 'KG 11 Ave (synthetic)', -1.945, 30.065, $2::jsonb, '{}', true, 'APPROVED', 'SYNTHETIC_DEMO') RETURNING id`, [id, JSON.stringify(hours)]);
  const [product] = await sql<{ id: string }>(
    `INSERT INTO commerce.products (seller_id, category_id, slug, brand, title, description, data_origin, moderation_state, publish_state, published_at, content_reviewed_at)
     SELECT $1, c.id, $2, 'Synthetic Goods', $3, 'A synthetic test balm.', 'SYNTHETIC_DEMO', 'APPROVED', 'PUBLISHED', now(), now() FROM commerce.categories c WHERE c.slug = 'makeup' RETURNING id`,
    [id, shop.slug, shop.title]);
  const [variant] = await sql<{ id: string }>(
    "INSERT INTO commerce.variants (product_id, sku, attributes, price_rwf, parcel_class, sort_order) VALUES ($1, $2, '{}', $3, 'STANDARD', 0) RETURNING id", [product!.id, `M4B-${tag}`, shop.priceRwf]);
  const [lot] = await sql<{ id: string }>(
    `INSERT INTO commerce.inventory_lots (variant_id, location_id, ownership, is_vendor_managed, batch_reference, quantity_on_hand, review_state, data_origin)
     VALUES ($1, $2, 'OWNED', true, $3, 40, 'VERIFIED', 'SYNTHETIC_DEMO') RETURNING id`, [variant!.id, location!.id, `M4B-${tag}`]);
  await sql("INSERT INTO commerce.inventory_movements (lot_id, type, on_hand_delta, reserved_delta, committed_delta, reason, actor_type) VALUES ($1, 'RECEIPT', 40, 0, 0, 'Synthetic test stock', 'SYSTEM')", [lot!.id]);
  return shop;
}

// ---- 1. From the request to the refund ---------------------------------------------------------------------

test("a guest asks for a return, staff approve, record and refund it, and the shopper sees each step", async ({ page, context, browser }) => {
  test.setTimeout(420_000);
  const shopper = guard(context);
  await page.setViewportSize(PHONE);
  const order = await deliveredOrder(page);
  const title = await titleOf(COMB);
  const line = await lineOf(order.id, title);
  const fee = await feeOf(order.id);
  await expect(text(page, /You can ask for a return until \d{1,2} \w+ \d{4}/)).toBeVisible();
  await expectSoundAt(page, "order page before a return", WIDTHS);

  await button(page, "Ask for a return").click();
  const dialog = dialogOf(page);
  await expect(dialog.getByText("Step 1 of 4")).toBeVisible();
  // Nothing chosen yet: the step says so and stays.
  await next(page);
  await expect(dialog.getByText("Choose at least one item.")).toBeVisible();
  await button(page, `One more ${title}`).click();
  // One was bought, so one is the most.
  await expect(button(page, `One more ${title}`)).toHaveAttribute("aria-disabled", "true");
  await dialogSound(page, "Ask for a return", "return-items");
  await next(page);
  await expect(dialog.getByRole("heading", { name: "Why do you want to return it?" })).toBeFocused();
  await next(page);
  await expect(dialog.getByText("Choose a reason.")).toBeVisible();
  await page.getByRole("radio", { name: "It is damaged" }).check();
  await dialogSound(page, "Ask for a return", "return-reason");
  await next(page);
  // Our fault: nothing is asked about a seal.
  await expect(dialog.getByText("Is it still sealed?")).toHaveCount(0);
  await field(page, "What is wrong with it? (optional)").fill(`<b>Broken</b> tooth\n${LONG}`);
  // Back keeps everything that was entered.
  await button(page, "Back").click();
  await expect(page.getByRole("radio", { name: "It is damaged" })).toBeChecked();
  await button(page, "Back").click();
  await expect(dialog.locator("output").filter({ visible: true })).toHaveText(/^1/);
  await next(page);
  await next(page);
  await expect(field(page, "What is wrong with it? (optional)")).toHaveValue(`<b>Broken</b> tooth\n${LONG}`);
  await dialogSound(page, "Ask for a return", "return-details");
  await next(page);
  // Our fault: the delivery fee comes back as well.
  await expect(dialog.getByText(`Estimated refund ${rwf(line.total + fee)}`)).toBeVisible();
  await expect(dialog.getByText("We confirm the amount after we check the items.")).toBeVisible();
  await dialogSound(page, "Ask for a return", "return-summary");

  // The request arrives and its answer does not. The next send has the same key, so the shop has one request.
  const keys = asksOf(page);
  await loseAnswer(page);
  await dialog.getByRole("button", { name: "Ask for a return", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("We couldn't reach BeautyBOX");
  expect(await requestsOf(order.id)).toHaveLength(1);
  await dialog.getByRole("button", { name: "Ask for a return", exact: true }).click();
  await expect(dialog.getByText(ASKED)).toBeVisible();
  await dialogSound(page, "Ask for a return", "return-sent");
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
  await button(page, "Close").click();
  expect(await requestsOf(order.id)).toMatchObject([{ state: "REQUESTED", reason: "DAMAGED", sealed: false, details: `<b>Broken</b> tooth\n${LONG}` }]);
  await expect(request(page)).toContainText("Waiting for our answer");
  await expect(request(page)).toContainText(ASKED);
  await expect(request(page)).toContainText(`Estimated refund ${rwf(line.total + fee)}`);
  // The only unit is asked for, so there is nothing to ask for twice.
  await expect(button(page, "Ask for a return")).toHaveCount(0);
  await expect(text(page, "There is nothing else to return in this order.")).toBeVisible();
  await expectSaid(page, "We have your request");
  await expectSoundAt(page, "order page with a request", WIDTHS);

  // Staff: the overview leads to the queue, which leads to the order.
  const staff = await staffPage(browser, "OPERATIONS");
  const ops = guard(staff.context);
  await staff.page.goto("/staff");
  await link(staff.page, /Return requests to answer/).click();
  await expect(staff.page).toHaveURL(/\/staff\/returns$/);
  const row = inQueue(staff.page, order.reference);
  await expect(row).toContainText("Waiting for an answer");
  await expect(row).toContainText("Damaged");
  await expect(row).toContainText("<b>Broken</b> tooth");
  await expect(row.getByRole("link", { name: order.reference })).toHaveAttribute("href", `/staff/orders/${order.id}`);
  // Nobody asked about a seal, so nothing is said about one.
  await expect(row).not.toContainText(/sealed/i);
  for (const width of WIDTHS) {
    await staff.page.setViewportSize({ width, height: 900 });
    await expect(inQueue(staff.page, order.reference)).toHaveCount(1);
    await expectSoundAt(staff.page, "staff returns", [width]);
  }
  await expect(await act(staff.page, order.reference, "Approve", "Approve request", `We come tomorrow.\n${LONG}`)).toHaveCount(0);
  await expect(row).toContainText("Approved");

  await page.reload();
  await expect(request(page)).toContainText("Approved");
  await expect(request(page)).toContainText("We come tomorrow.");
  await expect(request(page)).toContainText(APPROVED);
  await expectSoundAt(page, "order page with an approved request", WIDTHS);

  // The dialog that records every return, filled from the request, and still open to change.
  await row.getByRole("button", { name: "Record this return" }).click();
  const record = dialogOf(staff.page, "Record this return");
  await expect(record.locator("output").filter({ visible: true })).toHaveText(/^1/);
  await expect(record.getByRole("radio", { name: "Damaged" })).toBeChecked();
  await dialogSound(staff.page, "Record this return", "staff-record", [320, 768]);
  await record.getByRole("radio", { name: "Faulty" }).check();
  await record.getByLabel("Note about the items").fill("One tooth is broken.");
  await record.getByRole("button", { name: "Review refund" }).click();
  await expect(record.getByText("Refund to the customer").locator("xpath=following-sibling::dd[1]")).toHaveText(rwf(line.total + fee));
  await record.getByRole("button", { name: "Record return", exact: true }).click();
  await expect(record.getByText("Return recorded", { exact: true })).toBeVisible();
  await record.getByRole("button", { name: "Close" }).click();
  await expect(inQueue(staff.page, order.reference)).toHaveCount(0);
  await link(staff.page, "Completed").click();
  await expect(inQueue(staff.page, order.reference)).toContainText(rwf(line.total + fee));

  await page.reload();
  await expect(request(page)).toContainText("Finished");
  await expect(request(page)).toContainText("We have received your return. We are now checking your refund. It shows under Refunds once it is approved.");
  // No refund and no amount is shown before Finance has approved it (RF-17).
  await expect(request(page)).not.toContainText("RWF");
  await expect(heading(page, "Refunds")).toHaveCount(0);
  const finance = await staffPage(browser, "FINANCE");
  await finance.page.goto(`/staff/orders/${order.id}`);
  await button(finance.page, `Approve refund of ${rwf(line.total + fee)}`).click();
  const approve = dialogOf(finance.page, "Approve refund");
  await approve.getByLabel("Reason").fill("Return checked");
  await approve.getByRole("button", { name: "Approve refund", exact: true }).click();
  await expect(approve).toHaveCount(0);
  await finance.context.close();
  await page.reload();
  await expect(heading(page, "Refunds")).toBeVisible();
  await expect(request(page)).toContainText("We have received your return. See your refund under Refunds.");
  await expect(text(page, new RegExp(`Your refund of ${rwf(line.total + fee)} (is being processed|has been confirmed)`)).first()).toBeVisible();
  expect((await sql<{ reason: string }>("SELECT r.reason FROM commerce.return_records r JOIN commerce.return_requests q ON q.id = r.return_request_id WHERE q.order_id = $1", [order.id])).map((r) => r.reason)).toEqual(["FAULTY"]);
  await expectSoundAt(page, "order page with a finished return", WIDTHS);
  shopper.expectClean([/ERR_FAILED.*return-requests/]);
  ops.expectClean();
  await staff.context.close();
});

test("what the payment can no longer refund, BeautyBOX pays directly: Finance records it, and the shopper reads that it is paid", async ({ page, context, browser }) => {
  test.setTimeout(300_000);
  const shopper = guard(context);
  const order = await deliveredOrder(page);
  // Our messages reach nobody here, so staff are told to call.
  await sql("UPDATE commerce.orders SET recipient_email = NULL WHERE id = $1", [order.id]);
  const line = await lineOf(order.id, await titleOf(COMB));
  const amount = rwf(line.total + (await feeOf(order.id)));
  await askFor(page, await titleOf(COMB));

  // A goodwill refund of the whole payment comes first.
  const finance = await staffPage(browser, "FINANCE");
  const money = guard(finance.context);
  await finance.page.goto(`/staff/orders/${order.id}`);
  await expect(finance.page.getByRole("region", { name: "Paid by BeautyBOX directly" })).toHaveCount(0);
  await button(finance.page, /^Request refund from the payment/).click();
  const ask = dialogOf(finance.page, "Request a refund");
  await ask.getByLabel("Reason").fill("Goodwill");
  await ask.getByRole("button", { name: "Record request", exact: true }).click();
  await expect(ask).toHaveCount(0);
  await button(finance.page, /^Approve refund of/).click();
  const approve = dialogOf(finance.page, "Approve refund");
  await approve.getByLabel("Reason").fill("Goodwill");
  await approve.getByRole("button", { name: "Approve refund", exact: true }).click();
  await expect(approve).toHaveCount(0);

  const staff = await staffPage(browser, "OPERATIONS");
  const ops = guard(staff.context);
  await staff.page.goto("/staff/returns");
  const row = inQueue(staff.page, order.reference);
  await expect(row).toContainText("No e-mail address on this order");
  await expectSoundAt(staff.page, "staff returns without an e-mail address", WIDTHS);
  await row.getByRole("button", { name: "Record this return" }).click();
  const record = dialogOf(staff.page, "Record this return");
  await record.getByRole("radio", { name: "Write off" }).check();
  await record.getByLabel("Note about the items").fill("Broken.");
  await record.getByRole("button", { name: "Review refund" }).click();
  await record.getByRole("button", { name: "Record return", exact: true }).click();
  await expect(record.getByText("Return recorded", { exact: true })).toBeVisible();
  await staff.context.close();
  await page.reload();
  await expect(request(page)).toContainText("We pay your refund to you directly, so it does not show under Refunds. We will contact you about it.");

  await finance.page.goto("/staff");
  await expect(link(finance.page, /Refunds BeautyBOX pays directly/)).toBeVisible();
  await finance.page.goto("/staff/finance");
  const owed = finance.page.getByRole("region", { name: /^Refunds BeautyBOX pays directly/ });
  await expect(owed.getByRole("listitem").filter({ hasText: order.reference })).toContainText(amount);
  await expectSoundAt(finance.page, "finance with a direct refund", WIDTHS);
  await finance.page.setViewportSize({ width: 1440, height: 900 });
  await owed.getByRole("link", { name: order.reference }).click();
  const direct = finance.page.getByRole("region", { name: "Paid by BeautyBOX directly" });
  await expect(direct).toContainText("Not paid yet");
  await button(finance.page, `Record payment of ${amount} to the shopper`).click();
  const paid = finance.page.getByRole("alertdialog", { name: "Record a direct payment" });
  await expect(paid).toContainText(`Order ${order.reference} · ${amount}`);
  await paid.getByLabel("Transfer reference").fill("MOMO-778899");
  await paid.getByLabel("Note").fill("Sent by MoMo.");
  await paid.getByRole("button", { name: "Record payment", exact: true }).click();
  await expect(paid).toHaveCount(0);
  await expect(direct).toContainText("MOMO-778899");
  await expect(direct.getByRole("button")).toHaveCount(0);
  await expectSoundAt(finance.page, "order with a direct refund", WIDTHS);
  await finance.page.goto("/staff/finance");
  await expect(owed.getByRole("listitem").filter({ hasText: order.reference })).toHaveCount(0);
  await finance.context.close();

  await page.reload();
  await expect(request(page)).toContainText("We have received your return. We have paid your refund to you directly, so it does not show under Refunds.");
  shopper.expectClean();
  ops.expectClean();
  money.expectClean();
});

// ---- 2. A change of mind, asked in time and recorded later --------------------------------------------------

test("a change of mind asked on day 7 is recorded on day 9, and nothing more can be asked", async ({ page, context, browser }) => {
  test.setTimeout(300_000);
  const shopper = guard(context);
  await page.setViewportSize(PHONE);
  const order = await deliveredOrder(page, [COMB, BAG], 6.9);
  const [comb, bag] = [await titleOf(COMB), await titleOf(BAG)];
  const line = await lineOf(order.id, comb);
  const fee = await feeOf(order.id);
  const low = Math.max(0, line.total - fee);

  await button(page, "Ask for a return").click();
  await button(page, `One more ${comb}`).click();
  await next(page);
  await page.getByRole("radio", { name: "I changed my mind" }).check();
  await next(page);
  const dialog = dialogOf(page);
  await expect(dialog.getByRole("heading", { name: "Is it still sealed?" })).toBeVisible();
  await expect(dialog.getByText("Step 3 of 5")).toBeVisible();
  // An opened item cannot come back for a change of mind: the way on is Back or Help.
  await page.getByRole("radio", { name: "No, it has been opened" }).check();
  await expect(dialog.getByText("After a change of mind we take back only an unopened, sealed item.")).toBeVisible();
  await expect(dialog.getByRole("link", { name: "Open Help" })).toHaveAttribute("href", "/help");
  await expect(button(page, "Continue")).toHaveCount(0);
  await dialogSound(page, "Ask for a return", "return-sealed");
  await page.getByRole("radio", { name: "Yes, it is unopened and sealed" }).check();
  await next(page);
  await expect(field(page, "Anything we should know? (optional)")).toBeVisible();
  await next(page);
  await expect(dialog.getByText(`up to ${rwf(fee)}`)).toBeVisible();
  await expect(dialog.getByText(`Estimated refund ${rwf(low)} to ${rwf(line.total)}`)).toBeVisible();
  await dialogSound(page, "Ask for a return", "return-range");
  await dialog.getByRole("button", { name: "Ask for a return", exact: true }).click();
  await button(page, "Close").click();
  await expect(request(page)).toContainText(`Estimated refund ${rwf(low)} to ${rwf(line.total)}`);
  // The other item can still be asked for.
  await expect(button(page, "Ask for a return")).toBeVisible();

  await daysPass(order.id, 2);
  await page.reload();
  await expect(request(page)).toContainText("Waiting for our answer");
  await expect(text(page, LATE)).toBeVisible();
  await expect(page.getByRole("region", { name: "Returns" }).getByRole("link", { name: "Open Help" })).toHaveAttribute("href", "/help");
  await expect(button(page, "Ask for a return")).toHaveCount(0);
  await expectSoundAt(page, "order page past the 7 days", WIDTHS);

  // Operations, who could not record a late return without a request, can record this one: from the order's page.
  const staff = await staffPage(browser, "OPERATIONS", PHONE);
  const ops = guard(staff.context);
  await staff.page.goto(`/staff/orders/${order.id}`);
  await expect(staff.page.getByRole("button", { name: "Record a return", exact: true })).toHaveCount(0);
  await expect(link(staff.page, "See it in Returns")).toHaveAttribute("href", "/staff/returns");
  await button(staff.page, "Record this return").click();
  const record = dialogOf(staff.page, "Record this return");
  await expect(record.getByText(/7-day return window has passed/)).toHaveCount(0);
  await expect(record.getByText(bag)).toHaveCount(0);
  await expect(record.getByRole("radio", { name: "Change of mind (unopened and sealed)" })).toBeChecked();
  await expect(record.getByLabel("The item is unopened and sealed")).toBeChecked();
  await record.getByLabel("Collection fee").fill("500");
  await record.getByRole("radio", { name: "Write off" }).check();
  await record.getByLabel("Note about the items").fill("Sealed.");
  await record.getByRole("button", { name: "Review refund" }).click();
  await record.getByRole("button", { name: "Record return", exact: true }).click();
  await expect(record.getByText("Return recorded", { exact: true })).toBeVisible();
  await record.getByRole("button", { name: "Close" }).click();
  await expect(button(staff.page, "Record this return")).toHaveCount(0);
  await page.reload();
  await expect(request(page)).toContainText("We are now checking your refund.");
  expect((await sql<{ refund: string }>("SELECT refund_rwf AS refund FROM commerce.return_records WHERE order_id = $1", [order.id])).map((r) => Number(r.refund))).toEqual([line.total - 500]);
  shopper.expectClean();
  ops.expectClean();
  await staff.context.close();
});

// ---- 3. Declined, closed and changed meanwhile -------------------------------------------------------------

test("staff decline with a message, and a request that changed meanwhile is read again first", async ({ page, context, browser }) => {
  test.setTimeout(300_000);
  const shopper = guard(context);
  await page.setViewportSize(PHONE);
  const order = await deliveredOrder(page, [COMB, BAG]);
  await askFor(page, await titleOf(COMB));
  const staff = await staffPage(browser, "OPERATIONS");
  const ops = guard(staff.context);
  await staff.page.goto("/staff/returns");
  const row = inQueue(staff.page, order.reference);

  // The shopper needs a reason.
  await row.getByRole("button", { name: /^Decline/ }).click();
  const dialog = staff.page.getByRole("dialog").filter({ visible: true });
  await dialog.getByRole("button", { name: "Decline request", exact: true }).click();
  await expect(dialog.getByText("Required.")).toBeVisible();
  await dialog.getByLabel("Message to the shopper").fill("y".repeat(301));
  await dialog.getByRole("button", { name: "Decline request", exact: true }).click();
  await expect(dialog.getByText("Write to the shopper in 300 characters or fewer.").first()).toBeVisible();
  // Meanwhile somebody approved it: the decision is not forced on the new version.
  await sql("UPDATE commerce.return_requests SET state = 'APPROVED', decided_by_staff_id = (SELECT id FROM commerce.staff_members LIMIT 1), version = version + 1 WHERE order_id = $1", [order.id]);
  await dialog.getByLabel("Message to the shopper").fill("We could not see the fault.");
  await dialog.getByRole("button", { name: "Decline request", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("This return request changed.");
  await dialog.getByRole("button", { name: "Reload the record" }).click();
  await expect(row).toContainText("Approved");
  await expect(row.getByRole("button", { name: /^Decline/ })).toHaveCount(0);
  await expect(await act(staff.page, order.reference, "Close", "Close request", "The items never came.")).toHaveCount(0);
  await expect(row).toHaveCount(0);

  await page.reload();
  await expect(request(page)).toContainText("Not accepted");
  await expect(request(page)).toContainText("The items never came.");
  // The unit is free again. Recording is refused after the shopper has cancelled, and closing the dialog reads the queue again.
  await askFor(page, await titleOf(COMB));
  await sql("UPDATE commerce.return_requests SET state = 'APPROVED', decided_by_staff_id = (SELECT id FROM commerce.staff_members LIMIT 1), version = version + 1 WHERE order_id = $1 AND state = 'REQUESTED'", [order.id]);
  await staff.page.reload();
  await row.getByRole("button", { name: "Record this return" }).click();
  const record = dialogOf(staff.page, "Record this return");
  await record.getByLabel("Note about the items").fill("Checked.");
  await sql("UPDATE commerce.return_requests SET state = 'CANCELLED', version = version + 1 WHERE order_id = $1 AND state = 'APPROVED'", [order.id]);
  await record.getByRole("button", { name: "Review refund" }).click();
  await expect(record.getByRole("alert")).toContainText("This return request is closed, so nothing more can be recorded for it.");
  await staff.page.keyboard.press("Escape");
  await expect(record).toHaveCount(0);
  await expect(row).toHaveCount(0);

  await page.reload();
  await askFor(page, await titleOf(COMB));
  await staff.page.reload();
  await expect(await act(staff.page, order.reference, "Decline", "Decline request", "We could not see the fault.")).toHaveCount(0);
  await link(staff.page, "Not accepted").click();
  await expect(inQueue(staff.page, order.reference)).toHaveCount(2);
  // What is closed is looked up: the newest first.
  await expect(inQueue(staff.page, order.reference).first()).toContainText("We could not see the fault.");
  await page.reload();
  await expect(request(page)).toContainText("We could not see the fault.");
  await expectSoundAt(page, "order page with declined requests", WIDTHS);
  shopper.expectClean();
  ops.expectClean([refused(409, "return-requests"), refused(422, "return-requests"), refused(409, "returns")]);
  await staff.context.close();
});

// ---- 4. Cancelled, and asked five times --------------------------------------------------------------------

test("a shopper cancels after a question, and after five requests is asked to contact us", async ({ page, context }) => {
  test.setTimeout(240_000);
  const shopper = guard(context);
  await page.setViewportSize(PHONE);
  const order = await deliveredOrder(page);
  const title = await titleOf(COMB);
  await askFor(page, title);
  await button(page, "Cancel request").click();
  const question = page.getByRole("alertdialog", { name: "Cancel this return request?" }).filter({ visible: true });
  await question.getByRole("button", { name: "Keep the request" }).click();
  await expect(question).toHaveCount(0);
  expect(await requestsOf(order.id)).toMatchObject([{ state: "REQUESTED" }]);
  await button(page, "Cancel request").click();
  await expect(question).toBeVisible();
  expect((await axeViolations(page)).map((v) => v.id)).toEqual([]);
  await question.getByRole("button", { name: "Cancel request" }).click();
  await expect(request(page)).toContainText("You cancelled this request.");
  await expect(button(page, "Cancel request")).toHaveCount(0);
  await expectSaid(page, "You cancelled this request.");

  await sql(
    `INSERT INTO commerce.return_requests (order_id, reason, sealed, details, state, updated_at) SELECT $1, 'FAULTY', false, '', 'CANCELLED', now() FROM generate_series(1, 4)`, [order.id]);
  await sql(
    `INSERT INTO commerce.return_request_lines (request_id, order_line_id, quantity)
     SELECT r.id, l.id, 1 FROM commerce.return_requests r JOIN commerce.order_lines l ON l.order_id = r.order_id
      WHERE r.order_id = $1 AND NOT EXISTS (SELECT 1 FROM commerce.return_request_lines x WHERE x.request_id = r.id)`, [order.id]);
  await page.reload();
  await expect(text(page, /You have asked for a return 5 times for this order\./)).toBeVisible();
  await expect(page.getByRole("region", { name: "Returns" }).getByRole("link", { name: "Message us on WhatsApp" })).toBeVisible();
  await expect(button(page, "Ask for a return")).toHaveCount(0);
  await expectSoundAt(page, "order page after five requests", WIDTHS);
  shopper.expectClean();
});

// ---- 4b. An ask whose answer is lost, and one that is refused ------------------------------------------------

test("a changed ask has its own key, a lost answer shows after closing, and a refused item is named", async ({ page, context }) => {
  test.setTimeout(240_000);
  const shopper = guard(context);
  await page.setViewportSize(PHONE);
  const order = await deliveredOrder(page, [COMB, BAG]);
  const [comb, bag] = [await titleOf(COMB), await titleOf(BAG)];
  const dialog = dialogOf(page);
  const send = () => dialog.getByRole("button", { name: "Ask for a return", exact: true }).click();
  const keys = asksOf(page);

  await button(page, "Ask for a return").click();
  await button(page, `One more ${comb}`).click();
  await next(page);
  await page.getByRole("radio", { name: "It is faulty" }).check();
  await next(page);
  await next(page);
  // This one never leaves the phone.
  await page.route(/\/return-requests$/, (route) => route.abort(), { times: 1 });
  await send();
  await expect(dialog.getByRole("alert")).toContainText("We couldn't reach BeautyBOX");
  // Other words are another request. This one arrives, and its answer does not.
  await button(page, "Back").click();
  await field(page, "What is wrong with it? (optional)").fill("One tooth is broken.");
  await next(page);
  await loseAnswer(page);
  await send();
  await expect(dialog.getByRole("alert")).toContainText("We couldn't reach BeautyBOX");
  expect(keys).toHaveLength(2);
  expect(keys[1]).not.toBe(keys[0]);
  // The shopper gives up, and the page says that we have it.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(request(page)).toContainText("One tooth is broken.");
  expect(await requestsOf(order.id)).toHaveLength(1);

  // Asking again starts with what is left. Meanwhile the other item is asked for on another device.
  await button(page, "Ask for a return").click();
  await expect(dialog.getByRole("heading", { name: "What do you want to return?" })).toBeVisible();
  await expect(button(page, `One more ${comb}`)).toHaveCount(0);
  await button(page, `One more ${bag}`).click();
  await next(page);
  await next(page);
  await next(page);
  await sql("WITH r AS (INSERT INTO commerce.return_requests (order_id, reason, sealed, details, updated_at) VALUES ($1, 'DAMAGED', false, 'From the other phone', now()) RETURNING id) INSERT INTO commerce.return_request_lines (request_id, order_line_id, quantity) SELECT r.id, $2, 1 FROM r", [order.id, (await lineOf(order.id, bag)).id]);
  await send();
  await expect(dialog.getByRole("alert")).toHaveText(`${bag} can no longer be returned, or a return was already asked for.`);
  // The limits are read again under the open window, which now has nothing to offer.
  await expect(dialog.getByText("There is nothing else to return in this order.")).toBeVisible();
  await expect(button(page, `One more ${bag}`)).toHaveCount(0);
  await expect(button(page, "Continue")).toHaveCount(0);
  await dialogSound(page, "Ask for a return", "return-refused");
  await button(page, "Close").click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Returns" }).getByRole("heading", { name: "Returns" })).toBeFocused();
  await expect(request(page)).toContainText("From the other phone");
  await expect(button(page, "Ask for a return")).toHaveCount(0);
  shopper.expectClean([/ERR_FAILED.*return-requests/, refused(422, "return-requests")]);
});

test("closing the window before the limits are read again leaves the focus on Returns", async ({ page, context }) => {
  const shopper = guard(context);
  await page.setViewportSize(PHONE);
  const order = await deliveredOrder(page, [COMB]);
  const comb = await titleOf(COMB);
  const dialog = dialogOf(page);
  await button(page, "Ask for a return").click();
  await button(page, `One more ${comb}`).click();
  await next(page);
  await page.getByRole("radio", { name: "It is faulty" }).check();
  await next(page);
  await next(page);
  await sql("WITH r AS (INSERT INTO commerce.return_requests (order_id, reason, sealed, details, updated_at) VALUES ($1, 'DAMAGED', false, 'From the other phone', now()) RETURNING id) INSERT INTO commerce.return_request_lines (request_id, order_line_id, quantity) SELECT r.id, $2, 1 FROM r", [order.id, (await lineOf(order.id, comb)).id]);
  // The page is read again only when this test lets it.
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let held = 0;
  await page.route((url) => url.pathname === order.path, async (route) => {
    if (!route.request().headers().rsc) return route.fallback();
    held += 1;
    await released;
    await route.continue();
  });
  await dialog.getByRole("button", { name: "Ask for a return", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("can no longer be returned");
  await expect.poll(() => held).toBeGreaterThan(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(button(page, "Ask for a return")).toBeFocused();
  release();
  await expect(button(page, "Ask for a return")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Returns" }).getByRole("heading", { name: "Returns" })).toBeFocused();
  shopper.expectClean([refused(422, "return-requests")]);
});

// ---- 5. The switch -----------------------------------------------------------------------------------------

test("off, nobody can ask; what was asked before stays for the shopper and for staff, also after it is finished", async ({ page, context, browser }) => {
  test.setTimeout(300_000);
  const shopper = guard(context);
  const calls: string[] = [];
  page.on("request", (sent) => { if (sent.url().includes("return-requests")) calls.push(sent.url()); });
  await patchSettings({ return_requests_enabled: false });
  const order = await buy(page, [COMB, BAG]);
  await deliver(order.id);
  await page.goto(order.path);
  await expect(heading(page, `Order ${order.reference}`)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Returns" })).toHaveCount(0);
  await expect(text(page, /Ask for a return|You can ask for a return/)).toHaveCount(0);

  const staff = await staffPage(browser, "OPERATIONS");
  const ops = guard(staff.context);
  const menu = staff.page.getByRole("navigation", { name: "Staff" }).getByRole("link", { name: "Returns", exact: true });
  // The tests before this one may have asked, so what staff see when nobody ever has is in phase2-m4b-return-requests.test.ts.
  await staff.page.goto("/staff");

  // On in Settings, by the person who may change them. The line says what to do first.
  const admin = await browser.newContext({ baseURL: appOrigin(), reducedMotion: "reduce", viewport: { width: 1440, height: 900 }, extraHTTPHeaders: { "x-test-staff": await adminHeader() } });
  const settings = await admin.newPage();
  await settings.goto("/staff/settings");
  const box = settings.getByRole("checkbox", { name: /^Return requests: .*Approve the returns text first\./ });
  await expect(box).not.toBeChecked();
  await admin.close();

  await patchSettings({ return_requests_enabled: true });
  await page.reload();
  await askFor(page, await titleOf(COMB));
  await askFor(page, await titleOf(BAG));
  await patchSettings({ return_requests_enabled: false });
  await page.reload();
  await expect(request(page)).toContainText("Waiting for our answer");
  await expect(button(page, "Ask for a return")).toHaveCount(0);
  await expect(text(page, /You can ask for a return until/)).toHaveCount(0);
  await staff.page.reload();
  await menu.filter({ visible: true }).click();
  await expect(text(staff.page, /Return requests are off/)).toBeVisible();
  await expect(inQueue(staff.page, order.reference)).toHaveCount(2);
  // Support reads the queue and decides nothing.
  const support = await staffPage(browser, "SUPPORT");
  await support.page.goto("/staff/returns");
  await expect(inQueue(support.page, order.reference)).toHaveCount(2);
  await expect(support.page.getByRole("button", { name: /^(Approve|Decline|Record)/ })).toHaveCount(0);
  await support.context.close();

  await button(page, "Cancel request").first().click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel request" }).click();
  // While the question is open, the page behind it is hidden from every locator.
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(request(page)).toContainText("You cancelled this request.");
  await expectSaid(page, "You cancelled this request.");

  // The last one is declined while off. The shopper reads why, now and later, and can ask for nothing.
  await staff.page.reload();
  const last = staff.page.getByRole("dialog").filter({ visible: true });
  await act(staff.page, order.reference, "Decline", "Decline request", "We could not see the fault.");
  await expect(last).toHaveCount(0);
  // The page stays, and has the one just finished among the closed ones.
  await expect(inQueue(staff.page, order.reference)).toHaveCount(0);
  await expect(heading(staff.page, "Returns")).toBeVisible();
  await page.reload();
  const declined = page.getByRole("list", { name: "Your return requests" }).getByRole("listitem").filter({ hasText: "Not accepted" }).filter({ visible: true });
  await expect(declined).toContainText("Message from BeautyBOX");
  await expect(declined).toContainText("We could not see the fault.");
  await expect(page.getByRole("region", { name: "Returns" }).getByRole("button")).toHaveCount(0);
  await expect(text(page, /You can ask for a return until|nothing else to return/)).toHaveCount(0);
  await expectSoundAt(page, "order page with an answer while off", WIDTHS);
  await staff.page.goto("/staff/returns?state=DECLINED");
  await expect(inQueue(staff.page, order.reference).first()).toBeVisible();
  // The page itself is drawn on the server: a browser asks only when a shopper presses something.
  expect(calls).toHaveLength(3);
  shopper.expectClean();
  ops.expectClean();
  await staff.context.close();
});

// ---- 6. BeautyBOX and shop items in one request, and the shop's money --------------------------------------

test("a request with BeautyBOX and shop items takes two returns, and holds back that shop's money until then", async ({ page, context, browser }) => {
  test.setTimeout(480_000);
  const shopper = guard(context);
  await patchSettings({ return_requests_enabled: true, marketplace_enabled: true, same_day_cutoff_kigali: "23:59", shop_closing_buffer_minutes: 15, min_payout_rwf: 1_000 });
  const shop = await makeShop();
  // Two orders of the same shop: only the one with a request is held.
  const first = await buyMixed(page, [shop.slug]);
  const order = await buyMixed(page, [shop.slug, COMB], true);
  await deliver(first.id);
  await deliver(order.id);
  const net = Number((await sql<{ net: string }>("SELECT vendor_net_rwf AS net FROM commerce.vendor_orders WHERE order_id = $1 AND seller_id = $2", [order.id, shop.id]))[0]!.net);
  const comb = await titleOf(COMB);
  await page.goto(order.path);
  await button(page, "Ask for a return").click();
  await button(page, `One more ${shop.title}`).click();
  await button(page, `One more ${comb}`).click();
  await next(page);
  await page.getByRole("radio", { name: "It is the wrong item" }).check();
  await next(page);
  await field(page, "What is wrong with it? (optional)").fill("Private words of the shopper");
  await next(page);
  await dialogOf(page).getByRole("button", { name: "Ask for a return", exact: true }).click();
  await button(page, "Close").click();

  // The seller: how much waits, and nothing about who or why.
  const seller = await browser.newContext({ baseURL: appOrigin(), reducedMotion: "reduce", viewport: PHONE });
  await seller.addCookies([{ name: "bb_test_vendor", value: `${shop.authUserId}:aal1`, url: appOrigin(), httpOnly: true, sameSite: "Lax" }]);
  const sellerErrors = guard(seller);
  const money = await seller.newPage();
  await money.goto("/vendor/money");
  await expect(text(money, `${rwf(net)} waits for a return request.`)).toBeVisible();
  await expect(text(money, "BeautyBOX pays the rest to your payout account on the next payout day.")).toBeVisible();
  expect(await money.content()).not.toMatch(/Private words|WRONG_ITEM|wrong item|Demo Recipient/i);
  await expectSoundAt(money, "seller money with a hold", WIDTHS);

  // Finance: what is held beside the balance, and why less can be paid.
  const finance = await staffPage(browser, "FINANCE");
  const financeErrors = guard(finance.context);
  await finance.page.goto("/staff/finance");
  for (const width of WIDTHS) {
    await finance.page.setViewportSize({ width, height: 900 });
    await expect(finance.page.locator("li, tr").filter({ hasText: shop.name }).filter({ visible: true }).first()).toContainText(new RegExp(`Held for return requests\\s*${rwf(net)}`));
    await expectSoundAt(finance.page, "finance with a hold", [width]);
  }
  await button(finance.page, `Reserve payout for ${shop.name}`).click();
  const reserve = finance.page.getByRole("dialog").filter({ visible: true });
  await expect(reserve.getByText(`${rwf(net)} is held back for open return requests, so at most ${rwf(net)} can be paid now.`)).toBeVisible();
  await reserve.getByRole("button", { name: "Reserve payout", exact: true }).click();
  await expect(reserve).toHaveCount(0);
  expect((await sql<{ amount: string }>("SELECT amount_rwf AS amount FROM commerce.vendor_payouts WHERE seller_id = $1", [shop.id])).map((r) => Number(r.amount))).toEqual([net]);

  // Two returns: each has its own button, and the second one stays in view until it is recorded.
  const staff = await staffPage(browser, "OPERATIONS", PHONE);
  const ops = guard(staff.context);
  await staff.page.goto("/staff/returns");
  const row = inQueue(staff.page, order.reference);
  await expect(row).toContainText("This request takes two returns: one for the BeautyBOX items and one for the shop items.");
  const recordOne = async (name: string, disposition: string) => {
    await row.getByRole("button", { name, exact: true }).click();
    const dialog = dialogOf(staff.page, "Record this return");
    await dialog.getByRole("radio", { name: disposition }).check();
    await dialog.getByLabel("Note about the items").fill("Checked.");
    await dialog.getByRole("button", { name: "Review refund" }).click();
    await dialog.getByRole("button", { name: "Record return", exact: true }).click();
    await expect(dialog.getByText("Return recorded", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(dialog).toHaveCount(0);
  };
  await recordOne("Record this return: BeautyBOX items", "Write off");
  await expect(row).toContainText("A part of this request is recorded. The rest is still to record.");
  await expect(row).toContainText("1 of 1 recorded");
  await expectSoundAt(staff.page, "staff returns half recorded", WIDTHS);
  await page.reload();
  await expect(request(page)).toContainText("We have received a part of this return. The refund for that part shows under Refunds once it is approved.");
  await expect(button(page, "Cancel request")).toHaveCount(0);
  await recordOne("Record this return", "Return to the shop");
  await expect(row).toHaveCount(0);
  expect(await requestsOf(order.id)).toMatchObject([{ state: "COMPLETED" }]);
  await money.reload();
  await expect(money.getByText(/waits for a return request/)).toHaveCount(0);

  shopper.expectClean();
  sellerErrors.expectClean();
  financeErrors.expectClean();
  ops.expectClean();
  await Promise.all([seller.close(), finance.context.close(), staff.context.close()]);
});

/** `again`: this browser has bought before, so checkout starts from the place it used then. */
async function buyMixed(page: Page, slugs: string[], again = false) {
  for (const slug of slugs) await addSimpleToCart(page, slug);
  await page.goto("/cart");
  await page.getByRole("button", { name: "Continue to checkout" }).filter({ visible: true }).click();
  await expect(page.getByRole("heading", { name: "Your details" }).filter({ visible: true })).toBeVisible();
  await page.getByLabel("Recipient name").filter({ visible: true }).fill("Demo Recipient");
  await page.getByLabel("Delivery phone").filter({ visible: true }).fill("0788 555 111");
  await page.getByLabel("E-mail address").filter({ visible: true }).fill("buyer@example.com");
  await page.getByRole("button", { name: "Continue to delivery" }).filter({ visible: true }).click();
  if (!again) {
    await page.getByLabel(/Search for a place/).filter({ visible: true }).fill("Kimironko");
    await page.getByRole("button", { name: /Kimironko/ }).filter({ visible: true }).first().click();
  }
  await expect(page.getByRole("status").filter({ hasText: "Pin set to" }).filter({ visible: true })).toBeVisible();
  await page.getByRole("button", { name: "Continue to payment" }).filter({ visible: true }).click();
  await expect(page.getByRole("heading", { name: "Review and pay" }).filter({ visible: true })).toBeVisible();
  await pay(page, "+250788123000");
  return confirmed(page);
}

// ---- 7. 200% zoom ------------------------------------------------------------------------------------------

test("every screen of a return works at 200% zoom", async ({ page, browser }) => {
  test.setTimeout(300_000);
  const order = await deliveredOrder(page);
  const zoom = { baseURL: appOrigin(), reducedMotion: "reduce" as const, viewport: { width: 720, height: 450 }, deviceScaleFactor: 2 };
  const context = await browser.newContext({ ...zoom, storageState: await page.context().storageState() });
  const shopper = guard(context);
  const zoomed = await context.newPage();
  await zoomed.goto(order.path);
  await button(zoomed, "Ask for a return").click();
  await button(zoomed, `One more ${await titleOf(COMB)}`).click();
  await dialogSound(zoomed, "Ask for a return", "zoom-items", []);
  await next(zoomed);
  await zoomed.getByRole("radio", { name: "It is faulty" }).check();
  await next(zoomed);
  await next(zoomed);
  await dialogSound(zoomed, "Ask for a return", "zoom-summary", []);
  await dialogOf(zoomed).getByRole("button", { name: "Ask for a return", exact: true }).click();
  await button(zoomed, "Close").click();
  await expectSoundAt(zoomed, "order page at 200%", []);

  const id = randomUUID();
  await sql("INSERT INTO commerce.staff_members (auth_user_id, email, display_name, role) VALUES ($1, $2, 'E2E zoom', 'OPERATIONS')", [id, `${id}@example.test`]);
  const staffContext = await browser.newContext({ ...zoom, extraHTTPHeaders: { "x-test-staff": `${id}:aal2` } });
  const ops = guard(staffContext);
  const staff = await staffContext.newPage();
  await staff.goto("/staff/returns");
  await expectSoundAt(staff, "staff returns at 200%", []);
  await inQueue(staff, order.reference).getByRole("button", { name: "Record this return" }).click();
  await dialogSound(staff, "Record this return", "zoom-record", []);
  shopper.expectClean();
  ops.expectClean();
  await Promise.all([context.close(), staffContext.close()]);
});
