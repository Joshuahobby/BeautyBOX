import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "./fixtures";
import { addSimpleToCart, expectNoHorizontalScroll } from "./helpers";

// The shop's delivery location picker (DR-093, CC-31). The header "Deliver to" controls,
// the homepage fee band and the product page all open it; shoppers use their current
// location, search for a place or pick a Kigali area, and every pin is checked against
// the shop's coverage before it is saved. The test server runs the fake router, so a
// checked pin's fee is "shown at checkout" until a checkout quote prices it; area fees
// are the DR-076 bands. Assertions use visible elements only: streaming can briefly
// render hidden duplicates.

const deliverTo = (page: Page) =>
  page.getByRole("button", { name: /^Deliver to/ }).filter({ visible: true });
const picker = (page: Page) =>
  page.getByRole("dialog", { name: "Where should we deliver?" });
const areas = (page: Page) =>
  picker(page).getByRole("list", { name: "Choose a delivery area" });
const area = (page: Page, name: string) =>
  areas(page).getByRole("button", { name: new RegExp(`^${name}`) });
const gps = (page: Page) =>
  picker(page).getByRole("button", { name: "Use my current location" });

test("wide screens: the pill opens the picker, saves an area and keeps it", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");
  await expect(deliverTo(page)).toHaveText(/Deliver to\s*Drop your pin/);
  await expect(deliverTo(page)).toHaveAttribute("aria-haspopup", "dialog");

  await deliverTo(page).click();
  await expect(picker(page)).toBeVisible();
  await expect(deliverTo(page)).toHaveAttribute("aria-expanded", "true");
  await expect(gps(page)).toBeFocused();
  await expect(picker(page).getByLabel("Search for a place")).toBeVisible();
  await expect(areas(page).getByRole("button")).toHaveCount(6);
  await expect(area(page, "Remera")).toContainText("RWF 1,500");
  await expect(area(page, "Kimihurura")).toContainText("RWF 2,000");
  await expect(area(page, "Kigali CBD")).toContainText("RWF 2,500");
  await expect(
    picker(page).getByRole("link", { name: /How delivery works/ }),
  ).toHaveAttribute("href", "/help/delivery-returns");
  const axe = await new AxeBuilder({ page })
    .include('[role="dialog"]')
    .analyze();
  expect(axe.violations).toEqual([]);

  await area(page, "Remera").click();
  await expect(picker(page)).toHaveCount(0);
  await expect(deliverTo(page)).toBeFocused();
  await expect(deliverTo(page)).toHaveText(/Deliver to\s*Remera/);
  await expect(
    page.getByRole("status").filter({ hasText: "Delivering to Remera" }),
  ).toHaveText(/Delivery fee RWF 1,500, confirmed at checkout/);

  // Reopening marks and focuses the saved area; it survives a reload.
  await deliverTo(page).click();
  await expect(area(page, "Remera")).toHaveAttribute("aria-pressed", "true");
  await expect(area(page, "Remera")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(picker(page)).toHaveCount(0);
  await page.reload();
  await expect(deliverTo(page)).toHaveText(/Deliver to\s*Remera/);

  // A shared device can forget it.
  await deliverTo(page).click();
  await picker(page)
    .getByRole("button", { name: "Forget saved location" })
    .click();
  await expect(deliverTo(page)).toHaveText(/Deliver to\s*Drop your pin/);
});

test("current location is checked, saved and carried into checkout with its fee", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation({
    latitude: -1.9745,
    longitude: 30.1042,
    accuracy: 10,
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await addSimpleToCart(page, "makeup-bag");

  const checked = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/v1/delivery/check",
  );
  await deliverTo(page).click();
  await gps(page).click();
  const check = await checked;
  // The pin travels in the body only, never in the URL.
  expect(check.url()).not.toContain("1.9745");
  expect(check.request().postDataJSON()).toEqual({
    lat: -1.9745,
    lng: 30.1042,
  });
  expect(await check.json()).toEqual({
    status: "DELIVERABLE",
    feeRwf: null,
    bandLabel: null,
  });
  await expect(picker(page)).toHaveCount(0);
  await expect(deliverTo(page)).toHaveText(/Deliver to\s*Current location/);
  // Until a quote prices it, the one-line phone row shows the place only.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(deliverTo(page)).toHaveText(/Deliver to: Current location\s*›/);
  await page.setViewportSize({ width: 1280, height: 900 });

  // Checkout starts from the saved pin, not an empty location.
  await page.goto("/cart");
  await page.getByRole("button", { name: "Continue to checkout" }).click();
  await page.getByLabel("Recipient name").fill("Test Recipient");
  await page.getByLabel("Delivery phone").fill("0788 555 111");
  await page
    .getByText("Add email for order updates (optional)")
    .filter({ visible: true })
    .click();
  await page.getByLabel("E-mail address").fill("buyer@example.com");
  await page
    .getByRole("button", { name: "Continue to delivery" })
    .filter({ visible: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Where should we deliver?" }),
  ).toBeVisible();
  await expect(
    page
      .getByText(
        /Pin set to your current location, from your saved delivery location/,
      )
      .filter({ visible: true }),
  ).toBeVisible();
  const saved = page.waitForRequest(
    (request) =>
      request.method() === "PATCH" &&
      /\/checkouts\/[^/]+$/.test(new URL(request.url()).pathname),
  );
  await page.getByRole("button", { name: "Continue to payment" }).click();
  expect((await saved).postDataJSON().destination).toEqual({
    lat: -1.9745,
    lng: 30.1042,
  });
  await expect(
    page.getByRole("heading", { name: "Review and pay" }),
  ).toBeVisible();

  // The checkout quote is the real fee, so the phone row now shows it.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(deliverTo(page)).toHaveText(
    /Deliver to: Current location · RWF [\d,]+/,
  );
});

test("place search saves a place we deliver to and refuses one we don't", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");
  await deliverTo(page).click();
  const search = picker(page).getByLabel("Search for a place");

  await search.fill("Musanze");
  await picker(page)
    .getByRole("button", { name: /Musanze town/ })
    .click();
  await expect(picker(page).getByRole("alert")).toHaveText(
    /We don't deliver to Musanze town yet\. We deliver within the City of Kigali/,
  );
  await expect(deliverTo(page)).toHaveText(/Deliver to\s*Drop your pin/);

  await search.fill("Kimironko");
  await picker(page)
    .getByRole("button", { name: /Kimironko Market/ })
    .click();
  await expect(picker(page)).toHaveCount(0);
  await expect(deliverTo(page)).toHaveText(/Deliver to\s*Kimironko Market/);
});

test("declined location access keeps the picker open with other options", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");
  await page.evaluate(() => {
    navigator.geolocation.getCurrentPosition = (_success, failure) =>
      failure?.({ code: 1, PERMISSION_DENIED: 1 } as GeolocationPositionError);
  });
  await deliverTo(page).click();
  await gps(page).click();
  await expect(picker(page).getByRole("alert")).toHaveText(
    "Location access was declined. Search for a place or pick your area instead.",
  );
  await area(page, "Kicukiro").click();
  await expect(deliverTo(page)).toHaveText(/Deliver to\s*Kicukiro/);
});

test("the product page and the header share one saved location", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/products/makeup-bag");
  const zoneGuide = page.getByRole("group", {
    name: "Kigali delivery area guide",
  });
  await page
    .getByText("See example area fees", { exact: true })
    .filter({ visible: true })
    .click();
  await expect(zoneGuide).toBeVisible();

  await deliverTo(page).click();
  await area(page, "Kacyiru").click();
  await expect(
    page.getByRole("heading", { name: "Kigali delivery: Kacyiru · RWF 2,500" }),
  ).toBeVisible();
  await expect(
    zoneGuide.getByRole("button", { name: /^Kacyiru/ }),
  ).toHaveAttribute("aria-pressed", "true");

  // Choosing on the product page updates the header without a reload.
  await zoneGuide.getByRole("button", { name: /^Kicukiro/ }).click();
  await expect(deliverTo(page)).toHaveText(/Deliver to\s*Kicukiro/);

  // The product page opens the same picker for current location and search.
  await page
    .getByRole("button", { name: "Change delivery location" })
    .filter({ visible: true })
    .click();
  await expect(picker(page)).toBeVisible();
  await expect(area(page, "Kicukiro")).toHaveAttribute("aria-pressed", "true");
});

test("phones: the delivery row opens a sheet and shows the area and its fee", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const row = deliverTo(page);
  await expect(row).toHaveText(/Deliver to: Drop your pin to see the fee/);

  await row.click();
  await expect(picker(page)).toBeVisible();
  await expectNoHorizontalScroll(page);
  // Focus stays inside the sheet; Escape closes it and returns focus.
  for (let i = 0; i < 14; i++) await page.keyboard.press("Tab");
  await expect(
    picker(page).locator(":focus"),
    "focus stays in the picker",
  ).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(picker(page)).toHaveCount(0);
  await expect(row).toBeFocused();

  await row.click();
  await area(page, "Kimihurura").click();
  await expect(row).toHaveText(/Deliver to: Kimihurura · RWF 2,000/);
  await expectNoHorizontalScroll(page);
});

test("the homepage fee band opens the picker and shows the saved fee", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");
  const band = page.getByRole("region", { name: "Delivery", exact: true });
  const check = band.getByRole("button", { name: "Check my delivery fee" });
  await check.click();
  await area(page, "Remera").click();
  await expect(picker(page)).toHaveCount(0);
  await expect(band).toContainText(
    "Delivering to Remera: RWF 1,500. Your exact fee is confirmed at checkout, before you pay.",
  );
  const change = band.getByRole("button", { name: "Change delivery location" });
  await expect(change).toBeFocused();
  await expect(band.getByText(/road distance/)).toHaveCount(0);
});

test("checkout starts from a saved area and follows a header change", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await addSimpleToCart(page, "makeup-bag");
  await deliverTo(page).click();
  await area(page, "Kimihurura").click();

  await page.goto("/cart");
  await page.getByRole("button", { name: "Continue to checkout" }).click();
  await page.getByLabel("Recipient name").fill("Test Recipient");
  await page.getByLabel("Delivery phone").fill("0788 555 111");
  await page
    .getByText("Add email for order updates (optional)")
    .filter({ visible: true })
    .click();
  await page.getByLabel("E-mail address").fill("buyer@example.com");
  await page
    .getByRole("button", { name: "Continue to delivery" })
    .filter({ visible: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Where should we deliver?" }),
  ).toBeVisible();
  const zones = page.getByRole("group", { name: "Kigali delivery areas" });
  await expect(
    zones.getByRole("button", { name: /^Kimihurura/ }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    page
      .getByText(/Area selected: Kimihurura, from your saved delivery location/)
      .filter({ visible: true }),
  ).toBeVisible();

  // A new area picked in the header while on the delivery step moves the pin.
  await deliverTo(page).click();
  await area(page, "Nyarutarama").click();
  await expect(
    zones.getByRole("button", { name: /^Nyarutarama/ }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(deliverTo(page)).toHaveText(/Deliver to\s*Nyarutarama/);

  const saved = page.waitForRequest(
    (request) =>
      request.method() === "PATCH" &&
      /\/checkouts\/[^/]+$/.test(new URL(request.url()).pathname),
  );
  await page.getByRole("button", { name: "Continue to payment" }).click();
  expect((await saved).postDataJSON().destination).toEqual({
    lat: -1.941,
    lng: 30.1015,
  });
  await expect(
    page.getByRole("heading", { name: "Review and pay" }),
  ).toBeVisible();
});
