import type { Page } from "@playwright/test";
import { accountShop, address, button, codeFor, COMB, field, heading, text } from "./account-helpers";
import { expect, test } from "./fixtures";
import { appOrigin, expectNoHorizontalScroll } from "./helpers";

// What the phone rehearsal of 28 and 29 December 2026 found: on a slow connection somebody types before the
// page's code has arrived, and at 200% zoom a phone's screen is about 195 CSS px wide.

accountShop();
test.use({ viewport: { width: 390, height: 780 }, contextOptions: { reducedMotion: "reduce" } });

/** Opens a page whose code does not arrive until the returned function is called. */
async function openWithoutCode(page: Page, path: string): Promise<() => void> {
  let arrive = () => {};
  const arrived = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  await page.route(/\/_next\/static\/.*\.js/, async (route) => {
    await arrived;
    await route.continue().catch(() => {}); // The page may be gone by then.
  });
  await page.goto(path, { waitUntil: "commit" });
  return arrive;
}
/** React has taken over the field that the server made. */
const taken = (page: Page, label: string) =>
  expect.poll(() => field(page, label).evaluate((el) => Object.keys(el).some((key) => key.startsWith("__reactProps")))).toBe(true);

test("an e-mail address typed before the page is ready gets its code", async ({ page }) => {
  const email = address("early");
  const arrive = await openWithoutCode(page, "/login");
  await field(page, "E-mail address").fill(email);
  arrive();
  await taken(page, "E-mail address");
  await expect(text(page, "Security check complete.").first()).toBeVisible();
  await button(page, "E-mail me a code").click();
  await expect(heading(page, "Enter your code")).toBeVisible();
  expect(await codeFor(email)).toMatch(/^\d{6}$/);
});

test("an order number and phone typed before the page is ready are looked up", async ({ page }) => {
  const arrive = await openWithoutCode(page, "/order-access");
  await field(page, "Order number").fill("BB-P9J2-GX4B");
  await field(page, "Phone you paid or ordered with").fill("0788 555 111");
  arrive();
  await taken(page, "Phone you paid or ordered with");
  const request = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/order-access/lookup"));
  await button(page, "Track order").click();
  expect((await request).postDataJSON()).toEqual({ reference: "BB-P9J2-GX4B", phone: "+250788555111" });
});

for (const path of ["/staff/sign-in", "/vendor/sign-in"])
  test(`${path} keeps what is typed before the page is ready`, async ({ page }) => {
    await page.route("**/auth/v1/**", (route) => route.abort()); // No sign-in service is asked.
    const arrive = await openWithoutCode(page, path);
    await field(page, "Email").fill("nobody@example.test");
    await field(page, "Password").fill("typed-early");
    arrive();
    await taken(page, "Password");
    await button(page, "Sign in").click();
    await expect(page.getByText(/incorrect|unavailable/i).filter({ visible: true }).first()).toBeVisible();
    await expect(field(page, "Email")).toHaveValue("nobody@example.test");
    await expect(field(page, "Password")).toHaveValue("typed-early");
  });

test("a press before the page is ready puts nothing private in the address", async ({ page }) => {
  const seen: string[] = [];
  page.on("request", (request) => seen.push(request.url()));
  const arrive = await openWithoutCode(page, "/access");
  try {
    await page.locator("input[type=password]").filter({ visible: true }).fill("early-code");
    const accessSubmitted = page.waitForEvent("framenavigated", (frame) => frame === page.mainFrame());
    await page.keyboard.press("Enter");
    await expect.poll(() => seen.filter((url) => new URL(url).pathname === "/access").length).toBe(2);
    await accessSubmitted;

    await page.goto("/", { waitUntil: "commit" });
    await field(page, "Order number").fill("BB-P9J2-GX4B");
    await field(page, "Phone you paid with").fill("0788555111");
    const before = seen.length;
    await page.keyboard.press("Enter");
    await expect.poll(() => seen.slice(before).some((url) => url.startsWith(`${appOrigin()}/?`) || url === `${appOrigin()}/`)).toBe(true);
    expect(seen.filter((url) => /early-code|GX4B|0788555111/.test(url))).toEqual([]);
  } finally {
    arrive();
    await page.unroute(/\/_next\/static\/.*\.js/).catch(() => {});
  }
});

test("a quantity typed before the page is ready is what gets added to the cart", async ({ page }) => {
  const arrive = await openWithoutCode(page, `/products/${COMB}`);
  await field(page, "Quantity").fill("3");
  arrive();
  await taken(page, "Quantity");
  const saved = page.waitForResponse((response) => response.url().endsWith("/api/v1/cart/lines") && response.ok());
  await button(page, "Add to cart").first().click();
  await expect(text(page, "Added to cart").first()).toBeVisible();
  const body = (await (await saved).json()) as { lines: Array<{ productSlug: string; quantity: number }> };
  expect(body.lines.find((line) => line.productSlug === COMB)?.quantity).toBe(3);
});

test("early typing after a reload does not overwrite a kept sign-in code", async ({ page }) => {
  const email = address("kept");
  await page.goto("/login?next=/account");
  await expect(text(page, "Security check complete.").first()).toBeVisible();
  await field(page, "E-mail address").fill(email);
  await button(page, "E-mail me a code").click();
  await expect(heading(page, "Enter your code")).toBeVisible();
  const code = await codeFor(email);
  await page.evaluate(() => window.sessionStorage.removeItem("bb_code_wait_login"));

  const arrive = await openWithoutCode(page, "/login?next=/account");
  await field(page, "E-mail address").fill("wrong-early@example.test");
  arrive();
  await expect(heading(page, "Enter your code")).toBeVisible();
  const notice = page.locator("#sign-in-code-sent").filter({ visible: true });
  await expect(notice).toBeVisible();
  await expect(notice).not.toContainText("wrong-early@example.test");

  await button(page, "Send another code").click();
  await expect(text(page, "Enter your e-mail address again to get a new code.").first()).toBeVisible();
  await expect(field(page, "E-mail address")).toHaveValue("");

  await button(page, "Enter the code you have").click();
  await field(page, "6-digit code").fill(code);
  await button(page, "Sign in").click();
  await expect(page).toHaveURL(`${appOrigin()}/account`);
});

test("no page scrolls sideways on a phone at 200% zoom", async ({ page }) => {
  await page.setViewportSize({ width: 195, height: 422 });
  for (const path of ["/", "/shop", `/products/${COMB}`, "/cart", "/login", "/order-access", "/orders", "/help", "/help/delivery-returns", "/help/privacy", "/help/terms", "/about", "/sell"]) {
    await page.goto(path);
    await expect(page.locator("h1").filter({ visible: true }).first()).toBeVisible();
    await test.step(path, async () => {
      await expectNoHorizontalScroll(page);
      if (path === "/") {
        const sort = page.getByLabel("Sort by").filter({ visible: true }).first();
        await sort.scrollIntoViewIfNeeded();
        const box = (await sort.boundingBox())!;
        expect(box.x, "Sort by left").toBeGreaterThanOrEqual(0);
        expect(box.x + box.width, "Sort by right").toBeLessThanOrEqual(195);
      }
    });
  }
  await test.step("/checkout", async () => {
    await page.goto(`/products/${COMB}`);
    await taken(page, "Quantity");
    await button(page, "Add to cart").first().click();
    await expect(text(page, "Added to cart").first()).toBeVisible();
    await page.goto("/cart");
    await button(page, "Continue to checkout").click();
    await expect(heading(page, "Your details")).toBeVisible();
    await expectNoHorizontalScroll(page);
  });
});
