import type { Browser, Locator, Page } from "@playwright/test";
import {
  accountShop, address, button, expectSound, expectSoundAt, field, finishSignIn, guard, heading, link, patchSettings, refused, signIn, sql, text,
} from "./account-helpers";
import { expect, test } from "./fixtures";
import { addSimpleToCart, adminHeader, appOrigin, axeViolations, pay } from "./helpers";
import { awayFromKigaliMidnight, makeShop, type Shop } from "./shop-helpers";

// Phase 2 M4b, Task 8A (DR-204, DR-205): verified reviews, from the order page to the public list and Staff →
// Reviews. The shops, the orders and the people are synthetic rows of the local TEST database; a delivery is
// written there too, because this file is not about dispatch.

accountShop();
test.use({ viewport: { width: 390, height: 780 }, contextOptions: { reducedMotion: "reduce" } });
test.beforeEach(() => patchSettings({ reviews_enabled: true, marketplace_enabled: true, same_day_cutoff_kigali: "23:59", shop_closing_buffer_minutes: 15 }));
test.afterEach(() => sql(`UPDATE commerce.sellers SET visible_to_shoppers = false WHERE slug LIKE 'e2e-m3b2-%'`));

const WIDTHS = [320, 390, 768, 1440];
const WORDS = "Soft skin after one week, and it smells of honey.";
const PENDING = "Your stars count now. Your words show after we check them.";

// ---- What a test starts from ---------------------------------------------------------------------------------

/** One item of each shop, paid. Set the test's time limit before it: around midnight it waits, and adds that to the limit. */
async function buyFrom(page: Page, shops: Shop[]): Promise<string> {
  await awayFromKigaliMidnight();
  for (const shop of shops) await addSimpleToCart(page, shop.productSlug);
  await page.goto("/cart");
  await button(page, "Continue to checkout").click();
  await expect(heading(page, "Your details")).toBeVisible();
  await field(page, "Recipient name").fill("Demo Recipient");
  await field(page, "Delivery phone").fill("0788 555 111");
  const email = page.getByLabel("E-mail address").filter({ visible: true });
  if ((await email.inputValue()) === "") await email.fill("buyer@example.com");
  await button(page, "Continue to delivery").click();
  await page.getByLabel(/Search for a place/).filter({ visible: true }).fill("Kimironko");
  await button(page, /Kimironko/).first().click();
  await expect(page.getByRole("status").filter({ hasText: "Pin set to" }).filter({ visible: true })).toBeVisible();
  await button(page, "Continue to payment").click();
  await expect(heading(page, "Review and pay")).toBeVisible();
  await pay(page, "+250788123000");
  await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/, { timeout: 90_000 });
  return new URL(page.url()).pathname.slice(8);
}
async function deliver(orderId: string, daysAgo = 1) {
  const at = `now() - interval '${daysAgo} days'`;
  await sql(`UPDATE commerce.vendor_orders SET state = 'DELIVERED', delivered_confirmed_at = ${at} WHERE order_id = $1`, [orderId]);
  await sql(`UPDATE commerce.fulfillments SET state = 'DELIVERED', delivered_at = ${at}, delivered_confirmed_at = ${at} WHERE order_id = $1`, [orderId]);
  await sql(`UPDATE commerce.orders SET state = 'DELIVERED' WHERE id = $1`, [orderId]);
}
/** A signed-in shopper on the page of a delivered order of one item from each shop. */
async function delivered(page: Page, shops: Shop[], email = address()) {
  await signIn(page, email);
  const orderId = await buyFrom(page, shops);
  await deliver(orderId);
  await page.goto(`/orders/${orderId}`);
  await expect(card(page)).toBeVisible();
  return { orderId, email, path: `/orders/${orderId}` };
}
async function staffPage(browser: Browser, viewport = { width: 1300, height: 900 }) {
  const context = await browser.newContext({ baseURL: appOrigin(), reducedMotion: "reduce", viewport, extraHTTPHeaders: { "x-test-staff": await adminHeader() } });
  return { context, page: await context.newPage() };
}
type Row = { id: string; stars: number; body: string | null; rating_state: string; text_state: string; version: number; removed_at: Date | null };
const productReview = async (orderId: string, title: string) =>
  (await sql<Row>(
    `SELECT r.* FROM commerce.product_reviews r JOIN commerce.order_lines l ON l.id = r.order_line_id WHERE l.order_id = $1 AND l.title = $2`, [orderId, title],
  ))[0]!;

// ---- What is on the screen -------------------------------------------------------------------------------------

const card = (page: Page) => page.getByRole("region", { name: "Reviews", exact: true }).filter({ visible: true });
const drawer = (page: Page) => page.getByRole("dialog").filter({ visible: true });
const inside = (where: Locator, value: string | RegExp) => where.getByText(value, { exact: typeof value === "string" }).filter({ visible: true });
const press = (where: Locator, name: string | RegExp) => where.getByRole("button", { name }).filter({ visible: true }).click();
const star = (page: Page, name: string) => drawer(page).getByRole("radio", { name, exact: true }).filter({ visible: true });
const writeOf = (page: Page, title: string) => button(page, `Write a review of ${title}`);
const editOf = (page: Page, title: string) => button(page, `Edit your review of ${title}`);
/** The requests of the page for reviews. */
function reviewCalls(page: Page) {
  const seen: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/v1/") && pathname.includes("reviews")) seen.push(`${request.method()} ${pathname}`);
  });
  return seen;
}
/** An open dialog at every width: it fits, axe finds nothing, and its targets are 44 px or more. */
async function expectDialogSound(page: Page, where: string, widths = WIDTHS) {
  const own = page.viewportSize()!;
  for (const width of [...widths, own.width]) {
    await page.setViewportSize({ width, height: own.height });
    await expectSound(page, `${where} at ${width} px`);
    const box = (await drawer(page).boundingBox())!;
    expect(box.x, `${where} at ${width} px`).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(own.height + 1);
    const small = await drawer(page).evaluate((dialog) =>
      [...dialog.querySelectorAll<HTMLElement>("button, input, textarea")]
        .map((el) => ({ name: el.textContent || el.id, height: (el.closest("label") ?? el).getBoundingClientRect().height }))
        .filter((el) => el.height < 44));
    expect(small, `${where} at ${width} px: targets under 44 px`).toEqual([]);
  }
}
const staffList = (page: Page, name: string) => page.getByRole("region", { name, exact: true }).filter({ visible: true });

// ---- The whole way ---------------------------------------------------------------------------------------------

test("a review goes from the order through the staff check to the public page, is reported, kept, hidden and shown again", async ({ page, context, browser }) => {
  test.setTimeout(240_000);
  const errors = guard(context);
  const shop = await makeShop("Kigali Glow");
  const { orderId, path } = await delivered(page, [shop]);
  await expect(card(page).getByRole("listitem")).toHaveCount(2);
  await expectSoundAt(page, "order page with reviews", WIDTHS);

  // One thing at a time: the product, then the shop.
  await writeOf(page, shop.productTitle).click();
  await expect(drawer(page).getByRole("heading", { name: `Write a review of ${shop.productTitle}` })).toBeFocused();
  await expect(inside(drawer(page), "1 of 2")).toBeVisible();
  await expect(inside(drawer(page), /Do not write phone numbers, e-mail addresses, links or order numbers\./)).toBeVisible();
  await expect(drawer(page).getByRole("radiogroup", { name: "Your stars" }).getByRole("radio")).toHaveCount(5);
  await expectDialogSound(page, "review drawer");

  await press(drawer(page), "Send review");
  await expect(inside(drawer(page), "Choose 1 to 5 stars.")).toBeVisible();
  await expect(star(page, "1 star, very bad")).toBeFocused();
  await star(page, "4 stars, good").check();
  await expect(inside(drawer(page), "4 stars, good").last()).toBeVisible();
  await field(page, "Your words (optional)").fill(WORDS);
  await expect(inside(drawer(page), `${WORDS.length} of 1000 characters`)).toBeVisible();
  await field(page, "Your name (optional)").fill("Amina");
  await expect(inside(drawer(page), "Shown only together with your words, after we check them. Leave it empty to stay unnamed.")).toBeVisible();
  await press(drawer(page), "Send review");

  await expect(drawer(page).getByRole("heading", { name: `Write a review of ${shop.name}` })).toBeFocused();
  await expect(inside(drawer(page), /Your last review is saved\./)).toBeVisible();
  await star(page, "5 stars, very good").check();
  await press(drawer(page), "Send review");
  await expect(drawer(page)).toHaveCount(0);
  await expect(inside(card(page), "Thank you for your review.")).toBeVisible();
  await expect(inside(card(page), PENDING)).toBeVisible();
  await expect(inside(card(page), "Your review is public.")).toBeVisible();
  await expect(editOf(page, shop.productTitle)).toBeVisible();
  await expectSoundAt(page, "order page with two reviews", WIDTHS);

  // The stars are public at once; the words and the name are not.
  await page.goto(`/products/${shop.productSlug}`);
  const reviews = page.getByRole("region", { name: "Reviews", exact: true }).filter({ visible: true });
  await expect(link(page, /4\.0 out of 5 stars from 1 customer/)).toBeVisible();
  await expect(inside(reviews, "Verified buyer")).toBeVisible();
  await expect(inside(reviews, "Verified purchase")).toBeVisible();
  await expect(reviews.getByText("4 out of 5 stars", { exact: true })).toBeAttached();
  await expect(text(page, WORDS)).toHaveCount(0);

  const staff = await staffPage(browser);
  const staffErrors = guard(staff.context);
  await staff.page.goto("/staff");
  await link(staff.page, "Reviews").click();
  await expect(heading(staff.page, "Reviews")).toBeVisible();
  const waiting = staffList(staff.page, "Reviews to check").getByRole("row").filter({ hasText: shop.productTitle });
  const [{ reference }] = (await sql<{ reference: string }>("SELECT reference FROM commerce.orders WHERE id = $1", [orderId])) as [{ reference: string }];
  for (const shown of [WORDS, "Name: Amina", shop.productTitle, `Product of ${shop.name}`, reference, "Words wait for a check"])
    await expect(waiting).toContainText(shown);
  await expectSoundAt(staff.page, "staff reviews, waiting", WIDTHS);
  await waiting.getByRole("button", { name: /^Publish words: / }).click();
  await drawer(staff.page).getByRole("button", { name: "Publish words", exact: true }).click();
  await expect(inside(drawer(staff.page), "Required.")).toBeVisible();
  await drawer(staff.page).getByLabel("Reason", { exact: true }).fill("Nothing private in it");
  await drawer(staff.page).getByRole("button", { name: "Publish words", exact: true }).click();
  await expect(text(staff.page, "The words are public.")).toBeVisible();
  await expect(waiting).toHaveCount(0);

  await page.reload();
  await expect(inside(reviews, WORDS)).toBeVisible();
  await expect(inside(reviews, "Amina")).toBeVisible();
  await expect(inside(reviews, new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "Africa/Kigali" }).format(new Date()))).toBeVisible();
  await expectSoundAt(page, "product page with a review", WIDTHS);

  // Anybody can report it, and it stays until staff decide.
  await press(reviews, /^Report the review by Amina/);
  const reasons = ["Not about this product", "Offensive", "Private information", "Looks fake", "Something else"];
  expect((await drawer(page).locator("label").allInnerTexts()).map((label) => label.trim())).toEqual(reasons);
  await expectDialogSound(page, "report dialog");
  await press(drawer(page), "Send report");
  await expect(inside(drawer(page), "Choose a reason.")).toBeVisible();
  await drawer(page).getByRole("radio", { name: "Looks fake" }).check();
  await press(drawer(page), "Send report");
  await expect(inside(drawer(page), "Thank you. Our team will look at it.")).toBeVisible();
  await press(drawer(page), "Close");
  await expect(reviews.getByRole("button", { name: /^Report the review by Amina/ })).toBeFocused();
  await expect(inside(reviews, WORDS)).toBeVisible();

  await link(staff.page, "Reported").click();
  const reported = staffList(staff.page, "Reported reviews").getByRole("row").filter({ hasText: shop.productTitle });
  await expect(reported).toContainText("1 open: Looks fake");
  // What is already so is one button, whatever the server calls it.
  await expect(reported.getByRole("button")).toHaveText(["Hide words", "Hide review", "Keep as it is"]);
  await reported.getByRole("button", { name: /^Keep as it is/ }).click();
  await drawer(staff.page).getByLabel("Reason", { exact: true }).fill("A real purchase");
  await drawer(staff.page).getByRole("button", { name: "Keep as it is", exact: true }).click();
  await expect(reported).toHaveCount(0);
  await page.reload();
  await expect(inside(reviews, WORDS)).toBeVisible();

  await link(staff.page, "All").click();
  const all = staffList(staff.page, "All reviews").getByRole("row").filter({ hasText: `Product of ${shop.name}` });
  await expect(all.getByRole("button")).toHaveText(["Hide words", "Hide review"]);
  await expectSoundAt(staff.page, "staff reviews, all", WIDTHS);
  const decide = async (label: string) => {
    await all.getByRole("button", { name: new RegExp(`^${label}: `) }).click();
    await drawer(staff.page).getByLabel("Reason", { exact: true }).fill("Checked by staff");
    await drawer(staff.page).getByRole("button", { name: label, exact: true }).click();
    await expect(drawer(staff.page)).toHaveCount(0);
  };
  await decide("Hide review");
  await expect(all).toContainText("Review hidden");
  await page.reload();
  await expect(inside(reviews, "No reviews yet")).toBeVisible();
  await expect(link(page, /out of 5 stars/)).toHaveCount(0);
  await expectSoundAt(page, "product page without reviews", WIDTHS);
  await page.goto(path);
  await expect(inside(card(page), "This review is not shown.")).toBeVisible();
  // Until the list is read again nothing can be decided about this review: the new list would close the dialog.
  let list = () => {};
  const held = new Promise<void>((resolve) => (list = resolve));
  await staff.page.route((url) => url.pathname === "/staff/reviews", async (route) => {
    await held;
    await route.continue();
  });
  await decide("Show again");
  for (const old of await all.getByRole("button").all()) await expect(old).toBeDisabled();
  list();
  await decide("Hide words");
  await page.reload();
  await expect(inside(card(page), "Your stars count. Your words are not shown.")).toBeVisible();
  errors.expectClean();
  staffErrors.expectClean();
  await staff.context.close();
});

test("the shop's page shows what customers say about the shop", async ({ page, context }) => {
  test.setTimeout(120_000);
  const errors = guard(context);
  const shop = await makeShop("Kigali Glow");
  await page.goto(`/shops/${shop.slug}`);
  const reviews = page.getByRole("region", { name: `Reviews of ${shop.name}` }).filter({ visible: true });
  await expect(inside(reviews, "New shop")).toBeVisible();
  await expectSoundAt(page, "new shop", WIDTHS);

  await delivered(page, [shop]);
  await writeOf(page, shop.name).click();
  await star(page, "3 stars, okay").check();
  await press(drawer(page), "Send review");
  // The product is asked for next; the shopper stops here.
  await press(drawer(page), "Skip");
  await expect(inside(card(page), "Thank you for your review.")).toBeVisible();
  await expect(writeOf(page, shop.productTitle)).toBeVisible();

  await page.goto(`/shops/${shop.slug}`);
  // Read aloud, the number says what it counts: in the shop's facts as in its reviews.
  await expect(page.getByRole("listitem").filter({ visible: true }).getByText("3.0 out of 5 stars from 1 customer", { exact: true })).toBeVisible();
  await expect(inside(reviews, "Verified buyer")).toBeVisible();
  await expect(text(page, "New shop")).toHaveCount(0);
  await expectSoundAt(page, "shop with a review", WIDTHS);
  await press(reviews, /^Report the review/);
  await expect(drawer(page).getByRole("radio", { name: "Not about this shop" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.goto("/shops");
  await expect(page.getByRole("listitem").filter({ hasText: shop.name }).filter({ visible: true }).first()).toContainText("3.0 out of 5 stars from 1 customer");
  errors.expectClean();
});

// ---- Changing, losing and removing -------------------------------------------------------------------------------

test("an edit goes back to the check, and a review that changed elsewhere keeps what is typed", async ({ page, context }) => {
  test.setTimeout(120_000);
  const errors = guard(context);
  const shop = await makeShop("Kigali Glow");
  const { orderId } = await delivered(page, [shop]);
  await writeOf(page, shop.productTitle).click();
  await star(page, "5 stars, very good").check();
  await field(page, "Your words (optional)").fill(WORDS);
  await press(drawer(page), "Send review");
  await press(drawer(page), "Close");
  await sql("UPDATE commerce.product_reviews SET text_state = 'PUBLISHED', version = version + 1 WHERE id = $1", [(await productReview(orderId, shop.productTitle)).id]);

  // The page still holds the version from before the staff check.
  await editOf(page, shop.productTitle).click();
  await expect(drawer(page).getByRole("heading", { name: `Edit your review of ${shop.productTitle}` })).toBeVisible();
  await expect(star(page, "5 stars, very good")).toBeChecked();
  await expect(field(page, "Your words (optional)")).toHaveValue(WORDS);
  await expect(drawer(page).getByRole("button", { name: "Skip" })).toHaveCount(0);
  await star(page, "2 stars, bad").check();
  await field(page, "Your words (optional)").fill("It melted in the sun.");
  // Reading it again fails too: sending it now would only be refused again, so the shopper hears what went wrong.
  await page.route(new RegExp(`/api/v1/orders/${orderId}/reviews$`), (route) => route.abort(), { times: 1 });
  await press(drawer(page), "Send review");
  await expect(drawer(page).getByRole("alert").filter({ visible: true })).toContainText("We couldn't reach BeautyBOX");
  await expect(inside(drawer(page), "This review changed since you opened it.")).toHaveCount(0);
  await expect(field(page, "Your words (optional)")).toHaveValue("It melted in the sun.");
  await press(drawer(page), "Send review");
  await expect(inside(drawer(page), "This review changed since you opened it.")).toBeVisible();
  await expectSound(page, "review changed elsewhere");
  await expect(star(page, "2 stars, bad")).toBeChecked();
  await expect(field(page, "Your words (optional)")).toHaveValue("It melted in the sun.");
  expect((await productReview(orderId, shop.productTitle)).body).toBe(WORDS);
  await press(drawer(page), "Send review");
  await expect(inside(card(page), "Thank you for your review.")).toBeVisible();
  await expect(inside(card(page), PENDING)).toBeVisible();
  expect(await productReview(orderId, shop.productTitle)).toMatchObject({ stars: 2, body: "It melted in the sun.", text_state: "PENDING", version: 3 });
  errors.expectClean([refused(409, "/reviews/products/"), /ERR_FAILED.*\/reviews/]);
});

test("typed words survive a failed save and a closed drawer, and nothing of them stays after a sign-out", async ({ page, context }) => {
  test.setTimeout(120_000);
  const errors = guard(context);
  const shop = await makeShop("Kigali Glow");
  const { orderId } = await delivered(page, [shop]);
  await writeOf(page, shop.productTitle).click();
  await star(page, "4 stars, good").check();
  await field(page, "Your words (optional)").fill("Call me on 0788 123 456");
  await press(drawer(page), "Send review");
  await expect(inside(drawer(page), "Take out phone numbers, e-mail addresses, links and order numbers.")).toBeVisible();
  await expect(field(page, "Your words (optional)")).toBeFocused();
  await expectSound(page, "refused words");
  await field(page, "Your words (optional)").fill("a".repeat(1001));
  await press(drawer(page), "Send review");
  await expect(inside(drawer(page), "Use 1000 characters or fewer.")).toBeVisible();
  // Counted as the server does: spaces in a row are one, and what cannot be seen is none.
  await field(page, "Your words (optional)").fill(`${"a".repeat(990)}     b\u200B\u200B\n\n\n\nc`);
  await expect(inside(drawer(page), "995 of 1000 characters")).toBeVisible();
  await expect(inside(drawer(page), "Use 1000 characters or fewer.")).toHaveCount(0);
  await field(page, "Your words (optional)").fill(`${"a".repeat(990)}${" ".repeat(20)}b`);
  await field(page, "Your name (optional)").fill(`Amina${" ".repeat(40)}K`);
  // Refused by the server for another reason than the length, which is what the drawer would have stopped.
  let refuse = true;
  await page.route("**/reviews/products/*", async (route) => {
    if (!refuse) return route.fallback();
    refuse = false;
    await route.abort("connectionreset");
  });
  await press(drawer(page), "Send review");
  await expect(inside(drawer(page), /We couldn't reach BeautyBOX/)).toBeVisible();
  await expect(inside(drawer(page), /characters or fewer\./)).toHaveCount(0);
  await field(page, "Your name (optional)").fill("");
  await field(page, "Your words (optional)").fill(WORDS);

  // The server saves it and the answer gets lost: the same press again does not write a second one.
  const keys: (string | undefined)[] = [];
  let lost = false;
  let answer = () => {};
  const sending = new Promise<void>((resolve) => (answer = resolve));
  await page.route("**/reviews/products/*", async (route) => {
    keys.push(route.request().headers()["idempotency-key"]);
    if (lost) return route.fallback();
    lost = true;
    await route.fetch();
    await sending;
    await route.abort("connectionreset");
  });
  await press(drawer(page), "Send review");
  // Until the answer is there nothing closes or skips the form: a late answer would open it again.
  for (const name of ["Close", "Skip"]) await expect(drawer(page).getByRole("button", { name })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(drawer(page)).toBeVisible();
  // Nor can what is being sent be changed: the saved review would not be what the shopper reads.
  for (const label of ["Your words (optional)", "Your name (optional)"]) {
    await expect(field(page, label)).toHaveAttribute("readonly");
    await field(page, label).focus();
    await page.keyboard.type("later");
  }
  await expect(drawer(page).getByRole("radiogroup", { name: "Your stars" })).toHaveAttribute("aria-readonly", "true");
  await star(page, "1 star, very bad").click({ force: true });
  await expect(star(page, "4 stars, good")).toBeChecked();
  await expect(field(page, "Your words (optional)")).toHaveValue(WORDS);
  await expect(field(page, "Your name (optional)")).toHaveValue("");
  answer();
  await expect(inside(drawer(page), /We couldn't reach BeautyBOX/)).toBeVisible();
  await expect(field(page, "Your words (optional)")).toHaveValue(WORDS);
  await press(drawer(page), "Close");
  await writeOf(page, shop.productTitle).click();
  await expect(field(page, "Your words (optional)")).toHaveValue(WORDS);
  await expect(field(page, "Your words (optional)")).not.toHaveAttribute("readonly");
  // Skipped to the shop and back: the try is still known by its key, so it is their own review and no conflict.
  await press(drawer(page), "Skip");
  await expect(drawer(page).getByRole("heading", { name: `Write a review of ${shop.name}` })).toBeFocused();
  await press(drawer(page), "Close");
  await writeOf(page, shop.productTitle).click();
  await press(drawer(page), "Send review");
  await expect(drawer(page).getByRole("heading", { name: `Write a review of ${shop.name}` })).toBeFocused();
  expect(keys).toEqual([keys[0], keys[0]]);
  expect(keys[0]).toBeTruthy();
  expect(await productReview(orderId, shop.productTitle)).toMatchObject({ stars: 4, body: WORDS, version: 1 });

  await field(page, "Your words (optional)").fill("Words about the shop that are not sent");
  await press(drawer(page), "Close");
  const kept = () => page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
  expect(await kept()).not.toContain("not sent");
  await page.goto("/account");
  await button(page, "Sign out").click();
  await expect(text(page, "You are signed out.")).toBeVisible();
  expect(await kept()).not.toMatch(/not sent|honey/);
  await page.goBack();
  await expect(text(page, /not sent|honey/)).toHaveCount(0);
  errors.expectClean([refused(422, "/reviews/products/"), /ERR_CONNECTION_RESET/]);
});

test("words typed in an open drawer go when the shopper signs out, or somebody else signs in, in another tab", async ({ page, context }) => {
  test.setTimeout(180_000);
  const errors = guard(context);
  const shop = await makeShop("Kigali Glow");
  const { orderId, path } = await delivered(page, [shop]);
  const typed = async () => {
    await writeOf(page, shop.productTitle).click();
    await star(page, "4 stars, good").check();
    await field(page, "Your words (optional)").fill("Words that nobody else may read");
    await field(page, "Your name (optional)").fill("Private Person");
  };
  /** The first tab was not touched: it loads again by itself. */
  const goneAfter = async (elsewhere: () => Promise<void>) => {
    const again = page.waitForEvent("load");
    await elsewhere();
    await again;
    await expect(heading(page, /./).first()).toBeVisible();
    await expect(drawer(page)).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.outerHTML + JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))).not.toMatch(/nobody else may read|Private Person/);
    await expect(page.locator("textarea").filter({ visible: true })).toHaveCount(0);
  };

  await typed();
  const second = await context.newPage();
  await second.goto("/account");
  await goneAfter(async () => {
    await button(second, "Sign out").click();
    await expect(text(second, "You are signed out.")).toBeVisible();
  });
  await expect(text(page, "You are signed out.")).toBeVisible();
  expect(await sql("SELECT id FROM commerce.product_reviews r WHERE r.order_line_id IN (SELECT id FROM commerce.order_lines WHERE order_id = $1)", [orderId])).toEqual([]);

  // Somebody else signs in over the open sign-in of the first one.
  const [first, next] = [address("first"), address("next")];
  await second.goto("/login");
  await signIn(page, first);
  const own = await buyFrom(page, [shop]);
  await deliver(own);
  await page.goto(`/orders/${own}`);
  await typed();
  await goneAfter(() => finishSignIn(second, next, `${appOrigin()}/account`));
  await expect(text(page, "You are signed out.")).toHaveCount(0);
  await expect(text(page, first)).toHaveCount(0);
  await page.goto(path);
  await expect(text(page, /nobody else may read/)).toHaveCount(0);
  errors.expectClean([refused(404, "/orders/")]);
});

test("a removed review is gone and can be written again", async ({ page, context }) => {
  test.setTimeout(120_000);
  const errors = guard(context);
  const shop = await makeShop("Kigali Glow");
  const { orderId, path } = await delivered(page, [shop]);
  await writeOf(page, shop.productTitle).click();
  await star(page, "1 star, very bad").check();
  await field(page, "Your words (optional)").fill(WORDS);
  // The answer to the first try gets lost, after the server saved it: the second try is the same one, by its key.
  const keys: (string | undefined)[] = [];
  await page.route("**/reviews/products/*", async (route) => {
    if (route.request().method() !== "PUT" || keys.push(route.request().headers()["idempotency-key"]) > 1) return route.fallback();
    await route.fetch();
    await route.abort("connectionreset");
  });
  await press(drawer(page), "Send review");
  await expect(inside(drawer(page), /We couldn't reach BeautyBOX/)).toBeVisible();
  await press(drawer(page), "Send review");
  await expect(drawer(page).getByRole("heading", { name: `Write a review of ${shop.name}` })).toBeFocused();
  expect(keys).toEqual([keys[0], keys[0]]);
  expect(keys[0]).toBeTruthy();
  await press(drawer(page), "Close");

  const remove = button(page, `Remove your review of ${shop.productTitle}`);
  const asks = page.getByRole("alertdialog").filter({ visible: true });
  await remove.click();
  await expect(asks.getByRole("heading", { name: "Remove your review?" })).toBeVisible();
  await expect(inside(asks, "Your stars stop counting.")).toBeVisible();
  await expectSoundAt(page, "remove a review", WIDTHS);
  await press(asks, "Keep it");
  await expect(remove).toBeFocused();
  await remove.click();
  await press(asks, "Remove review");
  await expect(inside(card(page), "Your review is removed.")).toBeVisible();
  await expect(writeOf(page, shop.productTitle)).toBeVisible();
  expect(await productReview(orderId, shop.productTitle)).toMatchObject({ body: null, version: 2, removed_at: expect.any(Date) });

  // From the same page, and again after a reload: the save names the version that the removal made.
  await writeOf(page, shop.productTitle).click();
  await expect(star(page, "1 star, very bad")).not.toBeChecked();
  await expect(field(page, "Your words (optional)")).toHaveValue("");
  await star(page, "4 stars, good").check();
  await press(drawer(page), "Send review");
  await press(drawer(page), "Close");
  expect(await productReview(orderId, shop.productTitle)).toMatchObject({ stars: 4, version: 3, removed_at: null });
  await remove.click();
  await press(asks, "Remove review");
  await expect(inside(card(page), "Your review is removed.")).toBeVisible();
  await page.goto(path);
  await writeOf(page, shop.productTitle).click();
  await star(page, "5 stars, very good").check();
  await press(drawer(page), "Send review");
  await press(drawer(page), "Close");
  expect(await productReview(orderId, shop.productTitle)).toMatchObject({ stars: 5, version: 5, removed_at: null });
  errors.expectClean([/ERR_CONNECTION_RESET/]);
});

test("the stars and the whole form work with the keyboard only", async ({ page, context }) => {
  test.setTimeout(120_000);
  const errors = guard(context);
  const shop = await makeShop("Kigali Glow");
  const { orderId } = await delivered(page, [shop]);
  await writeOf(page, shop.productTitle).focus();
  await page.keyboard.press("Enter");
  await expect(drawer(page).getByRole("heading")).toBeFocused();
  await page.keyboard.press("Tab"); // the close button
  await page.keyboard.press("Tab");
  await expect(star(page, "1 star, very bad")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(star(page, "3 stars, okay")).toBeChecked();
  await page.keyboard.press("ArrowLeft");
  await expect(star(page, "2 stars, bad")).toBeChecked();
  const ring = await star(page, "2 stars, bad").evaluate((input) => getComputedStyle(input.closest("label")!).outlineStyle);
  expect(ring, "the focus shows on the star").toBe("solid");
  await page.keyboard.press("Tab");
  await page.keyboard.type("Too oily for me");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(drawer(page).getByRole("button", { name: "Send review" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(drawer(page).getByRole("heading", { name: `Write a review of ${shop.name}` })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(drawer(page)).toHaveCount(0);
  await expect(inside(card(page), "Thank you for your review.")).toBeVisible();
  expect(await productReview(orderId, shop.productTitle)).toMatchObject({ stars: 2, body: "Too oily for me" });
  // Closed without a review, the focus is back where it was.
  await writeOf(page, shop.name).focus();
  await page.keyboard.press("Enter");
  await expect(drawer(page).getByRole("heading")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(writeOf(page, shop.name)).toBeFocused();

  // 1280 x 800 at 200% zoom: the form scrolls inside the drawer and its last button can be reached.
  await page.setViewportSize({ width: 640, height: 400 });
  await writeOf(page, shop.name).click();
  await expectDialogSound(page, "review drawer at 200% zoom", []);
  // A phone at 200% zoom: all five stars are on the screen.
  await page.setViewportSize({ width: 195, height: 422 });
  await expectDialogSound(page, "review drawer on a phone at 200% zoom", []);
  for (const name of ["1 star, very bad", "2 stars, bad", "3 stars, okay", "4 stars, good", "5 stars, very good"]) {
    const box = (await star(page, name).boundingBox())!;
    expect(box.x, name).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, name).toBeLessThanOrEqual(195);
    expect(box.width, name).toBeGreaterThanOrEqual(44);
    expect(box.height, name).toBeGreaterThanOrEqual(44);
  }
  await star(page, "4 stars, good").check();
  await press(drawer(page), "Send review");
  await expect(inside(card(page), "Thank you for your review.")).toBeVisible();
  errors.expectClean();
});

// ---- Who may, and who may not -------------------------------------------------------------------------------------

test("a seller cannot review their own shop, and a late order says why", async ({ page, context }) => {
  test.setTimeout(150_000);
  const errors = guard(context);
  const [own, other] = [await makeShop("Own Shop"), await makeShop("Other Shop")];
  const { orderId, path } = await delivered(page, [own, other], own.contactEmail);
  for (const title of [own.productTitle, own.name]) await expect(writeOf(page, title)).toHaveCount(0);
  await expect(inside(card(page), "You cannot review your own shop.")).toHaveCount(2);
  await expectSound(page, "own shop");
  // Another seller's review waits for staff, stars and all.
  await writeOf(page, other.productTitle).click();
  await expect(inside(drawer(page), "1 of 2")).toBeVisible();
  await star(page, "1 star, very bad").check();
  await press(drawer(page), "Send review");
  await press(drawer(page), "Skip");
  await expect(inside(card(page), "We are checking this review.")).toBeVisible();

  await deliver(orderId, 91);
  await page.goto(path);
  await expect(button(page, /^Write a review/)).toHaveCount(0);
  await expect(editOf(page, other.productTitle)).toHaveCount(0);
  await expect(inside(card(page), "Reviews are open for 90 days after delivery.").first()).toBeVisible();
  await press(card(page), /^Remove/);
  await press(page.getByRole("alertdialog"), "Remove review");
  await expect(inside(card(page), "Your review is removed.")).toBeVisible();
  errors.expectClean();
});

test("signed out, the order leads to the sign-in and back, and an unsaved one is saved first", async ({ page, context }) => {
  test.setTimeout(150_000);
  const errors = guard(context);
  const shop = await makeShop("Kigali Glow");
  const orderId = await buyFrom(page, [shop]);
  await expect(heading(page, "Your order is confirmed")).toBeVisible();
  // Nothing has arrived, so there is nothing to say yet.
  await expect(card(page)).toHaveCount(0);
  await deliver(orderId);
  await page.reload();
  const calls = reviewCalls(page);
  await expectSoundAt(page, "delivered order of a guest", WIDTHS);
  await link(page, "Sign in to write a review").click();
  await finishSignIn(page, address(), `${appOrigin()}/orders/${orderId}`);
  await expect(inside(card(page), "Save this order to your account to write a review.")).toBeVisible();
  await expect(button(page, /^Save to my account/)).toHaveCount(1);
  await expectSoundAt(page, "delivered order that is not saved", WIDTHS);
  await press(card(page), /^Save to my account/);
  await expect(writeOf(page, shop.productTitle)).toBeVisible();
  await expect(inside(card(page), "Saved to your account")).toBeVisible();
  expect(calls, "the page came with its reviews").toEqual([]);

  // On this device the order opens for a guest too, but not what the account wrote about it.
  await writeOf(page, shop.productTitle).click();
  await star(page, "5 stars, very good").check();
  await press(drawer(page), "Send review");
  await press(drawer(page), "Close");
  await deliver(orderId, 91);
  await context.clearCookies({ name: /^bb_account/ });
  await page.goto(`/orders/${orderId}`);
  await expect(heading(page, /order|Order/).first()).toBeVisible();
  await expect(card(page)).toHaveCount(0);
  errors.expectClean();
});

test("while reviews are off nothing shows and nothing is asked", async ({ page, context, browser }) => {
  test.setTimeout(150_000);
  const errors = guard(context);
  const shop = await makeShop("Kigali Glow");
  const { path } = await delivered(page, [shop]);
  await writeOf(page, shop.productTitle).click();
  await star(page, "5 stars, very good").check();
  await press(drawer(page), "Send review");
  await expect(drawer(page).getByRole("heading", { name: `Write a review of ${shop.name}` })).toBeFocused();
  await star(page, "5 stars, very good").check();
  await press(drawer(page), "Send review");
  await expect(inside(card(page), "Thank you for your review.")).toBeVisible();

  const staff = await staffPage(browser);
  const calls = reviewCalls(page);
  const nothing = async (what: string) => {
    for (const address of [path, `/products/${shop.productSlug}`, `/shops/${shop.slug}`, "/shops"]) {
      await page.goto(address);
      await expect(heading(page, /./).first()).toBeVisible();
      await expect(page.getByText(/reviews?\b|out of 5|customer\b/i).filter({ visible: true }), `${address}, ${what}`).toHaveCount(0);
    }
    expect(calls, what).toEqual([]);
  };
  await patchSettings({ reviews_enabled: false });
  await nothing("reviews off");
  await expect(text(page, "New shop").first()).toBeVisible();
  await staff.page.goto("/staff");
  await expect(link(staff.page, "Moderation")).toBeVisible();
  await expect(link(staff.page, "Reviews")).toHaveCount(0);
  await staff.page.goto("/staff/reviews");
  await expect(text(staff.page, "Verified reviews are off.")).toBeVisible();

  // Accounts off, reviews on: no order offers one, and what is written stays public.
  await patchSettings({ reviews_enabled: true, shopper_accounts_enabled: false });
  await page.goto(path);
  await expect(card(page)).toHaveCount(0);
  await page.goto(`/products/${shop.productSlug}`);
  await expect(link(page, /5\.0 out of 5 stars from 1 customer/)).toBeVisible();
  errors.expectClean([refused(404, "/orders/")]);
  await staff.context.close();
});

// ---- The public list -------------------------------------------------------------------------------------------------

/** That many reviews of the product by as many customers, the last one the newest. All of the one order, each on a superseded copy of its line. */
async function seedReviews(orderId: string, count: number, body: (n: number) => string | null) {
  for (let n = 1; n <= count; n++) {
    await sql(
      `WITH who AS (INSERT INTO commerce.customer_profiles (email) VALUES ($2) RETURNING id),
            line AS (INSERT INTO commerce.order_lines SELECT (jsonb_populate_record(NULL::commerce.order_lines, to_jsonb(l) || jsonb_build_object(
              'id', gen_random_uuid(), 'snapshot_revision', 1000 + $3::int))).* FROM commerce.order_lines l
              WHERE l.order_id = $1 AND l.snapshot_revision < 1000 ORDER BY l.id LIMIT 1 RETURNING id, variant_id),
            slice AS (INSERT INTO commerce.vendor_orders SELECT (jsonb_populate_record(NULL::commerce.vendor_orders, to_jsonb(v) || jsonb_build_object(
              'id', gen_random_uuid(), 'snapshot_revision', 1000 + $3::int, 'reference', regexp_replace(v.reference, '-R[0-9]+-', '-R' || (1000 + $3::int) || '-'), 'superseded_at', now()))).*
              FROM commerce.vendor_orders v WHERE v.order_id = $1 AND v.snapshot_revision < 1000)
       INSERT INTO commerce.product_reviews (order_line_id, product_id, customer_id, stars, body, display_name, text_state, created_at)
       SELECT line.id, v.product_id, who.id, 4, $4::text, CASE WHEN $4::text IS NULL THEN NULL ELSE 'Buyer ' || $3::int END,
              CASE WHEN $4::text IS NULL THEN 'NONE' ELSE 'PUBLISHED' END, now() - interval '1 day' + $3::int * interval '1 minute'
         FROM who, line JOIN commerce.variants v ON v.id = line.variant_id`,
      [orderId, address(), n, body(n)],
    );
  }
  await sql(
    `UPDATE commerce.products p SET product_rating_sum = 4 * $2::int, product_rating_count = $2 FROM commerce.variants v JOIN commerce.order_lines l ON l.variant_id = v.id
      WHERE v.product_id = p.id AND l.order_id = $1`, [orderId, count],
  );
}

test("the list loads ten at a time, says when it fails and never breaks the page", async ({ page, context }) => {
  test.setTimeout(150_000);
  const errors = guard(context);
  const shop = await makeShop("Kigali Glow");
  const orderId = await buyFrom(page, [shop]);
  const long = "Mbere".repeat(60);
  const markup = "<b>Bold</b> <script>window.broken = true</script>\nand see beautybox example";
  await seedReviews(orderId, 12, (n) => (n === 12 ? long : n === 11 ? markup : `Review number ${n}`));

  const reviews = page.getByRole("region", { name: "Reviews", exact: true }).filter({ visible: true });
  const items = reviews.locator("li").filter({ hasText: "Verified purchase" });
  await page.goto(`/products/${shop.productSlug}`);
  await expect(items).toHaveCount(10);
  await expect(reviews).toContainText("from 12 customers");
  // As typed: no markup, no link, and a word without an end does not push the page.
  await expect(items.nth(1)).toContainText("<b>Bold</b> <script>window.broken = true</script>");
  await expect(items.locator("a, b, script")).toHaveCount(0);
  expect(await page.evaluate(() => "broken" in window)).toBe(false);
  await expectSoundAt(page, "product page with long words", WIDTHS);

  let refuse = true;
  await page.route("**/products/*/reviews?cursor=*", (route) => (refuse ? route.abort("connectionreset") : route.fallback()));
  await button(page, "Load more reviews").click();
  await expect(inside(reviews, "We could not load more reviews.")).toBeVisible();
  await expect(items).toHaveCount(10);
  await expect(button(page, "Try again")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(button(page, "Loading")).toHaveCount(0);
  await expect(button(page, "Try again")).toBeFocused();
  await expectSound(page, "a failed next page");
  refuse = false;
  await press(reviews, "Try again");
  await expect(items).toHaveCount(12);
  await expect(items.nth(10)).toBeFocused();
  await expect(items.nth(10)).toContainText("Review number 2");
  await expect(button(page, "Load more reviews")).toHaveCount(0);

  // The server cannot read them: the product can still be bought, and the list can be asked for again.
  await sql("REVOKE SELECT ON commerce.product_reviews FROM beautybox_runtime");
  try {
    await page.goto(`/products/${shop.productSlug}`);
    await expect(button(page, "Add to cart")).toBeEnabled();
    await expect(inside(reviews, "We could not load the reviews.")).toBeVisible();
    await expectSoundAt(page, "product page with a failed list", WIDTHS);
  } finally {
    await sql("GRANT SELECT ON commerce.product_reviews TO beautybox_runtime");
  }
  await press(reviews, "Try again");
  await expect(items).toHaveCount(10);
  errors.expectClean([/ERR_CONNECTION_RESET/]);
});

test("a report sent twice counts once, and one that is refused says why", async ({ page, context }) => {
  test.setTimeout(150_000);
  const errors = guard(context);
  const shop = await makeShop("Kigali Glow");
  const orderId = await buyFrom(page, [shop]);
  await seedReviews(orderId, 3, (n) => `Review number ${n}`);
  const reported = () => sql<{ reason: string }>(
    `SELECT p.reason FROM commerce.review_reports p JOIN commerce.product_reviews r ON r.id = p.product_review_id JOIN commerce.order_lines l ON l.id = r.order_line_id WHERE l.order_id = $1`, [orderId]);
  const forgetCount = () => sql("DELETE FROM commerce.rate_limit_buckets WHERE key LIKE 'reviewReport:%'");
  await forgetCount();
  await page.goto(`/products/${shop.productSlug}`);
  const report = async (n: number, reason: string) => {
    await button(page, new RegExp(`^Report the review by Buyer ${n},`)).click();
    await drawer(page).getByRole("radio", { name: reason }).check();
    await press(drawer(page), "Send report");
  };
  const thanks = inside(drawer(page), "Thank you. Our team will look at it.");

  // The server keeps it and the answer gets lost: the second press is the same report, by its key.
  const keys: (string | undefined)[] = [];
  await page.route("**/api/v1/reviews/*/reports", async (route) => {
    if (keys.push(route.request().headers()["idempotency-key"]) > 1) return route.fallback();
    await route.fetch();
    await route.abort("connectionreset");
  });
  await report(3, "Offensive");
  await expect(inside(drawer(page), /We couldn't reach BeautyBOX/)).toBeVisible();
  await expect(drawer(page).getByRole("radio", { name: "Offensive" })).toBeChecked();
  await expectSound(page, "a report without an answer");
  await press(drawer(page), "Send report");
  await expect(thanks).toBeVisible();
  expect(keys).toEqual([keys[0], keys[0]]);
  expect(await reported()).toEqual([{ reason: "Offensive".toUpperCase() }]);
  await press(drawer(page), "Close");
  // Once more, for another reason: the same answer, and still one report.
  await report(3, "Looks fake");
  await expect(thanks).toBeVisible();
  await press(drawer(page), "Close");
  expect(await reported()).toHaveLength(1);

  // Too many from one place.
  await sql("UPDATE commerce.rate_limit_buckets SET count = 1000 WHERE key LIKE 'reviewReport:%'");
  await report(2, "Something else");
  await expect(drawer(page).getByRole("alert")).toContainText("Too many attempts. Please wait a moment and try again.");
  await expect(drawer(page).getByRole("button", { name: "Send report" })).toBeEnabled();
  await expectSound(page, "too many reports");
  await forgetCount();
  await press(drawer(page), "Send report");
  await expect(thanks).toBeVisible();
  await press(drawer(page), "Close");
  expect(await reported()).toHaveLength(2);

  // Staff hid it while the page was open.
  await sql("UPDATE commerce.product_reviews SET rating_state = 'HIDDEN', version = version + 1 WHERE display_name = 'Buyer 1' AND order_line_id IN (SELECT id FROM commerce.order_lines WHERE order_id = $1)", [orderId]);
  await report(1, "Private information");
  await expect(drawer(page).getByRole("alert")).toContainText("This review is no longer shown.");
  await expectSound(page, "a report of a review that is gone");
  await press(drawer(page), "Cancel");
  await expect(button(page, /^Report the review by Buyer 1,/)).toBeFocused();
  expect(await reported()).toHaveLength(2);
  errors.expectClean([/ERR_CONNECTION_RESET/, refused(429, "/reports"), refused(404, "/reports")]);
});

// ---- Staff -------------------------------------------------------------------------------------------------------------

test("staff are told that words are public only when the review is shown", async ({ page, browser }) => {
  test.setTimeout(180_000);
  const [own, other] = [await makeShop("Own Shop"), await makeShop("Other Shop")];
  // Another seller's review is held until staff show it.
  const { orderId } = await delivered(page, [own, other], own.contactEmail);
  await writeOf(page, other.productTitle).click();
  await star(page, "2 stars, bad").check();
  await field(page, "Your words (optional)").fill(WORDS);
  await press(drawer(page), "Send review");
  await press(drawer(page), "Close");
  await expect(inside(card(page), "We are checking this review.")).toBeVisible();

  const staff = await staffPage(browser);
  const errors = guard(staff.context);
  await staff.page.goto("/staff/reviews?filter=ALL");
  const row = staffList(staff.page, "All reviews").getByRole("row").filter({ hasText: `Product of ${other.name}` });
  const decide = async (label: string, does: string, done: string, badges: string[]) => {
    await row.getByRole("button", { name: new RegExp(`^${label}: `) }).click();
    await expect(inside(drawer(staff.page), does)).toBeVisible();
    await drawer(staff.page).getByLabel("Reason", { exact: true }).fill("Checked by staff");
    await drawer(staff.page).getByRole("button", { name: label, exact: true }).click();
    await expect(text(staff.page, done)).toBeVisible();
    for (const badge of badges) await expect(row).toContainText(badge);
  };
  const NOT_YET = "The words are approved. Shoppers see them only once the review is shown.";
  const listed = async () => ((await (await page.context().request.get(`/api/v1/catalog/products/${other.productSlug}/reviews`)).json()) as { items: { body: string | null }[] }).items.map(({ body }) => body);

  await expect(row).toContainText("Stars wait for a check");
  await decide("Publish words", NOT_YET, "The words are approved. The review is not shown.", ["Stars wait for a check", "Words approved"]);
  await expect(row).not.toContainText("Words public");
  expect(await listed()).toEqual([]);
  await expectSoundAt(staff.page, "staff, approved words of a held review", WIDTHS);
  await decide("Show review", "The review is shown with its words, and its stars count.", "The review and its words are shown.", ["Stars count", "Words public"]);
  expect(await listed()).toEqual([WORDS]);

  await decide("Hide review", "The review is not shown and its stars do not count.", "The review is hidden.", ["Review hidden", "Words approved"]);
  await decide("Hide words", "The words and the name stay hidden, also once the review is shown. The stars are not changed.", "The words are hidden.", ["Review hidden", "Words hidden"]);
  await decide("Publish words", NOT_YET, "The words are approved. The review is not shown.", ["Review hidden", "Words approved"]);
  expect(await listed()).toEqual([]);
  await sql("UPDATE commerce.product_reviews SET text_state = 'PENDING', version = version + 1 WHERE id = $1", [(await productReview(orderId, other.productTitle)).id]);
  await staff.page.reload();
  await decide("Show again", "The review is shown and its stars count. The words still wait for a check.", "The review is shown. The words still wait for a check.", ["Stars count", "Words wait for a check"]);
  expect(await listed()).toEqual([null]);
  errors.expectClean();
  await staff.context.close();
});

test("a review that changes under the staff member's hands is read again, on a phone too", async ({ page, browser }) => {
  test.setTimeout(150_000);
  const shop = await makeShop("Kigali Glow");
  const { orderId } = await delivered(page, [shop]);
  await writeOf(page, shop.productTitle).click();
  await star(page, "5 stars, very good").check();
  await field(page, "Your words (optional)").fill(WORDS);
  await press(drawer(page), "Send review");
  await press(drawer(page), "Close");

  const staff = await staffPage(browser, { width: 390, height: 780 });
  const errors = guard(staff.context);
  await staff.page.goto("/staff/reviews");
  const item = staff.page.getByRole("list", { name: "Reviews to check" }).getByRole("listitem").filter({ hasText: shop.productTitle });
  await expect(item).toContainText(WORDS);
  await item.getByRole("button", { name: /^Publish words: / }).click();
  await drawer(staff.page).getByLabel("Reason", { exact: true }).fill("Fine");
  await expectSound(staff.page, "staff decision on a phone");
  const { id } = await productReview(orderId, shop.productTitle);
  await sql("UPDATE commerce.product_reviews SET body = 'Quite other words', version = version + 1 WHERE id = $1", [id]);
  await drawer(staff.page).getByRole("button", { name: "Publish words", exact: true }).click();
  await expect(text(staff.page, `The review of ${shop.productTitle} changed since you opened it.`)).toBeVisible();
  await expect(drawer(staff.page)).toHaveCount(0);
  await expect(item).toContainText("Quite other words");
  expect(await productReview(orderId, shop.productTitle)).toMatchObject({ text_state: "PENDING" });
  await expectSoundAt(staff.page, "staff review that changed", WIDTHS);

  // Somebody else decides first: it is no longer in this list, and the page says so.
  await item.getByRole("button", { name: /^Hide words: / }).click();
  await drawer(staff.page).getByLabel("Reason", { exact: true }).fill("Not fine");
  await sql("UPDATE commerce.product_reviews SET text_state = 'PUBLISHED', version = version + 1 WHERE id = $1", [id]);
  await drawer(staff.page).getByRole("button", { name: "Hide words", exact: true }).click();
  await expect(item).toHaveCount(0);
  await expect(text(staff.page, `The review of ${shop.productTitle} changed since you opened it.`)).toBeVisible();
  errors.expectClean([refused(409, "/decision")]);
  await staff.context.close();
});

test("the switch is in Settings, and finance has no reviews", async ({ browser }) => {
  await patchSettings({ reviews_enabled: false });
  const staff = await staffPage(browser);
  await staff.page.goto("/staff/settings");
  const box = staff.page.getByRole("checkbox", { name: /^Verified reviews: .*Also needs shopper accounts, and the wording must be approved first\.$/ });
  await expect(box).not.toBeChecked();
  expect((await axeViolations(staff.page)).map((violation) => violation.id)).toEqual([]);
  await box.check();
  await staff.page.getByLabel("Reason for this change", { exact: false }).filter({ visible: true }).fill("Browser test");
  await staff.page.getByRole("button", { name: /^Save/ }).filter({ visible: true }).first().click();
  await expect.poll(async () => (await sql<{ on: boolean }>(`SELECT reviews_enabled AS on FROM commerce.settings_versions ORDER BY version DESC LIMIT 1`))[0]!.on).toBe(true);
  await staff.page.goto("/staff");
  await expect(link(staff.page, "Reviews")).toBeVisible();

  const id = (await staff.context.request.get("/api/v1/staff/reviews")).status();
  expect(id).toBe(200);
  await sql("UPDATE commerce.staff_members SET role = 'FINANCE' WHERE email LIKE 'admin-%@example.test' AND is_active AND created_at > now() - interval '1 minute'");
  await staff.page.goto("/staff");
  await expect(link(staff.page, "Payments & refunds")).toBeVisible();
  await expect(link(staff.page, "Reviews")).toHaveCount(0);
  await staff.page.goto("/staff/reviews");
  await expect(text(staff.page, "Your role does not include checking reviews.")).toBeVisible();
  await staff.context.close();
});
