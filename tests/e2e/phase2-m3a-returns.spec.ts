import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Locator } from "@playwright/test";
import { expect, test, type Browser, type Page } from "./fixtures";
import pg from "pg";
import { addSimpleToCart, appOrigin, axeViolations, checkoutToPayment, expectNoHorizontalScroll, pay } from "./helpers";

// Phase 2 M3a Task 10: Staff → Orders → Record a return, in a real browser against the
// production build. A delivered BeautyBOX order, a change-of-mind return of one sealed unit, the
// refund preview the server computes (a dry run that writes nothing), the confirm step and the
// refund waiting in Staff → Finance. Staff identity uses the TEST provider header.

const env: Record<string, string> = {};
for (const line of fs.readFileSync(path.resolve(import.meta.dirname, "..", "..", ".env.test"), "utf8").split(/\r?\n/)) {
  const i = line.indexOf("=");
  if (i > 0 && !line.startsWith("#")) env[line.slice(0, i)] = line.slice(i + 1);
}

async function sql(text: string, params: unknown[] = []) {
  const client = new pg.Client({ connectionString: env.MIGRATION_DATABASE_URL });
  await client.connect();
  try {
    return await client.query(text, params);
  } finally {
    await client.end();
  }
}

async function staffPage(browser: Browser, role: "OPERATIONS" | "FINANCE") {
  const authUserId = randomUUID();
  await sql(`INSERT INTO commerce.staff_members (auth_user_id, email, display_name, role) VALUES ($1, $2, $3, $4)`, [
    authUserId,
    `${role.toLowerCase()}-${authUserId.slice(0, 8)}@example.test`,
    `E2E ${role}`,
    role,
  ]);
  // Reduced motion: accessibility scans must see settled colours, not a mid-transition frame.
  const context = await browser.newContext({ baseURL: appOrigin(), reducedMotion: "reduce", extraHTTPHeaders: { "x-test-staff": `${authUserId}:aal2` }, viewport: { width: 1280, height: 900 } });
  return { context, page: await context.newPage() };
}

const rwf = (amount: number) => `RWF ${amount.toLocaleString("en-US")}`;

type ReturnPreview = { refundRwf: number; shortfallRwf: number; netRwf: number; collectionFeeRwf: number; deliveryRefundRwf: number; dryRun: boolean; id: string | null };

/** The dialog never scrolls sideways, and every control in it is at least 44 px tall (spec §7.0). */
async function expectDialogFits(dialog: Locator) {
  const overflow = await dialog.evaluate((el: HTMLElement) => el.scrollWidth - el.clientWidth);
  expect(overflow, "dialog horizontal overflow in CSS px").toBeLessThanOrEqual(1);
  for (const control of await dialog.locator("button, input:not([type]), input[type=text], textarea, label:has(input[type=radio]), label:has(input[type=checkbox])").filter({ visible: true }).all()) {
    const box = await control.boundingBox();
    expect(box?.height ?? 0, `control height: ${await control.textContent()}`).toBeGreaterThanOrEqual(43.5);
  }
}

/** Fills the dialog for one sealed unit returned for a change of mind, and asks the server for the preview. */
async function fillAndReview(page: Page, dialog: Locator, deliveryRwf: number): Promise<ReturnPreview> {
  await expect(dialog.getByLabel("Collection fee")).toHaveValue(String(deliveryRwf));
  await dialog.getByRole("button", { name: "One more Brow Pencil" }).click();
  await dialog.getByRole("radio", { name: "Change of mind (unopened and sealed)" }).check();

  // A change of mind needs the sealed attestation: nothing is sent without it.
  await dialog.getByLabel("Note about the items").fill("Unopened, box sealed");
  await dialog.getByRole("button", { name: "Review refund" }).click();
  await expect(dialog.getByText("A change of mind return is accepted only for an unopened, sealed item.")).toBeVisible();
  await dialog.getByLabel("The item is unopened and sealed").check();
  await dialog.getByRole("radio", { name: "Put back on the shelf" }).check();

  const answered = page.waitForResponse((r) => r.url().includes("/returns") && r.request().method() === "POST");
  await dialog.getByRole("button", { name: "Review refund" }).click();
  const response = await answered;
  expect(response.status()).toBe(200);
  const preview = (await response.json()) as ReturnPreview;
  expect(preview).toMatchObject({ dryRun: true, id: null });
  return preview;
}

test("record a change-of-mind return at 360px and 1280px", async ({ page, browser }) => {
  // A delivered BeautyBOX order, through the real checkout and the guarded staff steps.
  await addSimpleToCart(page, "brow-pencil");
  await checkoutToPayment(page, "Kimironko");
  await pay(page, "+250788123000");
  await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/, { timeout: 90_000 });
  await expect(page.getByRole("heading", { name: "Your order is confirmed" })).toBeVisible();
  const reference = /BB-[A-Z0-9]{4}-[A-Z0-9]{4}/.exec((await page.getByText(/^Order: BB-/).first().textContent()) ?? "")?.[0];
  expect(reference).toBeTruthy();

  const { context, page: ops } = await staffPage(browser, "OPERATIONS");
  await ops.goto(`/staff/orders?state=PAID&reference=${reference}`);
  await ops.getByRole("link", { name: reference! }).click();
  await expect(ops.getByRole("heading", { name: `Order ${reference}` })).toBeVisible();
  const orderUrl = ops.url();
  const step = async (button: string, title: string, confirm: string, fill?: (d: ReturnType<Page["getByRole"]>) => Promise<void>) => {
    await ops.getByRole("button", { name: button, exact: true }).click();
    const d = ops.getByRole("dialog", { name: title });
    if (fill) await fill(d);
    await d.getByRole("button", { name: confirm }).click();
    await expect(d).toHaveCount(0);
  };
  await step("Start preparation", "Start preparation", "Start preparation");
  await expect(ops.getByText("Preparing", { exact: true }).first()).toBeVisible();
  await step("Assign rider", "Assign rider", "Assign rider", async (d) => d.getByLabel("Rider reference").fill("RIDER-E2E"));
  await expect(ops.getByText("Rider: RIDER-E2E")).toBeVisible();
  await step("Record handover", "Record handover to the rider", "Confirm handover");
  await expect(ops.getByText("With rider", { exact: true }).first()).toBeVisible();
  await step("Confirm delivery", "Confirm delivery", "Confirm delivery");
  await expect(ops.getByText("Delivered", { exact: true }).first()).toBeVisible();

  const deliveryRwf = Number((await sql(`SELECT delivery_rwf FROM commerce.orders WHERE reference = $1`, [reference])).rows[0].delivery_rwf);

  // 1280 px: the preview is the server's own figure, and nothing is recorded by looking at it.
  await expect(ops.getByRole("heading", { name: "Returns" })).toBeVisible();
  await expect(ops.getByText("No returns recorded.")).toBeVisible();
  await ops.getByRole("button", { name: "Record a return" }).click();
  let dialog = ops.getByRole("dialog", { name: "Record a return" }).filter({ visible: true });
  await expect(dialog).toBeVisible();
  expect(await axeViolations(ops)).toEqual([]);
  await expectDialogFits(dialog);
  await expectNoHorizontalScroll(ops);
  const wide = await fillAndReview(ops, dialog, deliveryRwf);
  await expect(dialog.getByText("Refund preview")).toBeVisible();
  await expect(dialog.getByText("Refund to the customer").locator("xpath=following-sibling::dd[1]")).toHaveText(rwf(wide.refundRwf));
  // Nothing was paid directly here, so the total is not split.
  await expect(dialog.getByText("Through pawaPay")).toHaveCount(0);
  await expect(dialog.getByText("Paid by BeautyBOX directly")).toHaveCount(0);
  expect(await axeViolations(ops)).toEqual([]);
  expect((await sql(`SELECT count(*)::int AS n FROM commerce.return_records`)).rows[0].n).toBe(0);
  await ops.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // 360 px: the same return, recorded.
  await ops.setViewportSize({ width: 360, height: 780 });
  await ops.goto(orderUrl);
  await ops.getByRole("button", { name: "Record a return" }).click();
  dialog = ops.getByRole("dialog", { name: "Record a return" }).filter({ visible: true });
  await expect(dialog).toBeVisible();
  await expectDialogFits(dialog);
  await expectNoHorizontalScroll(ops);
  // The details step, with the stepper at its lower limit: the button stays focusable and says so.
  const oneFewer = dialog.getByRole("button", { name: /^One fewer Brow Pencil/ }).filter({ visible: true });
  await expect(oneFewer).toHaveAttribute("aria-disabled", "true");
  // Playwright counts aria-disabled as disabled, so read the native property: the button must stay focusable.
  expect(await oneFewer.evaluate((el: HTMLButtonElement) => el.disabled)).toBe(false);
  expect(await axeViolations(ops)).toEqual([]);
  // Reviewing with nothing chosen names the problem and moves focus to the first "One more" button.
  await dialog.getByRole("button", { name: "Review refund" }).filter({ visible: true }).click();
  await expect(dialog.getByText("Choose at least one item to return.").filter({ visible: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: /^One more Brow Pencil/ }).filter({ visible: true })).toBeFocused();
  expect(await axeViolations(ops)).toEqual([]);
  const narrow = await fillAndReview(ops, dialog, deliveryRwf);
  expect(narrow.refundRwf).toBe(wide.refundRwf);
  await expect(dialog.getByText("Refund to the customer").locator("xpath=following-sibling::dd[1]")).toHaveText(rwf(narrow.refundRwf));
  await expectDialogFits(dialog);
  expect(await axeViolations(ops)).toEqual([]);

  const recordedResponse = ops.waitForResponse((r) => r.url().includes("/returns") && r.request().method() === "POST");
  await dialog.getByRole("button", { name: "Record return" }).click();
  const recorded = await recordedResponse;
  expect(recorded.status()).toBe(201);
  const result = (await recorded.json()) as ReturnPreview;
  expect(result.refundRwf).toBe(narrow.refundRwf);
  await expect(dialog.getByText("Return recorded", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Refund to the customer").locator("xpath=following-sibling::dd[1]")).toHaveText(rwf(result.refundRwf));
  // The result step at 360px.
  await expectDialogFits(dialog);
  expect(await axeViolations(ops)).toEqual([]);
  await dialog.getByRole("button", { name: "Close" }).filter({ visible: true }).first().click();
  await expect(dialog).toHaveCount(0);
  await expect(ops.getByRole("region", { name: "Recorded returns" })).toContainText(rwf(result.refundRwf));
  await expectNoHorizontalScroll(ops);
  await context.close();

  const refund = (await sql(`SELECT f.state, f.amount_rwf::int AS amount FROM commerce.refunds f JOIN commerce.refund_cases c ON c.id = f.case_id JOIN commerce.orders o ON o.id = c.order_id WHERE o.reference = $1`, [reference])).rows;
  expect(refund).toEqual([{ state: "REQUESTED", amount: result.refundRwf - result.shortfallRwf }]);

  // The refund waits in Staff → Finance for a decision.
  const { context: financeContext, page: finance } = await staffPage(browser, "FINANCE");
  await finance.goto("/staff/finance");
  const row = finance.getByRole("row").filter({ hasText: reference! }).filter({ visible: true });
  await expect(row).toContainText("Awaiting decision");
  await expect(row).toContainText(rwf(result.refundRwf - result.shortfallRwf));
  await financeContext.close();
});
