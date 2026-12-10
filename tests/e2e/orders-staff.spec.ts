import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type APIRequestContext, type Browser, type Page } from "./fixtures";
import pg from "pg";
import sharp from "sharp";
import { addSimpleToCart, checkoutToPayment, expectNoHorizontalScroll, pay } from "./helpers";

// I09-I11 in a real browser against the production build: private order links from the
// simulated SMS inbox (T15), a customer cancellation request decided by staff, and staff
// fulfilment through guarded dialogs. Staff identity uses the TEST provider header,
// which the server accepts only when APP_ENV=test.

const env: Record<string, string> = {};
for (const line of fs.readFileSync(path.resolve(import.meta.dirname, "..", "..", ".env.test"), "utf8").split(/\r?\n/)) {
  const i = line.indexOf("=");
  if (i > 0 && !line.startsWith("#")) env[line.slice(0, i)] = line.slice(i + 1);
}

async function runJobs(request: APIRequestContext) {
  for (let i = 0; i < 3; i++) {
    const res = await request.post("/api/v1/internal/jobs/run", {
      headers: { authorization: `Bearer ${env.WORKER_SECRET}` },
      data: { batchSize: 50, maxRuntimeSeconds: 20 },
    });
    expect(res.ok()).toBeTruthy();
  }
}

async function staffMember(role: "OPERATIONS" | "SUPPORT" | "FINANCE" | "ADMIN", name = `E2E ${role}`): Promise<string> {
  const authUserId = randomUUID();
  const client = new pg.Client({ connectionString: env.MIGRATION_DATABASE_URL });
  await client.connect();
  try {
    await client.query(`INSERT INTO commerce.staff_members (auth_user_id, email, display_name, role) VALUES ($1, $2, $3, $4)`, [
      authUserId,
      `${role.toLowerCase()}-${authUserId.slice(0, 8)}@example.test`,
      name,
      role,
    ]);
  } finally {
    await client.end();
  }
  return `${authUserId}:aal2`;
}

async function staffPage(browser: Browser, role: "OPERATIONS" | "SUPPORT" | "FINANCE" | "ADMIN", name?: string) {
  // Reduced motion: accessibility scans must see settled colours, not a mid-transition frame.
  const context = await browser.newContext({ baseURL: env.APP_ORIGIN, reducedMotion: "reduce", extraHTTPHeaders: { "x-test-staff": await staffMember(role, name) }, viewport: { width: 1440, height: 900 } });
  return { context, page: await context.newPage() };
}

/** Ticks an order in the queue (table on wide screens, cards on narrow ones). */
async function selectOrder(page: Page, reference: string) {
  await page.getByRole("checkbox", { name: `Select ${reference}`, exact: true }).filter({ visible: true }).check();
}

async function buy(page: Page, slug: string, options: { email?: boolean } = {}): Promise<{ url: string; reference: string }> {
  await addSimpleToCart(page, slug);
  await checkoutToPayment(page, "Kimironko", options);
  await pay(page, "+250788123000");
  await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/, { timeout: 90_000 });
  await expect(page.getByRole("heading", { name: "Your order is confirmed" })).toBeVisible();
  const reference = /BB-[A-Z0-9]{4}-[A-Z0-9]{4}/.exec((await page.getByText(/^Order: BB-/).first().textContent()) ?? "")?.[0];
  expect(reference).toBeTruthy();
  return { url: page.url(), reference: reference! };
}

test("T15: the confirmation SMS link opens the order once, on another device", async ({ page, browser, request }) => {
  const { url, reference } = await buy(page, "detangling-comb", { email: false });
  await runJobs(request);

  // A second device opens the simulated SMS inbox and follows the private link.
  const phone = await browser.newContext({ baseURL: env.APP_ORIGIN, viewport: { width: 360, height: 780 } });
  const handset = await phone.newPage();
  await handset.goto("/dev/sms");
  const message = handset.getByRole("listitem").filter({ hasText: reference }).filter({ hasText: "Payment received" });
  await expect(message).toHaveCount(1);
  const link = message.getByRole("link");
  const href = (await link.getAttribute("href"))!;
  expect(href).toMatch(/^\/order-access#token=/);
  await link.click();
  await expect(handset).toHaveURL(url, { timeout: 30_000 });
  await expect(handset.getByText(reference).first()).toBeVisible();
  // The token never stays in the address bar or history entry.
  await handset.goBack();
  expect(handset.url()).not.toContain("token=");
  await phone.close();

  // The same link in a third browser is refused, with a support path.
  const third = await browser.newContext({ baseURL: env.APP_ORIGIN });
  const other = await third.newPage();
  await other.goto(href);
  await expect(other.getByRole("heading", { name: "This order link can't be used" })).toBeVisible();
  await expect(other.getByRole("link", { name: "Contact support" })).toBeVisible();
  expect(other.url()).not.toContain("token=");
  const scan = await new AxeBuilder({ page: other }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(scan.violations).toEqual([]);
  await third.close();

  // The buyer can also create a one-time link for another device.
  await page.getByRole("button", { name: "Open this order on another device" }).click();
  await page.getByRole("button", { name: "Create private link" }).click();
  await expect(page.getByLabel("Private link", { exact: true })).toContainText("/order-access#token=");
});

test("a customer cancellation request is decided by staff before handover", async ({ page, browser }) => {
  const { reference } = await buy(page, "makeup-sponge-pair");
  await page.getByRole("button", { name: "Ask to cancel this order" }).click();
  const dialog = page.getByRole("dialog", { name: "Ask to cancel this order" });
  await dialog.getByRole("button", { name: "Send request" }).click();
  await expect(dialog.getByText("Tell us why you want to cancel.")).toBeVisible();
  await dialog.getByLabel("Why do you want to cancel?").fill("Ordered the wrong colour");
  await dialog.getByRole("button", { name: "Send request" }).click();
  await expect(page.getByText("Cancellation requested. We will update this page once it is reviewed.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Ask to cancel this order" })).toHaveCount(0);

  const { context, page: ops } = await staffPage(browser, "OPERATIONS");
  await ops.goto("/staff/orders");
  const row = ops.getByRole("row").filter({ hasText: reference });
  await expect(row).toContainText("Cancellation requested");
  await row.getByRole("link", { name: reference }).click();
  await expect(ops.getByText("Customer reason: “Ordered the wrong colour”", { exact: false })).toBeVisible();
  await ops.getByRole("button", { name: "Cancel order" }).click();
  const confirm = ops.getByRole("dialog", { name: "Cancel this order" });
  await expect(confirm).toContainText("refund case opens");
  await confirm.getByLabel("Reason").fill("Customer request before packing");
  await confirm.getByRole("button", { name: "Cancel order" }).click();
  await expect(ops.getByText("Cancelled", { exact: true }).first()).toBeVisible();
  await expect(ops.getByText("A refund case is open.")).toBeVisible();
  await context.close();

  await page.reload();
  await expect(page.getByText("Your order is cancelled.").first()).toBeVisible();
});

test("staff fulfil an order through guarded steps; a stale screen gets a conflict, not a forced change", async ({ page, browser }) => {
  const { reference } = await buy(page, "brow-pencil");
  const { context, page: ops } = await staffPage(browser, "OPERATIONS");
  await ops.goto(`/staff/orders?state=PAID&reference=${reference}`);
  await ops.getByRole("link", { name: reference }).click();
  await expect(ops).toHaveURL(/\/staff\/orders\/[0-9a-f-]{36}$/);
  await expect(ops.getByRole("heading", { name: `Order ${reference}` })).toBeVisible();
  const orderUrl = ops.url();

  const step = async (button: string, title: string, confirm: string, fill?: (d: ReturnType<Page["getByRole"]>) => Promise<void>) => {
    await ops.getByRole("button", { name: button, exact: true }).click();
    const d = ops.getByRole("dialog", { name: title });
    if (fill) await fill(d);
    await d.getByRole("button", { name: confirm }).click();
    await expect(d).toHaveCount(0);
  };

  // A second tab keeps the old version of the order open.
  const stale = await context.newPage();
  await stale.goto(orderUrl);
  await expect(stale.getByRole("button", { name: "Put on hold", exact: true })).toBeVisible();

  await step("Start preparation", "Start preparation", "Start preparation");
  await expect(ops.getByText("Preparing", { exact: true }).first()).toBeVisible();

  await stale.getByRole("button", { name: "Put on hold", exact: true }).click();
  const staleDialog = stale.getByRole("dialog", { name: "Put order on hold" });
  await staleDialog.getByLabel("Reason").fill("Checking address");
  await staleDialog.getByRole("button", { name: "Put on hold" }).click();
  await expect(staleDialog.getByRole("alert")).toContainText("changed since you opened it");
  await expect(staleDialog.getByRole("button", { name: "Reload the record" })).toBeVisible();

  await step("Assign rider", "Assign rider", "Assign rider", async (d) => d.getByLabel("Rider reference").fill("RIDER-E2E"));
  await expect(ops.getByText("Rider: RIDER-E2E")).toBeVisible();
  await expect(ops.getByRole("button", { name: "Change rider", exact: true })).toBeVisible();
  const scan = await new AxeBuilder({ page: ops }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(scan.violations).toEqual([]);
  await step("Record handover", "Record handover to the rider", "Confirm handover");
  await expect(ops.getByText("With rider", { exact: true }).first()).toBeVisible();
  await expect(ops.getByRole("button", { name: "Cancel order" })).toHaveCount(0);
  await step("Confirm delivery", "Confirm delivery", "Confirm delivery");
  await expect(ops.getByText("Delivered", { exact: true }).first()).toBeVisible();
  await context.close();

  await page.reload();
  await expect(page.getByText("Delivered.").first()).toBeVisible();
});

async function sql(text: string, params: unknown[] = []) {
  const client = new pg.Client({ connectionString: env.MIGRATION_DATABASE_URL });
  await client.connect();
  try {
    return await client.query(text, params);
  } finally {
    await client.end();
  }
}

test("DR-043: finance sees a refund the provider's records disagree with, checks the provider ids and closes the review", async ({ page, browser }) => {
  const { reference } = await buy(page, "gloss-clear");
  const { context, page: fin } = await staffPage(browser, "FINANCE");
  await fin.goto(`/staff/orders?state=PAID&reference=${reference}`);
  await fin.getByRole("link", { name: reference }).click();
  await expect(fin.getByRole("heading", { name: `Order ${reference}` })).toBeVisible();

  await fin.getByRole("button", { name: /^Request refund from the payment verified/ }).click();
  const request = fin.getByRole("dialog", { name: "Request a refund" });
  await request.getByLabel("Amount (RWF)").fill("1000");
  await request.getByLabel("Reason").fill("Damaged lid");
  await request.getByRole("button", { name: "Record request" }).click();
  await expect(request).toHaveCount(0);
  await fin.getByRole("button", { name: "Approve refund of RWF 1,000" }).click();
  const approve = fin.getByRole("dialog", { name: "Approve refund" });
  await approve.getByLabel("Reason").fill("Photo checked");
  await approve.getByRole("button", { name: "Approve refund" }).click();
  await expect(approve).toHaveCount(0);

  // The provider refuses it because its records say the payment was already refunded
  // (set directly here: the payment simulator has no such case).
  await sql(
    `UPDATE commerce.refunds f SET state = 'FAILED', failure_code = 'INVALID_STATE', verification_flag = 'NEEDS_REVIEW', verified_at = now(), version = f.version + 1
       FROM commerce.refund_cases c JOIN commerce.orders o ON o.id = c.order_id WHERE f.case_id = c.id AND o.reference = $1`,
    [reference],
  );
  await fin.reload();
  await expect(fin.getByText("Provider records differ: finance review")).toBeVisible();
  const providerRefundId = (await sql(`SELECT f.provider_refund_id::text AS id FROM commerce.refunds f JOIN commerce.refund_cases c ON c.id = f.case_id JOIN commerce.orders o ON o.id = c.order_id WHERE o.reference = $1`, [reference])).rows[0].id as string;
  await expect(fin.getByRole("region", { name: "Refunds" }).getByText(providerRefundId)).toBeVisible();
  await expect(fin.getByRole("region", { name: "Verified payments" }).getByText("Provider id")).toBeVisible();
  // Asking for another refund from this payment warns first.
  await fin.getByRole("button", { name: /^Request refund from the payment verified/ }).click();
  const again = fin.getByRole("dialog", { name: "Request a refund" });
  await expect(again).toContainText("differ from ours");
  await again.press("Escape");
  await expect(again).toHaveCount(0);
  const scan = await new AxeBuilder({ page: fin }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(scan.violations).toEqual([]);

  await fin.goto("/staff/finance");
  await expect(fin.getByRole("heading", { name: "Refunds where the provider's records differ (1)" })).toBeVisible();
  await fin.getByRole("link", { name: reference }).last().click();
  await expect(fin.getByRole("button", { name: "Paid by provider: record the refund of RWF 1,000 as paid" })).toBeVisible();
  await fin.getByRole("button", { name: "Records match: close the review of the refund of RWF 1,000" }).click();
  const close = fin.getByRole("dialog", { name: "Close the review: the provider agrees with our record" });
  await expect(close).toContainText("no refund of this payment was made by any other route");
  await close.getByRole("button", { name: "Close review" }).click();
  await expect(close.getByText("Required.")).toBeVisible();
  await close.getByLabel("What the provider's dashboard shows").fill("Dashboard: no refund under this id; the payment was refunded from the dashboard");
  await close.getByRole("button", { name: "Close review" }).click();
  await expect(close).toHaveCount(0);
  await expect(fin.getByText("Provider records differ: finance review")).toHaveCount(0);
  await fin.goto("/staff/finance");
  await expect(fin.getByRole("heading", { name: /Refunds where the provider's records differ/ })).toHaveCount(0);
  await context.close();
});

test("staff upload a product photo; it is checked and shown as awaiting review", async ({ browser }) => {
  const { context, page: ops } = await staffPage(browser, "OPERATIONS");
  await ops.goto("/staff/catalog/new");
  await expect(ops.getByRole("heading", { name: "New product draft" })).toBeVisible();
  const png = await sharp({ create: { width: 900, height: 900, channels: 3, background: { r: 220, g: 140, b: 160 } } }).png().toBuffer();
  await ops.getByLabel("Describe the photo").fill("Front of the jar");
  await ops.getByRole("button", { name: "Upload photo" }).click();
  await expect(ops.getByRole("alert").filter({ hasText: /\S/ })).toContainText("Choose a JPEG, PNG or WebP photo.");
  await ops.getByLabel("Choose a photo").setInputFiles({ name: "jar.png", mimeType: "image/png", buffer: png });
  await ops.getByRole("button", { name: "Upload photo" }).click();
  await expect(ops.getByLabel("Photo 1 description")).toHaveValue("Front of the jar");
  await expect(ops.getByText("Awaiting review")).toBeVisible();
  const thumb = ops.getByRole("group", { name: "Product photos", exact: true }).filter({ visible: true }).locator('img[src*="/media/products/"]').filter({ visible: true });
  await expect(thumb).toHaveCount(1);
  // The preview loads asynchronously (from the private bucket when storage is hosted).
  await expect.poll(() => thumb.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), { timeout: 20_000 }).toBe(true);
  const productPreview = ops.locator('[aria-label="Product preview"]').filter({ visible: true }).getByRole("img", { name: "Front of the jar", exact: true });
  await expect(productPreview).toHaveAttribute("src", (await thumb.getAttribute("src"))!);
  await expect.poll(() => productPreview.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  // A fake image is refused by the server after decoding.
  await ops.getByLabel("Describe the photo").fill("Not really a photo");
  await ops.getByLabel("Choose a photo").setInputFiles({ name: "fake.png", mimeType: "image/png", buffer: Buffer.from("not an image at all") });
  await ops.getByRole("button", { name: "Upload photo" }).click();
  await expect(ops.getByRole("alert").filter({ hasText: /\S/ })).toContainText("could not be read as an image");
  await context.close();
});

test("T16 in the browser: an administrator disables a member, who is refused on the next request", async ({ browser }) => {
  const leaver = await staffPage(browser, "SUPPORT", "E2E Leaver");
  await leaver.page.goto("/staff/orders");
  await expect(leaver.page.getByRole("heading", { name: "Orders" })).toBeVisible();

  const { context, page: admin } = await staffPage(browser, "ADMIN");
  await admin.goto("/staff/team");
  await admin.getByRole("button", { name: "Change access for E2E Leaver" }).click();
  const dialog = admin.getByRole("dialog", { name: "Change access for E2E Leaver" });
  await dialog.getByLabel("Access", { exact: true }).selectOption("false");
  await dialog.getByLabel("Reason").fill("Left the company");
  await dialog.getByRole("button", { name: "Save access" }).click();
  await expect(admin.getByRole("row").filter({ hasText: "E2E Leaver" })).toContainText("Disabled");
  await context.close();

  await leaver.page.reload();
  await expect(leaver.page.getByRole("heading", { name: "No staff access" })).toBeVisible();
  // RF-12: the page itself refuses too, so no order data travels in the page payload.
  expect(await leaver.page.content()).not.toMatch(/BB-[A-Z0-9]{4}-[A-Z0-9]{4}/);
  await leaver.context.close();
});

test("customer help pages follow saved dispatch hours and delivery promise", async ({ browser, page }) => {
  const staff = await staffPage(browser, "ADMIN");
  await staff.page.goto("/staff/settings");
  const hours = staff.page.getByLabel("Dispatch hours", { exact: false });
  const promise = staff.page.getByLabel("Delivery promise shown to customers", { exact: false });
  const original = [await hours.inputValue(), await promise.inputValue()] as const;
  async function save(hoursText: string, promiseText: string) {
    await hours.fill(hoursText);
    await promise.fill(promiseText);
    await staff.page.getByLabel("Reason for this change").fill("Verify customer delivery information");
    await staff.page.getByRole("button", { name: "Save new version" }).click();
    await expect(staff.page.getByText("Saved as a new settings version.").filter({ visible: true })).toBeVisible();
    await staff.page.reload();
  }
  try {
    for (const configured of [true, false]) {
      await save(configured ? "24/7" : "", configured ? "Delivered within 3 hours in Kigali" : "");
      for (const path of ["/help", "/help/delivery-returns"]) {
        await page.goto(path);
        await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
        for (const text of ["Dispatch hours: 24/7", "Delivered within 3 hours in Kigali"]) {
          const match = page.getByText(text, { exact: true }).filter({ visible: true });
          if (configured) await expect(match).toBeVisible();
          else await expect(match).toHaveCount(0);
        }
      }
      // The FAQ answer and the product page's delivery card use the same setting and
      // make no speed promise without it.
      const answer = page.getByText(/^Orders are packed and dispatched/).filter({ visible: true });
      await page.goto("/products/makeup-bag");
      const note = page.getByText(/Sent from our shop at Silverback Mall/).filter({ visible: true });
      await expect(note).toBeVisible();
      if (configured) {
        await expect(note).toHaveText(/^Delivered within 3 hours in Kigali\. Sent from/);
      } else {
        await expect(note).not.toContainText(/hour/);
      }
      await page.goto("/help");
      await page.getByRole("button", { name: "How long does delivery take in Kigali?" }).click();
      await expect(answer).toBeVisible();
      if (configured) {
        await expect(answer).toContainText("once payment is confirmed. Delivered within 3 hours in Kigali.");
      } else {
        await expect(answer).not.toContainText(/hour/);
      }
    }
  } finally {
    await save(original[0], original[1]);
    await staff.context.close();
  }
});

test("receipt warning follows the saved Customer messages switch on both staff pages", async ({ browser }) => {
  const { context, page } = await staffPage(browser, "ADMIN");
  const warning = page.getByText("Order receipts are paused. Turn on Customer messages in Staff settings.", { exact: true });
  await page.goto("/staff/settings");
  const messages = page.getByRole("checkbox", { name: /^Customer messages/ });
  const original = await messages.isChecked();
  for (const enabled of [!original, original]) {
    await messages.setChecked(enabled);
    await page.getByLabel("Reason for this change").fill("Rehearse the receipt launch check");
    await page.getByRole("button", { name: "Save new version" }).click();
    await expect(page.getByText("Saved as a new settings version.").filter({ visible: true })).toBeVisible();
    for (const path of ["/staff", "/staff/settings"]) {
      await page.goto(path);
      await expect(page.getByRole("heading", { name: path === "/staff" ? "Overview" : "Settings", exact: true })).toBeVisible();
      if (enabled) await expect(warning).toBeHidden();
      else await expect(warning.filter({ visible: true })).toBeVisible();
    }
  }
  await context.close();
});

test("A07: an administrator saves a new settings version; finance can only read it", async ({ browser }) => {
  const { context, page: admin } = await staffPage(browser, "ADMIN");
  await admin.goto("/staff/settings");
  await expect(admin.getByRole("heading", { name: "Settings" })).toBeVisible();
  const version = Number(/Version (\d+)/.exec((await admin.getByText(/^Version \d+\./).textContent()) ?? "")?.[1]);
  await expect(admin.getByText(/Preview: 3 km: RWF 1,500/)).toBeVisible();
  const scan = await new AxeBuilder({ page: admin }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(scan.violations).toEqual([]);
  await admin.getByLabel("Quote valid for (seconds)").fill("600");
  await admin.getByRole("button", { name: "Save new version" }).click();
  await expect(admin.getByText("Give a reason for the change.")).toBeVisible();
  await admin.getByLabel("Reason for this change").fill("Shorter quote validity during the rehearsal");
  await admin.getByRole("button", { name: "Save new version" }).click();
  await expect(admin.getByText("Saved as a new settings version.")).toBeVisible();
  await expect(admin.getByText(`Version ${version + 1}.`)).toBeVisible();
  await context.close();

  const finance = await staffPage(browser, "FINANCE");
  await finance.page.goto("/staff/settings");
  await expect(finance.page.getByText("Only an administrator can change settings.")).toBeVisible();
  await expect(finance.page.getByLabel("Quote valid for (seconds)")).toBeDisabled();
  await expect(finance.page.getByRole("button", { name: "Save new version" })).toHaveCount(0);
  await finance.context.close();
});

test("an administrator adds a supplier; operations sees the list without settlement tools", async ({ browser }) => {
  const { context, page: admin } = await staffPage(browser, "ADMIN");
  await admin.goto("/staff/suppliers");
  await admin.getByRole("button", { name: "Add supplier" }).click();
  const dialog = admin.getByRole("dialog", { name: "Add a supplier" });
  await dialog.getByLabel("Supplier name").fill("E2E Cosmetics Ltd");
  await dialog.getByLabel("Agreement reference").fill("AGR-E2E-1");
  await dialog.getByRole("button", { name: "Add supplier" }).click();
  await expect(admin.getByRole("row").filter({ hasText: "E2E Cosmetics Ltd" })).toContainText("AGR-E2E-1");
  await expect(admin.getByRole("heading", { name: "Amounts owed to suppliers" })).toBeVisible();
  await context.close();

  const ops = await staffPage(browser, "OPERATIONS");
  await ops.page.goto("/staff/suppliers");
  await expect(ops.page.getByRole("row").filter({ hasText: "E2E Cosmetics Ltd" })).toBeVisible();
  await expect(ops.page.getByRole("button", { name: "Add supplier" })).toHaveCount(0);
  await expect(ops.page.getByRole("heading", { name: "Amounts owed to suppliers" })).toHaveCount(0);
  await ops.context.close();
});

test("supplier directory pagination keeps its position when changing settlement view", async ({ browser }) => {
  const prefix = "Pagination " + randomUUID().slice(0, 8);
  await sql("INSERT INTO commerce.suppliers (name, agreement_reference, data_origin) SELECT $1 || ' ' || lpad(n::text, 3, '0'), 'TEST', 'SYNTHETIC_DEMO' FROM generate_series(1, 55) n", [prefix]);
  const { context, page } = await staffPage(browser, "ADMIN");
  try {
    await page.goto("/staff/suppliers?suppliersCursor=invalid");
    await expect(page.getByRole("heading", { name: "Supplier directory" }).filter({ visible: true })).toBeVisible();
    await page.getByRole("link", { name: "Next suppliers" }).filter({ visible: true }).click();
    await expect(page).toHaveURL(/suppliersCursor=[0-9a-f-]{36}/i);
    const cursor = new URL(page.url()).searchParams.get("suppliersCursor");
    expect(cursor).toBeTruthy();
    await page.getByRole("link", { name: "Settled", exact: true }).filter({ visible: true }).click();
    await expect(page).toHaveURL(/view=settled/);
    expect(new URL(page.url()).searchParams.get("suppliersCursor")).toBe(cursor);
    await expect(page.getByRole("link", { name: "First suppliers" }).filter({ visible: true })).toBeVisible();
    await page.getByRole("link", { name: "First suppliers" }).filter({ visible: true }).click();
    await expect(page).toHaveURL(/view=settled$/);
    expect(new URL(page.url()).searchParams.get("suppliersCursor")).toBeNull();
    expect(new URL(page.url()).searchParams.get("view")).toBe("settled");
  } finally {
    await context.close();
    await sql("DELETE FROM commerce.suppliers WHERE name LIKE $1", [prefix + "%"]);
  }
});

test("supplier obligations paginate and preserve the supplier position", async ({ browser, page }) => {
  const { reference } = await buy(page, "detangling-comb");
  const prefix = "Obligation pagination " + randomUUID().slice(0, 8);
  await sql("INSERT INTO commerce.suppliers (name, agreement_reference, data_origin) SELECT $1 || ' ' || lpad(n::text, 3, '0'), 'TEST', 'SYNTHETIC_DEMO' FROM generate_series(1, 55) n", [prefix]);
  const inserted = await sql(`WITH source AS (SELECT a.order_line_id, a.lot_id FROM commerce.allocations a JOIN commerce.order_lines l ON l.id = a.order_line_id JOIN commerce.orders o ON o.id = l.order_id WHERE o.reference = $1 LIMIT 1), added AS (INSERT INTO commerce.allocations (order_line_id, lot_id, quantity, state) SELECT source.order_line_id, source.lot_id, 1, 'COMMITTED' FROM source CROSS JOIN generate_series(1, 55) RETURNING id) INSERT INTO commerce.supplier_obligations (allocation_id, supplier_id, basis, amount_rwf, settlement_state) SELECT added.id, (SELECT id FROM commerce.suppliers WHERE name LIKE $2 LIMIT 1), 'AGREEMENT_COST', 9000, 'OPEN' FROM added RETURNING allocation_id`, [reference, prefix + "%"]);
  expect(inserted.rowCount).toBe(55);
  const staff = await staffPage(browser, "ADMIN");
  try {
    await staff.page.goto("/staff/suppliers");
    await staff.page.getByRole("link", { name: "Next suppliers" }).filter({ visible: true }).click();
    await expect(staff.page).toHaveURL(/suppliersCursor=[0-9a-f-]{36}/i);
    const supplierCursor = new URL(staff.page.url()).searchParams.get("suppliersCursor");
    const obligations = staff.page.getByRole("region", { name: "Supplier obligations" }).filter({ visible: true });
    await expect(obligations.getByRole("row")).toHaveCount(51);
    await staff.page.getByRole("link", { name: "Next obligations" }).filter({ visible: true }).click();
    await expect(staff.page).toHaveURL(/obligationsCursor=[0-9a-f-]{36}/i);
    expect(new URL(staff.page.url()).searchParams.get("suppliersCursor")).toBe(supplierCursor);
    await expect(obligations.getByRole("row")).toHaveCount(6);
    await staff.page.getByRole("link", { name: "First obligations" }).filter({ visible: true }).click();
    await expect(obligations.getByRole("row")).toHaveCount(51);
    expect(new URL(staff.page.url()).searchParams.get("suppliersCursor")).toBe(supplierCursor);
  } finally {
    await staff.context.close();
    await sql("DELETE FROM commerce.supplier_obligations WHERE allocation_id = ANY($1::uuid[])", [inserted.rows.map((r: { allocation_id: string }) => r.allocation_id)]);
    await sql("DELETE FROM commerce.allocations WHERE id = ANY($1::uuid[])", [inserted.rows.map((r: { allocation_id: string }) => r.allocation_id)]);
    await sql("DELETE FROM commerce.suppliers WHERE name LIKE $1", [prefix + "%"]);
  }
});

test("supplier page layout and accessibility at desktop and phone widths", async ({ browser }, testInfo) => {
  const { context, page } = await staffPage(browser, "ADMIN");
  try {
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/staff/suppliers");
      await expect(page.getByRole("heading", { name: "Supplier directory" }).filter({ visible: true })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Amounts owed to suppliers" }).filter({ visible: true })).toBeVisible();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow).toBeLessThanOrEqual(1);
      const scan = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
      expect(scan.violations).toEqual([]);
      await page.screenshot({ path: testInfo.outputPath(`suppliers-${width}.png`), fullPage: true });
    }
  } finally {
    await context.close();
  }
});

test("bulk preparation uses guarded order commands and shows each result", async ({ page, browser }) => {
  const { reference } = await buy(page, "detangling-comb");
  const { context, page: ops } = await staffPage(browser, "OPERATIONS");
  await ops.goto("/staff/orders?state=PAID");
  await selectOrder(ops, reference);
  await ops.getByLabel("Action", { exact: true }).selectOption("CONFIRM_DELIVERY");
  // A paid order cannot be confirmed delivered: it is set aside before anything is sent.
  await expect(ops.getByText("1 selected order can’t take this action and will not be included:")).toBeVisible();
  await expect(ops.getByRole("listitem").filter({ hasText: `${reference}: Only dispatched orders.` })).toBeVisible();
  await expect(ops.getByRole("checkbox", { name: `Select ${reference}`, exact: true }).filter({ visible: true })).toHaveAccessibleDescription("Only dispatched orders.");
  await ops.getByLabel("Reason", { exact: true }).fill("Checking delivery");
  await ops.getByLabel("When it happened", { exact: true }).fill("2026-01-01T10:00");
  await ops.getByRole("button", { name: "Apply to 0 of 1 selected" }).click();
  await expect(ops.getByRole("alert").filter({ hasText: "None of the selected orders can take this action." })).toBeVisible();
  await ops.getByLabel("Action", { exact: true }).selectOption("START_PREPARATION");
  await ops.getByLabel("Reason", { exact: true }).fill("Preparing selected order");
  ops.once("dialog", (dialog) => dialog.accept());
  await ops.getByRole("button", { name: "Apply to 1 selected" }).click();
  await expect(ops.getByText(`${reference}: Done`)).toBeVisible();
  await expect(ops.getByText("1 done", { exact: true })).toBeVisible();
  await ops.goto("/staff/orders?state=PREPARING");
  await expect(ops.getByRole("row").filter({ hasText: reference })).toBeVisible();
  await context.close();
});

test("bulk processing reports successful and rejected orders separately", async ({ page, browser }) => {
  const first = await buy(page, "detangling-comb");
  const secondPage = await browser.newPage({ baseURL: env.APP_ORIGIN });
  const second = await buy(secondPage, "makeup-sponge-pair");
  await secondPage.close();
  const { context, page: ops } = await staffPage(browser, "OPERATIONS");
  await ops.goto("/staff/orders");
  await selectOrder(ops, first.reference);
  await selectOrder(ops, second.reference);
  await ops.getByLabel("Action", { exact: true }).selectOption("START_PREPARATION");
  await ops.getByLabel("Reason", { exact: true }).fill("Prepare selected");
  // Another member of staff cancels the second order after this page loaded.
  const other = await context.newPage();
  await other.goto("/staff/orders");
  await other.getByRole("row").filter({ hasText: second.reference }).getByRole("link", { name: second.reference }).click();
  await other.getByRole("button", { name: "Cancel order" }).click();
  const dialog = other.getByRole("dialog", { name: "Cancel this order" });
  await dialog.getByLabel("Reason").fill("Cancelled for bulk test");
  await dialog.getByRole("button", { name: "Cancel order", exact: true }).click();
  await expect(other.getByText("Cancelled", { exact: true }).first()).toBeVisible();
  await other.close();
  ops.once("dialog", (confirmation) => confirmation.accept());
  await ops.getByRole("button", { name: "Apply to 2 selected" }).click();
  await expect(ops.getByText(`${first.reference}: Done`)).toBeVisible();
  await expect(ops.getByText(new RegExp(`${second.reference}:.*changed since you opened it`))).toBeVisible();
  await expect(ops.getByText("1 done · 1 rejected", { exact: true })).toBeVisible();
  await expect(ops.getByText(/Rejected orders were not changed/)).toBeVisible();
  const results = ops.getByRole("heading", { name: "Results" }).locator("..");
  await expect(results.getByRole("link", { name: second.reference })).toHaveAttribute("href", /\/staff\/orders\/[0-9a-f-]{36}$/);
  // Starting again clears the batch, the action and every field it used.
  await ops.getByRole("button", { name: "Start another action" }).click();
  await expect(ops.getByLabel("Action", { exact: true })).toHaveValue("");
  await expect(ops.getByText("Choose an action, then select orders in the list. Each order is checked separately.")).toBeVisible();
  await ops.getByLabel("Action", { exact: true }).selectOption("HOLD");
  await expect(ops.getByLabel("Reason", { exact: true })).toHaveValue("");
  await context.close();
});

test("staff can correct recipient details with an audit reason", async ({ page, browser }) => {
  const { reference } = await buy(page, "edge-control-gel");
  const { context, page: ops } = await staffPage(browser, "OPERATIONS");
  await ops.goto("/staff/orders");
  await ops.getByRole("row").filter({ hasText: reference }).getByRole("link", { name: reference }).click();
  await ops.getByRole("button", { name: "Edit recipient" }).click();
  const dialog = ops.getByRole("dialog", { name: "Edit recipient details" });
  await dialog.getByLabel("Recipient name").fill("Updated Demo Recipient");
  await dialog.getByLabel("Reason").fill("Corrected on customer request");
  await dialog.getByRole("button", { name: "Save recipient" }).click();
  await expect(ops.getByText("Updated Demo Recipient").filter({ visible: true })).toBeVisible();
  await context.close();
});

test("administrator can remove and restore a closed order", async ({ page, browser }) => {
  await addSimpleToCart(page, "detangling-comb");
  await checkoutToPayment(page, "Kimironko", { email: false });
  await pay(page, "+250788123001");
  await expect(page.getByText(/payment.*failed|payment.*not.*completed/i).first()).toBeVisible({ timeout: 90000 });
  const { context, page: admin } = await staffPage(browser, "ADMIN");
  await admin.goto("/staff/orders?state=AWAITING_PAYMENT");
  const row = admin.getByRole("row").filter({ hasText: "Awaiting payment" }).first();
  const reference = (await row.getByRole("link").first().innerText()).trim();
  await row.getByRole("link").first().click();
  await admin.getByRole("button", { name: "Cancel order", exact: true }).click();
  const cancel = admin.getByRole("dialog", { name: "Cancel this order" });
  await cancel.getByLabel("Reason").fill("Customer request");
  await cancel.getByRole("button", { name: "Cancel order", exact: true }).click();
  await admin.getByRole("button", { name: "Remove order", exact: true }).click();
  const remove = admin.getByRole("dialog", { name: "Remove order from the queue" });
  await remove.getByLabel("Reason").fill("Remove completed case");
  await remove.getByRole("button", { name: "Remove order", exact: true }).click();
  await expect(admin.getByRole("button", { name: "Restore order" })).toBeVisible();
  await admin.goto("/staff/orders?archived=1");
  await expect(admin.getByRole("row").filter({ hasText: reference })).toBeVisible();
  await admin.getByRole("row").filter({ hasText: reference }).getByRole("link", { name: reference }).click();
  await admin.getByRole("button", { name: "Restore order" }).click();
  const restore = admin.getByRole("dialog", { name: "Restore order to the queue" });
  await restore.getByLabel("Reason").fill("Need to review again");
  await restore.getByRole("button", { name: "Restore order", exact: true }).click();
  await expect(restore).not.toBeVisible();
  await expect(admin.getByRole("button", { name: "Remove order", exact: true })).toBeVisible();
  await admin.goto("/staff/orders");
  await expect(admin.getByRole("row").filter({ hasText: reference })).toBeVisible();
  await context.close();
});

test("staff prepares an order and requests a simulated customer payment", async ({ browser }) => {
  const { context, page: ops } = await staffPage(browser, "OPERATIONS");
  await ops.goto("/staff/orders");
  await ops.getByText("Create order", { exact: true }).click();
  const productOption = ops.getByLabel("Product option").locator("option").filter({ hasText: "Makeup Sponge Pair" }).first();
  await ops.getByLabel("Product option").selectOption((await productOption.getAttribute("value"))!);
  await ops.getByRole("button", { name: "Add product" }).click();
  await ops.getByLabel("Recipient name").fill("Demo Staff Order");
  await ops.getByLabel("Delivery phone (+2507…)").fill("+250788555111");
  await ops.getByLabel("Delivery latitude").fill("-1.945");
  await ops.getByLabel("Delivery longitude").fill("30.065");
  await ops.getByLabel("Customer confirmed this delivery pin").check();
  await ops.getByRole("button", { name: "Review total" }).click();
  await expect(ops.getByText(/Total: RWF/)).toBeVisible();
  await ops.getByLabel("Mobile money number").fill("+250788123000");
  await ops.getByLabel("The customer requested this prompt and confirmed the amount").check();
  await ops.getByRole("button", { name: "Request payment", exact: true }).click();
  await expect(ops.getByRole("heading", { name: "Payment requested" })).toBeVisible();
  await ops.getByRole("link", { name: "View orders" }).click();
  await expect(ops.getByRole("row").filter({ hasText: "Awaiting payment" }).first()).toBeVisible();
  await context.close();
});

test("bulk recipient corrections start from the current details and keep the rest", async ({ page, browser }) => {
  const { reference } = await buy(page, "edge-control-gel");
  const { context, page: ops } = await staffPage(browser, "OPERATIONS");
  await ops.goto("/staff/orders?state=PAID");
  await selectOrder(ops, reference);
  await ops.getByLabel("Action", { exact: true }).selectOption("EDIT_RECIPIENT");
  await ops.getByLabel("Reason", { exact: true }).fill("Customer requested correction");
  const name = ops.getByLabel(`Recipient name for ${reference}`);
  await expect(name).toHaveValue("Demo Recipient");
  await expect(ops.getByLabel(`E-mail for ${reference}`)).toHaveValue("buyer@example.com");
  // Saving with nothing changed is refused rather than recorded.
  await ops.getByRole("button", { name: "Apply to 1 selected" }).click();
  await expect(ops.getByRole("alert").filter({ hasText: `Nothing was changed for ${reference}` })).toBeVisible();
  await name.fill("Corrected Demo Name");
  ops.once("dialog", (dialog) => dialog.accept());
  await ops.getByRole("button", { name: "Apply to 1 selected" }).click();
  await expect(ops.getByText(`${reference}: Done`)).toBeVisible();
  const saved = await sql(`SELECT recipient_name, recipient_phone, recipient_email FROM commerce.orders WHERE reference = $1`, [reference]);
  expect(saved.rows[0]).toMatchObject({ recipient_name: "Corrected Demo Name", recipient_email: "buyer@example.com" });
  expect(saved.rows[0]?.recipient_phone).toMatch(/788555111$/);
  await ops.goto("/staff/orders?state=PAID");
  await ops.getByRole("row").filter({ hasText: reference }).getByRole("link", { name: reference }).click();
  await expect(ops.getByText("Corrected Demo Name").filter({ visible: true })).toBeVisible();
  await context.close();
});

test("bulk actions fit a 320px phone and pass accessibility checks", async ({ page, browser }, testInfo) => {
  const { reference } = await buy(page, "citrus-shower-gel");
  const { context, page: ops } = await staffPage(browser, "OPERATIONS");
  await ops.setViewportSize({ width: 320, height: 844 });
  await ops.goto("/staff/orders?state=PAID");
  await selectOrder(ops, reference);
  await ops.getByLabel("Action", { exact: true }).selectOption("EDIT_RECIPIENT");
  await expect(ops.getByLabel(`Recipient name for ${reference}`)).toHaveValue("Demo Recipient");
  await expectNoHorizontalScroll(ops);
  const axe = () => new AxeBuilder({ page: ops }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect((await axe()).violations).toEqual([]);
  // An order the action cannot apply to is marked and listed, and the page still fits.
  await ops.getByLabel("Action", { exact: true }).selectOption("CONFIRM_DELIVERY");
  await expect(ops.getByText("1 selected order can’t take this action and will not be included:")).toBeVisible();
  await expectNoHorizontalScroll(ops);
  expect((await axe()).violations).toEqual([]);
  await ops.screenshot({ path: testInfo.outputPath("bulk-320.png"), fullPage: true });
  await ops.setViewportSize({ width: 1440, height: 900 });
  await expect(ops.getByRole("row").filter({ hasText: reference }).getByText("Not included")).toBeVisible();
  expect((await axe()).violations).toEqual([]);
  await ops.screenshot({ path: testInfo.outputPath("bulk-1440.png") });
  await context.close();
});

test("bulk payment requires customer confirmation and requests one simulated prompt", async ({ page, browser }) => {
  await addSimpleToCart(page, "detangling-comb");
  await checkoutToPayment(page, "Kimironko", { email: false });
  await pay(page, "+250788123001");
  await expect(page.getByRole("heading", { name: "Payment not completed" })).toBeVisible({ timeout: 90000 });
  await page.getByRole("link", { name: "Review and try again" }).click();
  await page.getByRole("button", { name: "Continue to delivery" }).filter({ visible: true }).click();
  await page.getByLabel(/Search for a place/).fill("Kimironko");
  await page.getByRole("main").getByRole("button", { name: /Kimironko/ }).first().click();
  await expect(page.getByRole("status").filter({ hasText: "Pin set to" })).toBeVisible();
  await page.getByRole("button", { name: "Continue to payment" }).click();
  await expect(page.getByRole("heading", { name: "Review and pay" })).toBeVisible();
  const { context, page: ops } = await staffPage(browser, "OPERATIONS");
  await ops.goto("/staff/orders?state=AWAITING_PAYMENT");
  const reference = (await ops.getByRole("row").filter({ hasText: "Awaiting payment" }).first().getByRole("link").first().innerText()).trim();
  await selectOrder(ops, reference);
  await ops.getByLabel("Action", { exact: true }).selectOption("REQUEST_PAYMENT");
  await ops.getByLabel(`Payment number for ${reference}`).fill("+250788123000");
  await ops.getByRole("button", { name: "Apply to 1 selected" }).click();
  await expect(ops.getByRole("alert").filter({ visible: true, hasText: "customer confirmation" })).toBeVisible();
  await ops.getByLabel("Customer requested this prompt and confirmed the amount").check();
  ops.once("dialog", (dialog) => dialog.accept());
  await ops.getByRole("button", { name: "Apply to 1 selected" }).click();
  await expect(ops.getByText(`${reference}: Prompt requested; awaiting verification`)).toBeVisible();
  await context.close();
});

test("bulk link reissue records a verification case for each selected order", async ({ page, browser }) => {
  const { reference } = await buy(page, "lip-balm-trio");
  const { context, page: ops } = await staffPage(browser, "SUPPORT");
  await ops.goto("/staff/orders");
  await selectOrder(ops, reference);
  await ops.getByLabel("Action", { exact: true }).selectOption("REISSUE_ACCESS");
  await ops.getByLabel("Reason", { exact: true }).fill("Customer verified");
  await ops.getByLabel(`Verification case reference for ${reference}`).fill("CASE-DEMO-1");
  ops.once("dialog", (dialog) => dialog.accept());
  await ops.getByRole("button", { name: "Apply to 1 selected" }).click();
  await expect(ops.getByText(`${reference}: Link reissue queued; check delivery status`)).toBeVisible();
  await context.close();
});

test("bulk refund requests select a receipt and remain pending approval", async ({ page, browser }) => {
  const { reference } = await buy(page, "brow-pencil");
  const { context, page: ops } = await staffPage(browser, "OPERATIONS");
  await ops.goto("/staff/orders");
  await selectOrder(ops, reference);
  await ops.getByLabel("Action", { exact: true }).selectOption("REQUEST_REFUND");
  await ops.getByLabel("Reason", { exact: true }).fill("Customer requested a refund");
  const receipt = ops.getByLabel(`Verified payment for ${reference}`);
  const receiptValue = await receipt.locator("option").nth(1).getAttribute("value");
  await receipt.selectOption(receiptValue!);
  await ops.getByLabel(`Refund amount for ${reference}`).fill("1000");
  ops.once("dialog", (dialog) => dialog.accept());
  await ops.getByRole("button", { name: "Apply to 1 selected" }).click();
  await expect(ops.getByText(`${reference}: Refund requested; awaiting approval`)).toBeVisible();
  await ops.goto("/staff/orders");
  await ops.getByRole("row").filter({ hasText: reference }).getByRole("link", { name: reference }).click();
  await expect(ops.getByText("requested", { exact: true }).filter({ visible: true }).first()).toBeVisible();
  await context.close();
});

test("bulk refund approval requires per-record review and queues the refund", async ({ page, browser }) => {
  const { reference } = await buy(page, "liquid-eyeliner");
  const { context, page: admin } = await staffPage(browser, "ADMIN");
  await admin.goto("/staff/orders");
  await selectOrder(admin, reference);
  await admin.getByLabel("Action", { exact: true }).selectOption("REQUEST_REFUND");
  await admin.getByLabel("Reason", { exact: true }).fill("Customer request");
  const receipt = admin.getByLabel(`Verified payment for ${reference}`);
  await receipt.selectOption((await receipt.locator("option").nth(1).getAttribute("value"))!);
  await admin.getByLabel(`Refund amount for ${reference}`).fill("1000");
  admin.once("dialog", (dialog) => dialog.accept());
  await admin.getByRole("button", { name: "Apply to 1 selected" }).click();
  await expect(admin.getByText(`${reference}: Refund requested; awaiting approval`)).toBeVisible();
  await admin.getByRole("button", { name: "Start another action" }).click();
  await selectOrder(admin, reference);
  await admin.getByLabel("Action", { exact: true }).selectOption("APPROVE_REFUND");
  const record = admin.getByLabel(`Financial record for ${reference}`);
  await record.selectOption((await record.locator("option").nth(1).getAttribute("value"))!);
  await admin.getByLabel(`Reason for ${reference}`).fill("Approved after review");
  await admin.getByRole("button", { name: "Apply to 1 selected" }).click();
  await expect(admin.getByRole("alert").filter({ visible: true, hasText: "confirm its details" })).toBeVisible();
  await admin.getByLabel("I reviewed this record and the evidence required for this action").check();
  admin.once("dialog", (dialog) => dialog.accept());
  await admin.getByRole("button", { name: "Apply to 1 selected" }).click();
  await expect(admin.getByText(`${reference}: Refund decision recorded; check status`)).toBeVisible();
  await context.close();
});

test("bulk uncertain outcomes warn before navigation and retry with the same key", async ({ page, browser }) => {
  const { reference } = await buy(page, "edge-control-gel");
  const { context, page: ops } = await staffPage(browser, "OPERATIONS");
  const keys: string[] = [];
  await ops.route("**/api/v1/staff/orders/*/commands", async (route) => {
    keys.push(route.request().headers()["idempotency-key"] ?? "");
    if (keys.length === 1) await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "PROVIDER_UNAVAILABLE", message: "Outcome unknown" }) });
    else await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });
  await ops.goto("/staff/orders?state=PAID");
  await selectOrder(ops, reference);
  await ops.getByLabel("Action", { exact: true }).selectOption("START_PREPARATION");
  await ops.getByLabel("Reason", { exact: true }).fill("Prepare order");
  ops.once("dialog", (dialog) => dialog.accept());
  await ops.getByRole("button", { name: "Apply to 1 selected" }).click();
  await expect(ops.getByText(/Some outcomes are unconfirmed/)).toBeVisible();
  ops.once("dialog", (dialog) => dialog.dismiss());
  await ops.getByRole("link", { name: "Overview", exact: true }).click();
  await expect(ops).toHaveURL(/\/staff\/orders/);
  await ops.getByRole("button", { name: "Retry unconfirmed orders" }).click();
  await expect(ops.getByText(`${reference}: Done`)).toBeVisible();
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  await context.close();
});

test("bulk refund rejection records an individual reason", async ({ page, browser }) => {
  const { reference } = await buy(page, "lip-balm-trio");
  const { context, page: admin } = await staffPage(browser, "ADMIN");
  await admin.goto("/staff/orders");
  await selectOrder(admin, reference);
  await admin.getByLabel("Action", { exact: true }).selectOption("REQUEST_REFUND");
  await admin.getByLabel("Reason", { exact: true }).fill("Customer request");
  const receipt = admin.getByLabel(`Verified payment for ${reference}`);
  await receipt.selectOption((await receipt.locator("option").nth(1).getAttribute("value"))!);
  await admin.getByLabel(`Refund amount for ${reference}`).fill("1000");
  admin.once("dialog", (dialog) => dialog.accept());
  await admin.getByRole("button", { name: "Apply to 1 selected" }).click();
  await expect(admin.getByText(`${reference}: Refund requested; awaiting approval`)).toBeVisible();
  await admin.getByRole("button", { name: "Start another action" }).click();
  await selectOrder(admin, reference);
  await admin.getByLabel("Action", { exact: true }).selectOption("REJECT_REFUND");
  const record = admin.getByLabel(`Financial record for ${reference}`);
  await record.selectOption((await record.locator("option").nth(1).getAttribute("value"))!);
  await admin.getByLabel(`Reason for ${reference}`).fill("Not eligible after review");
  await admin.getByLabel("I reviewed this record and the evidence required for this action").check();
  admin.once("dialog", (dialog) => dialog.accept());
  await admin.getByRole("button", { name: "Apply to 1 selected" }).click();
  await expect(admin.getByText(`${reference}: Refund decision recorded; check status`)).toBeVisible();
  const result = await sql(`SELECT r.state FROM commerce.refunds r JOIN commerce.refund_cases c ON c.id = r.case_id JOIN commerce.orders o ON o.id = c.order_id WHERE o.reference = $1`, [reference]);
  expect(result.rows[0]?.state).toBe("REJECTED");
  await context.close();
});

test("bulk refund review resolves only the selected verified records", async ({ page, browser }) => {
  const { reference } = await buy(page, "brow-pencil");
  const { context, page: admin } = await staffPage(browser, "ADMIN");
  async function startBulk(action: string) {
    await admin.goto("/staff/orders?state=PAID");
    await selectOrder(admin, reference);
    await admin.getByLabel("Action", { exact: true }).selectOption(action);
  }
  async function createReview(label: string) {
    await startBulk("REQUEST_REFUND");
    await admin.getByLabel("Reason", { exact: true }).fill(label);
    const receipt = admin.getByLabel(`Verified payment for ${reference}`);
    await receipt.selectOption((await receipt.locator("option").nth(1).getAttribute("value"))!);
    await admin.getByLabel(`Refund amount for ${reference}`).fill("1000");
    admin.once("dialog", (dialog) => dialog.accept());
    await admin.getByRole("button", { name: "Apply to 1 selected" }).click();
    await expect(admin.getByText(`${reference}: Refund requested; awaiting approval`)).toBeVisible();
    await startBulk("APPROVE_REFUND");
    const record = admin.getByLabel(`Financial record for ${reference}`);
    await record.selectOption((await record.locator("option").nth(1).getAttribute("value"))!);
    await admin.getByLabel(`Reason for ${reference}`).fill("Reviewed request");
    await admin.getByLabel("I reviewed this record and the evidence required for this action").check();
    admin.once("dialog", (dialog) => dialog.accept());
    await admin.getByRole("button", { name: "Apply to 1 selected" }).click();
    await expect(admin.getByText(`${reference}: Refund decision recorded; check status`)).toBeVisible();
    const changed = await sql(`UPDATE commerce.refunds r SET state = 'FAILED', failure_code = 'INVALID_STATE', verification_flag = 'NEEDS_REVIEW', verified_at = now(), version = r.version + 1 FROM commerce.refund_cases c, commerce.orders o WHERE r.case_id = c.id AND c.order_id = o.id AND o.reference = $1 AND r.reason = $2 RETURNING r.id`, [reference, label]);
    expect(changed.rowCount).toBe(1);
  }
  await createReview("Synthetic review A");
  await startBulk("REFUND_RECORDS_MATCH");
  let record = admin.getByLabel(`Financial record for ${reference}`);
  await record.selectOption((await record.locator("option").nth(1).getAttribute("value"))!);
  await expect(admin.getByRole("alert").filter({ visible: true, hasText: "Provider records" })).toBeVisible();
  await admin.getByLabel(`Reason for ${reference}`).fill("Provider confirmed no refund was paid");
  await admin.getByLabel("I reviewed this record and the evidence required for this action").check();
  admin.once("dialog", (dialog) => dialog.accept());
  await admin.getByRole("button", { name: "Apply to 1 selected" }).click();
  await expect(admin.getByText(`${reference}: Refund review recorded`)).toBeVisible();
  await createReview("Synthetic review B");
  await startBulk("REFUND_PAID_BY_PROVIDER");
  record = admin.getByLabel(`Financial record for ${reference}`);
  await record.selectOption((await record.locator("option").nth(1).getAttribute("value"))!);
  await admin.getByLabel(`Amount paid for ${reference}`).fill("700");
  await admin.getByLabel(`Provider reference for ${reference}`).fill("TEST-PROVIDER-1");
  await admin.getByLabel(`Reason for ${reference}`).fill("Provider confirmed partial payment");
  await admin.getByLabel("I reviewed this record and the evidence required for this action").check();
  admin.once("dialog", (dialog) => dialog.accept());
  await admin.getByRole("button", { name: "Apply to 1 selected" }).click();
  await expect(admin.getByText(`${reference}: Refund review recorded`)).toBeVisible();
  const rows = await sql(`SELECT r.state, r.amount_rwf, r.verification_flag FROM commerce.refunds r JOIN commerce.refund_cases c ON c.id = r.case_id JOIN commerce.orders o ON o.id = c.order_id WHERE o.reference = $1 AND r.reason = $2`, [reference, "Synthetic review B"]);
  expect(rows.rows[0]).toMatchObject({ state: "SUCCEEDED", amount_rwf: "700", verification_flag: null });
  await context.close();
});

test("bulk payment checks queue a lookup of the existing attempt", async ({ page, browser }) => {
  await addSimpleToCart(page, "detangling-comb");
  await checkoutToPayment(page, "Kimironko", { email: false });
  await pay(page, "+250788123002");
  const { context, page: finance } = await staffPage(browser, "FINANCE");
  await finance.goto("/staff/orders?state=AWAITING_PAYMENT");
  const reference = (await finance.getByRole("row").filter({ hasText: "Awaiting payment" }).first().getByRole("link").first().innerText()).trim();
  await selectOrder(finance, reference);
  await finance.getByLabel("Action", { exact: true }).selectOption("CHECK_PAYMENT");
  const record = finance.getByLabel(`Financial record for ${reference}`);
  await record.selectOption((await record.locator("option").nth(1).getAttribute("value"))!);
  await finance.getByLabel(`Reason for ${reference}`).fill("Customer enquiry");
  await finance.getByLabel("I reviewed this record and the evidence required for this action").check();
  finance.once("dialog", (dialog) => dialog.accept());
  await finance.getByRole("button", { name: "Apply to 1 selected" }).click();
  await expect(finance.getByText(`${reference}: Provider check queued; check status`)).toBeVisible();
  const attempts = await sql(`SELECT count(*)::int AS count FROM commerce.payment_attempts p JOIN commerce.orders o ON o.id = p.order_id WHERE o.reference = $1`, [reference]);
  expect(attempts.rows[0]?.count).toBe(1);
  await context.close();
});

test("bulk refund checks queue a lookup of the existing refund", async ({ page, browser }) => {
  const { reference } = await buy(page, "liquid-eyeliner");
  const { context, page: admin } = await staffPage(browser, "ADMIN");
  await admin.goto("/staff/orders");
  await selectOrder(admin, reference);
  await admin.getByLabel("Action", { exact: true }).selectOption("REQUEST_REFUND");
  await admin.getByLabel("Reason", { exact: true }).fill("Synthetic refund check");
  const receipt = admin.getByLabel(`Verified payment for ${reference}`);
  await receipt.selectOption((await receipt.locator("option").nth(1).getAttribute("value"))!);
  await admin.getByLabel(`Refund amount for ${reference}`).fill("1000");
  admin.once("dialog", (dialog) => dialog.accept());
  await admin.getByRole("button", { name: "Apply to 1 selected" }).click();
  await expect(admin.getByText(`${reference}: Refund requested; awaiting approval`)).toBeVisible();
  await admin.getByRole("button", { name: "Start another action" }).click();
  await selectOrder(admin, reference);
  await admin.getByLabel("Action", { exact: true }).selectOption("APPROVE_REFUND");
  let record = admin.getByLabel(`Financial record for ${reference}`);
  await record.selectOption((await record.locator("option").nth(1).getAttribute("value"))!);
  await admin.getByLabel(`Reason for ${reference}`).fill("Approved after review");
  await admin.getByLabel("I reviewed this record and the evidence required for this action").check();
  admin.once("dialog", (dialog) => dialog.accept());
  await admin.getByRole("button", { name: "Apply to 1 selected" }).click();
  await expect(admin.getByText(`${reference}: Refund decision recorded; check status`)).toBeVisible();
  const changed = await sql(`UPDATE commerce.refunds r SET state = 'PENDING', version = r.version + 1 FROM commerce.refund_cases c, commerce.orders o WHERE r.case_id = c.id AND c.order_id = o.id AND o.reference = $1 AND r.reason = $2 RETURNING r.id`, [reference, "Synthetic refund check"]);
  expect(changed.rowCount).toBe(1);
  await admin.goto("/staff/orders");
  await selectOrder(admin, reference);
  await admin.getByLabel("Action", { exact: true }).selectOption("CHECK_REFUND");
  record = admin.getByLabel(`Financial record for ${reference}`);
  await record.selectOption((await record.locator("option").nth(1).getAttribute("value"))!);
  await admin.getByLabel(`Reason for ${reference}`).fill("Customer enquiry");
  await admin.getByLabel("I reviewed this record and the evidence required for this action").check();
  admin.once("dialog", (dialog) => dialog.accept());
  await admin.getByRole("button", { name: "Apply to 1 selected" }).click();
  await expect(admin.getByText(`${reference}: Provider check queued; check status`)).toBeVisible();
  const refunds = await sql(`SELECT count(*)::int AS count FROM commerce.refunds r JOIN commerce.refund_cases c ON c.id = r.case_id JOIN commerce.orders o ON o.id = c.order_id WHERE o.reference = $1`, [reference]);
  expect(refunds.rows[0]?.count).toBe(1);
  await context.close();
});

test("bulk refund decisions keep each order and amount separate", async ({ page, browser }) => {
  const first = await buy(page, "edge-control-gel");
  const secondPage = await browser.newPage({ baseURL: env.APP_ORIGIN });
  const second = await buy(secondPage, "makeup-sponge-pair");
  await secondPage.close();
  const refs = [first.reference, second.reference];
  const { context, page: admin } = await staffPage(browser, "ADMIN");
  await admin.goto("/staff/orders");
  for (const ref of refs) await selectOrder(admin, ref);
  await admin.getByLabel("Action", { exact: true }).selectOption("REQUEST_REFUND");
  await admin.getByLabel("Reason", { exact: true }).fill("Separate customer requests");
  for (const [index, ref] of refs.entries()) {
    const receipt = admin.getByLabel(`Verified payment for ${ref}`);
    await receipt.selectOption((await receipt.locator("option").nth(1).getAttribute("value"))!);
    await admin.getByLabel(`Refund amount for ${ref}`).fill(index === 0 ? "1000" : "500");
  }
  admin.once("dialog", (dialog) => dialog.accept());
  await admin.getByRole("button", { name: "Apply to 2 selected" }).click();
  for (const ref of refs) await expect(admin.getByText(`${ref}: Refund requested; awaiting approval`)).toBeVisible();
  await admin.getByRole("button", { name: "Start another action" }).click();
  for (const ref of refs) await selectOrder(admin, ref);
  await admin.getByLabel("Action", { exact: true }).selectOption("APPROVE_REFUND");
  for (const ref of refs) {
    const record = admin.getByLabel(`Financial record for ${ref}`);
    await record.selectOption((await record.locator("option").nth(1).getAttribute("value"))!);
    await admin.getByLabel(`Reason for ${ref}`).fill(`Reviewed ${ref}`);
    await admin.getByRole("group", { name: ref, exact: true }).getByLabel("I reviewed this record and the evidence required for this action").check();
  }
  admin.once("dialog", (dialog) => dialog.accept());
  await admin.getByRole("button", { name: "Apply to 2 selected" }).click();
  for (const ref of refs) await expect(admin.getByText(`${ref}: Refund decision recorded; check status`)).toBeVisible();
  const result = await sql(`SELECT o.reference, r.amount_rwf, r.state FROM commerce.refunds r JOIN commerce.refund_cases c ON c.id = r.case_id JOIN commerce.orders o ON o.id = c.order_id WHERE o.reference = ANY($1::text[]) ORDER BY o.reference`, [refs]);
  expect(result.rows).toHaveLength(2);
  expect(result.rows.find((r) => r.reference === refs[0])?.amount_rwf).toBe("1000");
  expect(result.rows.find((r) => r.reference === refs[1])?.amount_rwf).toBe("500");
  expect(result.rows.every((r) => ["APPROVED", "QUEUED", "SUBMITTED", "PENDING", "SUCCEEDED"].includes(r.state))).toBe(true);
  await context.close();
});

test("a staff-created order whose prompt failed can be re-quoted and prompted again", async ({ browser, request }) => {
  const name = `Requote ${randomUUID().slice(0, 8)}`;
  const { context, page: ops } = await staffPage(browser, "OPERATIONS");
  try {
    await ops.goto("/staff/orders");
    await ops.getByText("Create order", { exact: true }).click();
    const productOption = ops.getByLabel("Product option").locator("option").filter({ hasText: "Cream Blush" }).first();
    await ops.getByLabel("Product option").selectOption((await productOption.getAttribute("value"))!);
    await ops.getByRole("button", { name: "Add product" }).click();
    await ops.getByLabel("Recipient name").fill(name);
    await ops.getByLabel("Delivery phone (+2507…)").fill("+250788555111");
    await ops.getByLabel("Delivery latitude").fill("-1.945");
    await ops.getByLabel("Delivery longitude").fill("30.065");
    await ops.getByLabel("Customer confirmed this delivery pin").check();
    await ops.getByRole("button", { name: "Review total" }).click();
    await expect(ops.getByText(/Total: RWF/)).toBeVisible();
    // The simulated provider declines this number.
    await ops.getByLabel("Mobile money number").fill("+250788123001");
    await ops.getByLabel("The customer requested this prompt and confirmed the amount").check();
    await ops.getByRole("button", { name: "Request payment", exact: true }).click();
    await expect(ops.getByRole("heading", { name: "Payment requested" })).toBeVisible();
    const { rows } = await sql("SELECT id FROM commerce.orders WHERE recipient_name = $1", [name]);
    expect(rows).toHaveLength(1);
    const orderId = String(rows[0].id);

    // After the verified failure the quote is gone: staff get a new one instead of a dead end.
    const requote = ops.getByRole("button", { name: "Get a new quote" });
    await expect.poll(async () => {
      await runJobs(request);
      await ops.goto(`/staff/orders/${orderId}`);
      return requote.isVisible();
    }, { timeout: 90_000 }).toBe(true);
    await expect(ops.getByRole("button", { name: "Request payment" })).toHaveCount(0);
    await requote.click();
    await ops.getByRole("button", { name: "Get new quote" }).click();
    await expect(ops.getByRole("button", { name: "Request payment" })).toBeVisible({ timeout: 30_000 });
    await expect(requote).toHaveCount(0);
    const { rows: audit } = await sql("SELECT count(*)::int AS n FROM commerce.audit_events WHERE entity_id = $1 AND action = 'ORDER_REQUOTED'", [orderId]);
    expect(audit[0].n).toBe(1);
    expect((await sql("SELECT count(*)::int AS n FROM commerce.orders WHERE recipient_name = $1", [name])).rows[0].n).toBe(1);
  } finally {
    await context.close();
  }
});
