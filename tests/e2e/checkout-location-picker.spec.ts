import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "./fixtures";
import { addSimpleToCart, expectNoHorizontalScroll } from "./helpers";

async function delivery(page: Page) {
  await addSimpleToCart(page, "makeup-bag");
  await page.goto("/cart");
  await page.getByRole("button", { name: "Continue to checkout" }).click();
  await expect(
    page.getByRole("heading", { name: "Your details" }),
  ).toBeVisible();
}

async function details(page: Page) {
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
}

for (const width of [390, 1440]) {
  test(`checkout uses area selection without coordinate or map controls at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    let embedRequests = 0;
    page.on("request", (request) => {
      if (request.url().includes("/maps/embed/")) embedRequests++;
    });
    await delivery(page);
    await details(page);
    await expect(
      page.getByText("Enter a location manually", { exact: true }),
    ).toHaveCount(0);
    await expect(page.getByLabel(/Latitude|Longitude/)).toHaveCount(0);
    const zones = page.getByRole("group", { name: "Kigali delivery areas" });
    await expect(zones.getByRole("button")).toHaveCount(6);
    await zones.getByRole("button", { name: /^Kicukiro/ }).click();
    await expect(
      zones.getByRole("button", { name: /^Kicukiro/ }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(
      page.getByRole("button", { name: /Move pin|street map/i }),
    ).toHaveCount(0);
    await expect(page.locator("iframe")).toHaveCount(0);
    await expect(page.getByText(/-1\.97450.*30\.10420/)).toHaveCount(0);
    await page
      .getByText("Add landmark or delivery instructions (optional)")
      .filter({ visible: true })
      .click();
    await page.getByLabel("Landmark", { exact: false }).fill("Test blue gate");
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
    await expect(
      page.getByRole("region", { name: "Delivery details" }),
    ).toContainText("Test blue gate");
    await expect(
      page.getByRole("region", { name: "Delivery details" }),
    ).toContainText("Kicukiro");
    await expect(page.getByText(/-1\.974500.*30\.104200/)).toHaveCount(0);
    await expectNoHorizontalScroll(page);
    const axe = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axe.violations).toEqual([]);
    expect(embedRequests).toBe(0);
  });
}

for (const previouslyQuoted of [false, true]) {
  for (const failure of ["quote", "final read"] as const) {
    test(`one retry recovers after the ${failure} fails following a ${previouslyQuoted ? "previously quoted checkout" : "saved destination"}`, async ({
      page,
    }) => {
      await delivery(page);
      await details(page);
      await page.getByRole("button", { name: /^Kicukiro ·/ }).click();
      if (previouslyQuoted) {
        await page.getByRole("button", { name: "Continue to payment" }).click();
        await expect(
          page.getByRole("heading", { name: "Review and pay" }),
        ).toBeVisible();
        await page
          .getByRole("button", { name: "Change location", exact: true })
          .click();
        await page
          .getByText("Add landmark or delivery instructions (optional)")
          .filter({ visible: true })
          .click();
        await page
          .getByLabel("Landmark", { exact: false })
          .fill("Updated blue gate");
        await page
          .getByRole("button", { name: "Back to details" })
          .filter({ visible: true })
          .click();
        await page.getByLabel("Recipient name").fill("Updated Test Recipient");
        await page
          .getByRole("button", { name: "Continue to delivery" })
          .filter({ visible: true })
          .click();
      }
      let injected = false;
      let quoteSucceeded = false;
      let conflicts = 0;
      let quoteRequests = 0;
      page.on("response", (response) => {
        if (
          response.request().method() === "PATCH" &&
          response.status() === 409
        )
          conflicts++;
      });
      await page.route("**/api/v1/checkouts/**", async (route) => {
        const request = route.request();
        const isQuote =
          request.method() === "POST" && request.url().endsWith("/quotes");
        if (isQuote) quoteRequests++;
        const fail =
          !injected &&
          ((failure === "quote" && isQuote) ||
            (failure === "final read" &&
              quoteSucceeded &&
              request.method() === "GET"));
        if (fail) {
          injected = true;
          await route.fulfill({
            status: 500,
            json: {
              code: "INTERNAL_ERROR",
              message: "Synthetic transient checkout error",
            },
          });
          return;
        }
        const response = await route.fetch();
        if (isQuote && response.ok()) quoteSucceeded = true;
        await route.fulfill({ response });
      });
      await page.getByRole("button", { name: "Continue to payment" }).click();
      await expect(
        page.getByText("Synthetic transient checkout error"),
      ).toBeVisible();
      await page.getByRole("button", { name: "Continue to payment" }).click();
      await expect(
        page.getByRole("heading", { name: "Review and pay" }),
      ).toBeVisible();
      expect(injected).toBe(true);
      expect(conflicts).toBe(0);
      expect(quoteRequests).toBe(2);
      await expect(
        page.getByRole("button", { name: /^Pay RWF/ }),
      ).toBeEnabled();
      if (previouslyQuoted) {
        await expect(
          page.getByRole("region", { name: "Delivery details" }),
        ).toContainText("Updated blue gate");
        await expect(
          page.getByRole("region", { name: "Delivery details" }),
        ).toContainText("Updated Test Recipient");
      }
    });
  }
}

test("mobile checkout keeps details when moving between steps without email", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await delivery(page);
  await page
    .getByRole("button", { name: "Continue to delivery" })
    .filter({ visible: true })
    .click();
  await expect(
    page.getByLabel("Recipient name").filter({ visible: true }),
  ).toBeFocused();
  await page.getByLabel("Recipient name").fill("Test Recipient");
  await page.getByLabel("Delivery phone").fill("0788 555 111");
  await page
    .getByRole("button", { name: "Continue to delivery" })
    .filter({ visible: true })
    .click();
  await page
    .getByRole("button", { name: /^Kicukiro/ })
    .filter({ visible: true })
    .click();
  await page
    .getByRole("button", { name: "Back to details" })
    .filter({ visible: true })
    .click();
  await expect(
    page.getByLabel("Recipient name").filter({ visible: true }),
  ).toHaveValue("Test Recipient");
  await page
    .getByRole("button", { name: "Continue to delivery" })
    .filter({ visible: true })
    .click();
  await expect(
    page.getByRole("button", { name: /^Kicukiro/ }).filter({ visible: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await page
    .getByRole("button", { name: "Continue to payment" })
    .filter({ visible: true })
    .click();
  await expect(
    page
      .getByRole("heading", { name: "Review and pay" })
      .filter({ visible: true }),
  ).toBeVisible();
});
