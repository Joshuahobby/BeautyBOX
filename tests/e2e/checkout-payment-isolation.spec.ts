import { expect, test } from "./fixtures";
import { addSimpleToCart } from "./helpers";

test("a broken payment signer cannot break delivery quotes or enable payment", async ({
  page,
}, info) => {
  test.skip(
    !info.config.metadata.paymentIsolation,
    "Synthetic invalid-signer server required",
  );
  let paymentWrites = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/payments"))
      paymentWrites++;
  });
  await addSimpleToCart(page, "makeup-bag");
  await page.goto("/cart");
  await page.getByRole("button", { name: "Continue to checkout" }).click();
  await page.getByLabel("Recipient name").fill("Signer Isolation Test");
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
  await page.getByRole("button", { name: /^Kicukiro ·/ }).click();
  const quoted = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/quotes"),
  );
  await page.getByRole("button", { name: "Continue to payment" }).click();
  const response = await quoted;
  expect(response.status(), await response.text()).toBe(200);
  expect((await response.json()).amountRwf).toBe(1500);
  await expect(
    page.getByRole("heading", { name: "Review and pay" }),
  ).toBeVisible();
  await expect(
    page.getByText(
      "Mobile money payment is temporarily unavailable. Your basket is saved.",
    ),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: /^Pay RWF/ })).toBeDisabled();
  expect(paymentWrites).toBe(0);
});
