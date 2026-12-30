import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import sharp from "sharp";
import { expect, test, type Browser, type Page } from "./fixtures";
import { adminHeader, appOrigin, axeViolations, expectNoHorizontalScroll } from "./helpers";

// Phase 2 M1 vendor onboarding in a real browser against the production build: an ADMIN opens
// seller applications, a new seller walks /sell (test Turnstile, KYC upload, dispatch, payout,
// e-mailed step-up code), and Operations (aal2) reviews the flattened documents and approves.
// Desktop 1280px, Android 360x780 and small phone 320x568. Synthetic data, fake providers, the
// local TEST database only; the step-up code is read from the simulated mailbox (no bypass).

test.describe.configure({ mode: "serial" });

const env: Record<string, string> = {};
for (const line of fs.readFileSync(path.resolve(import.meta.dirname, "..", "..", ".env.test"), "utf8").split(/\r?\n/)) {
  const i = line.indexOf("=");
  if (i > 0 && !line.startsWith("#")) env[line.slice(0, i)] = line.slice(i + 1);
}

const PASSWORD = "synthetic-Seller-2026";
const MARKETPLACE_LABEL = "Seller products visible to shoppers";
const SIGNUP_LABEL = "Open seller applications on the Sell page (/sell)";

type Size = { width: number; height: number };

async function sql<T extends pg.QueryResultRow>(text: string, values: unknown[] = []): Promise<T[]> {
  if (env.APP_ENV !== "test" || !new URL(env.MIGRATION_DATABASE_URL!).pathname.endsWith("beautybox_test")) {
    throw new Error("TEST target only");
  }
  const client = new pg.Client({ connectionString: env.MIGRATION_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query<T>(text, values as never)).rows;
  } finally {
    await client.end();
  }
}

/**
 * The newest 6-digit code in the simulated mailbox for this address. The job worker is deliberately not
 * called: the server sends the code itself, straight after it answers the request for one.
 */
async function emailedCode(email: string): Promise<string> {
  let code = "";
  await expect
    .poll(async () => {
      const rows = await sql<{ body: string }>(
        "SELECT body FROM devsim.email_messages WHERE recipient = $1 AND subject LIKE '%verification code%' ORDER BY created_at DESC LIMIT 1",
        [email],
      );
      code = /code is (\d{6})/.exec(rows[0]?.body ?? "")?.[1] ?? "";
      return code;
    }, { timeout: 20_000 })
    .toMatch(/^\d{6}$/);
  return code;
}

async function operationsHeader(): Promise<string> {
  const authUserId = randomUUID();
  await sql("INSERT INTO commerce.staff_members (auth_user_id, email, display_name, role) VALUES ($1, $2, $3, 'OPERATIONS')", [
    authUserId,
    `operations-${authUserId.slice(0, 8)}@example.test`,
    "E2E Operations",
  ]);
  return `${authUserId}:aal2`;
}

async function staffSession(browser: Browser, header: string, viewport: Size) {
  // Reduced motion: accessibility scans must see settled colours, not a mid-transition frame.
  const context = await browser.newContext({ baseURL: appOrigin(), reducedMotion: "reduce", extraHTTPHeaders: { "x-test-staff": header }, viewport });
  return { context, page: await context.newPage() };
}

/** No sideways scrolling: the page is never wider than the window (and never past its own client width). */
async function expectFits(page: Page, where: string) {
  const sizes = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
  expect(sizes.scroll, `${where}: scrollWidth ${sizes.scroll} > innerWidth ${sizes.inner}`).toBeLessThanOrEqual(sizes.inner);
  await expectNoHorizontalScroll(page);
}

async function expectAccessible(page: Page, where: string) {
  const serious = (await axeViolations(page)).filter((violation) => violation.impact === "critical" || violation.impact === "serious");
  expect(
    serious.map((violation) => `${violation.id} (${violation.impact}): ${violation.nodes.map((node) => node.target.join(" ")).join(", ")}`),
    `${where}: critical or serious accessibility violations`,
  ).toEqual([]);
}

/** Axe, plus the no-sideways-scroll check at the phone widths. */
async function audit(page: Page, where: string) {
  await expectAccessible(page, where);
  if ((page.viewportSize()?.width ?? 1280) <= 360) await expectFits(page, where);
}

// Runs even when a journey fails, so later spec files never inherit open seller applications. The last
// test closes them through the Settings page; this closes them through the same audited API if it did not run.
test.afterAll(async ({ playwright }) => {
  const api = await playwright.request.newContext({
    baseURL: appOrigin(),
    extraHTTPHeaders: { "x-test-staff": await adminHeader(), origin: appOrigin() },
  });
  try {
    const current = await api.get("/api/v1/staff/settings");
    expect(current.status()).toBe(200);
    const settings = await current.json();
    if (!settings.vendorSignupEnabled) return;
    const closed = await api.put("/api/v1/staff/settings", {
      headers: { "Idempotency-Key": randomUUID() },
      data: {
        settings: { ...settings, vendorSignupEnabled: false },
        expectedVersion: settings.version,
        reason: "Close seller applications after the browser rehearsal",
      },
    });
    expect(closed.status(), await closed.text()).toBe(200);
  } finally {
    await api.dispose();
  }
});

async function saveSellerSwitch(page: Page, open: boolean) {
  const signup = page.getByRole("checkbox", { name: SIGNUP_LABEL, exact: true }).filter({ visible: true });
  await signup.setChecked(open);
  await page.getByLabel("Reason for this change").filter({ visible: true }).fill(open ? "Open seller applications for the browser rehearsal" : "Close seller applications after the browser rehearsal");
  await page.getByRole("button", { name: "Save new version" }).filter({ visible: true }).click();
  await expect(page.getByText("Saved as a new settings version.").filter({ visible: true })).toBeVisible();
  await page.reload();
  await expect(signup).toBeChecked({ checked: open });
}

test("an ADMIN opens seller applications at 360px while seller products stay locked off", async ({ page, browser }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto("/sell");
  await expect(page.getByText("Seller applications are closed for now").filter({ visible: true })).toBeVisible();
  await audit(page, "/sell closed");

  const admin = await staffSession(browser, await adminHeader(), { width: 360, height: 780 });
  await admin.page.goto("/staff/settings");
  await expect(admin.page.getByRole("heading", { name: "Settings", exact: true }).filter({ visible: true })).toBeVisible();
  const marketplace = admin.page.getByRole("checkbox", { name: MARKETPLACE_LABEL, exact: true }).filter({ visible: true });
  await expect(marketplace).toBeDisabled();
  await expect(marketplace).not.toBeChecked();
  await expect(admin.page.getByRole("checkbox", { name: SIGNUP_LABEL, exact: true }).filter({ visible: true })).not.toBeChecked();
  // Staff are told the same switch also carries seller verification codes.
  await expect(admin.page.getByRole("checkbox", { name: /^Customer messages: .*Seller verification codes/ }).filter({ visible: true })).toBeVisible();
  await expectFits(admin.page, "/staff/settings");
  await saveSellerSwitch(admin.page, true);
  await expect(marketplace).toBeDisabled();
  await expect(marketplace).not.toBeChecked();
  await expectFits(admin.page, "/staff/settings after saving");
  await admin.context.close();

  const [settings] = await sql<{ vendor_signup_enabled: boolean; marketplace_enabled: boolean }>(
    "SELECT vendor_signup_enabled, marketplace_enabled FROM commerce.settings_versions ORDER BY version DESC LIMIT 1",
  );
  expect(settings).toEqual({ vendor_signup_enabled: true, marketplace_enabled: false });
});

// ---- The seller application, then the staff review -------------------------------------------

type Journey = {
  name: string;
  viewport: Size;
  hours: { choose: string; shown: string };
  /** The name on the payout account; "same" repeats the name on the documents. */
  holder: "same" | "different";
  payout: { method: "BANK_TRANSFER" | "MTN_MOMO_RWA" | "AIRTEL_RWA"; destination: string; label: string; masked: string };
};

const JOURNEYS: Journey[] = [
  { name: "desktop 1280px", viewport: { width: 1280, height: 800 }, holder: "same", hours: { choose: "Mon–Sat 08:00–19:00", shown: "Mon–Sat 08:00–19:00" }, payout: { method: "BANK_TRANSFER", destination: "000123456789", label: "Bank transfer", masked: "••••6789" } },
  { name: "Android 360x780", viewport: { width: 360, height: 780 }, holder: "different", hours: { choose: "Every day 08:00–20:00", shown: "Every day 08:00–20:00" }, payout: { method: "MTN_MOMO_RWA", destination: "0788 200 360", label: "MTN Mobile Money", masked: "+250 7•• ••• 360" } },
  { name: "small phone 320x568", viewport: { width: 320, height: 568 }, holder: "different", hours: { choose: "Custom hours", shown: "Mon–Fri 08:00–19:00, Sat 09:00–13:00" }, payout: { method: "AIRTEL_RWA", destination: "0732 200 320", label: "Airtel Money", masked: "+250 7•• ••• 320" } },
];

/** A synthetic certificate photo large enough for the server's 300px minimum. */
const certificatePng = () =>
  sharp({ create: { width: 640, height: 900, channels: 3, background: { r: 244, g: 240, b: 232 } } }).png().toBuffer();

/** A synthetic minimal PDF. The fake flattener never parses it; the hosted one is not exercised here. */
const certificatePdf = Buffer.from("%PDF-1.4\n% synthetic browser-test document\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n", "latin1");

for (const journey of JOURNEYS) {
  test(`${journey.name}: a seller applies on /sell and Operations approves the shop`, async ({ page, browser }) => {
    test.setTimeout(240_000);
    await page.setViewportSize(journey.viewport);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const suffix = `${journey.viewport.width}-${randomUUID().slice(0, 8)}`;
    const email = `seller-${suffix}@example.test`;
    const shopName = `Synthetic Glow ${suffix}`;
    const slug = `synthetic-glow-${suffix}`;
    const documentName = `Synthetic Glow Trading ${suffix}`;
    const holderName = journey.holder === "same" ? documentName : "Synthetic Seller";
    const preview = page.getByText(`beautyboxmarket.com/shops/${slug}`, { exact: true }).filter({ visible: true });

    const boundRequests: Array<{ step: string; sellerId: string | null }> = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith("/api/v1/vendor/step-up")) {
        boundRequests.push({ step: request.method(), sellerId: request.method() === "GET" ? url.searchParams.get("expectedSellerId") : request.postDataJSON().expectedSellerId });
      }
      const step = url.pathname.match(/\/vendor\/(kyc|media|onboarding)\/(?:[^/]+\/)?(upload-intents|content|finalize|submit)$/);
      if (!step) return;
      const sellerId = step[2] === "upload-intents" || step[2] === "submit"
        ? request.postDataJSON().expectedSellerId : url.searchParams.get("expectedSellerId");
      boundRequests.push({ step: step[1] + "/" + step[2], sellerId });
    });

    // ---- Account ----
    await page.goto("/sell");
    await expect(page.getByRole("heading", { name: "Sell on BeautyBOX", exact: true }).filter({ visible: true })).toBeVisible();
    await expect(page.getByRole("form", { name: "Create your seller account" }).filter({ visible: true })).toBeVisible();
    await expect(page.getByText("Security check complete.").filter({ visible: true })).toBeVisible();
    await audit(page, "/sell sign-up");
    await page.getByLabel("Your name or shop name").filter({ visible: true }).fill(shopName);
    await page.getByLabel("Email", { exact: true }).filter({ visible: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).filter({ visible: true }).fill(PASSWORD);
    await page.getByRole("button", { name: "Create account and start" }).filter({ visible: true }).click();

    // ---- Step 1: shop and business details ----
    await expect(page.getByRole("heading", { name: "Step 1 of 4: Your shop" }).filter({ visible: true })).toBeVisible();
    await page.getByLabel("Shop name", { exact: true }).filter({ visible: true }).fill(shopName);
    // The link is derived from the name, including when the signup name is unchanged.
    await expect(page.getByLabel("Shop web link").filter({ visible: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Edit shop link" }).filter({ visible: true })).toHaveCount(0);
    await expect(preview).toBeVisible();
    await page.getByLabel("About your shop").filter({ visible: true }).fill("Synthetic test shop for the browser rehearsal.");
    await page.getByLabel("Area of Kigali").filter({ visible: true }).selectOption("Kimironko");
    await page.getByRole("radio", { name: /^Registered business/ }).filter({ visible: true }).check();
    await page.getByLabel("Contact phone").filter({ visible: true }).fill("0788 123 456");
    await page.getByLabel("Business TIN").filter({ visible: true }).fill("100200300");

    // ---- Reload before saving: the copy on this device brings the shop details back, and nothing private ----
    const kept = () => page.evaluate(() => Object.entries(window.localStorage).find(([key]) => key.startsWith("beautybox:sell-draft:"))?.[1] ?? "");
    await expect.poll(kept).toContain("Kimironko");
    await expect.poll(kept).toContain("REGISTERED_BUSINESS");
    expect(await kept()).not.toMatch(/0788 123 456|100200300/);
    // No waiting for "Saved": a save still out, or one sent as the page closes, is waited for by the reloaded page.
    await page.reload();
    await expect(page.getByLabel("Shop name", { exact: true }).filter({ visible: true })).toHaveValue(shopName);
    await expect(page.getByLabel("Area of Kigali").filter({ visible: true })).toHaveValue("Kimironko");
    await expect(preview).toBeVisible();
    await expect(page.getByLabel("Contact phone").filter({ visible: true })).toHaveValue("");
    await page.getByLabel("Contact phone").filter({ visible: true }).fill("0788 123 456");
    await page.getByLabel("Business TIN").filter({ visible: true }).fill("100200300");
    await audit(page, "/sell step 1");
    if (journey.viewport.width === 1280) {
      await page.getByLabel("Choose a logo picture").filter({ visible: true }).setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: await certificatePng() });
      await page.getByRole("button", { name: "Upload logo" }).filter({ visible: true }).click();
      await expect(page.getByText("Logo saved", { exact: true }).filter({ visible: true })).toBeVisible();
    }
    await page.getByRole("button", { name: "Save and continue" }).filter({ visible: true }).click();

    // ---- Step 2: documents (a PNG and a PDF) ----
    await expect(page.getByRole("heading", { name: "Step 2 of 4: Documents" }).filter({ visible: true })).toBeVisible();
    await page.getByLabel("Choose a file for Business registration certificate").filter({ visible: true }).setInputFiles({ name: "rdb-certificate.png", mimeType: "image/png", buffer: await certificatePng() });
    await page.getByLabel("Choose a file for Tax (TIN) certificate").filter({ visible: true }).setInputFiles({ name: "tin-certificate.pdf", mimeType: "application/pdf", buffer: certificatePdf });
    await page.getByRole("button", { name: "Upload selected documents" }).filter({ visible: true }).click();
    await expect(page.getByText("Documents uploaded.").filter({ visible: true })).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText("Ready for review", { exact: true }).filter({ visible: true })).toHaveCount(2);
    await audit(page, "/sell step 2");

    // ---- Reload part-way: everything shown comes back from the server ----
    await page.evaluate(() => {
      window.localStorage.clear();
      window.sessionStorage.clear();
    });
    await page.reload();
    await expect(page.getByRole("heading", { name: "Step 2 of 4: Documents" }).filter({ visible: true })).toBeVisible();
    await expect(page.getByText("Ready for review", { exact: true }).filter({ visible: true })).toHaveCount(2);
    await page.getByRole("button", { name: "Back" }).filter({ visible: true }).click();
    await expect(page.getByLabel("Shop name", { exact: true }).filter({ visible: true })).toHaveValue(shopName);
    await expect(preview).toBeVisible();
    await expect(page.getByLabel("Area of Kigali").filter({ visible: true })).toHaveValue("Kimironko");
    await expect(page.getByText(/^Contact phone:/).filter({ visible: true })).toBeVisible();
    await expect(page.getByText(/^Business TIN:/).filter({ visible: true })).toBeVisible();
    // The saved phone and TIN are never read back into a field.
    await expect(page.getByText("0788 123 456").filter({ visible: true })).toHaveCount(0);
    await expect(page.getByText("100200300").filter({ visible: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Save and continue" }).filter({ visible: true }).click();
    await expect(page.getByRole("heading", { name: "Step 2 of 4: Documents" }).filter({ visible: true })).toBeVisible();
    await page.getByLabel("Business name on your RDB certificate").filter({ visible: true }).fill(documentName);
    await page.getByRole("button", { name: "Continue", exact: true }).filter({ visible: true }).click();

    // ---- Step 3: Kigali dispatch point and payout ----
    await expect(page.getByRole("heading", { name: "Step 3 of 4: Dispatch and payout" }).filter({ visible: true })).toBeVisible();
    await page.getByLabel("Name of this place").filter({ visible: true }).fill("Kimironko stockroom");
    await page.getByLabel("Street or landmark").filter({ visible: true }).fill("KG 11 Ave, near Kimironko market");
    await page.getByLabel("Map pin: latitude").filter({ visible: true }).fill("-1.9441");
    await page.getByLabel("Map pin: longitude").filter({ visible: true }).fill("30.1127");
    await page.getByLabel("Payout method").filter({ visible: true }).selectOption(journey.payout.method);
    await page.getByLabel(journey.payout.method === "BANK_TRANSFER" ? "Bank account number" : "Mobile Money number").filter({ visible: true }).fill(journey.payout.destination);
    if (journey.viewport.width === 1280) {
      await test.step("hours error is announced on the focused radio", async () => {
        await page.getByRole("button", { name: "Save and continue" }).filter({ visible: true }).click();
        const firstHours = page.getByRole("radio", { name: "Mon–Sat 08:00–19:00" }).filter({ visible: true });
        await expect(firstHours).toBeFocused();
        await expect(firstHours).toHaveAttribute("aria-invalid", "true");
        await expect(firstHours).toHaveAccessibleDescription("Choose your opening hours.");
        await expect(page.getByRole("group", { name: "When riders can collect" }).filter({ visible: true })).toHaveAccessibleDescription("Choose your opening hours.");
      });
    }
    await page.getByRole("radio", { name: journey.hours.choose }).filter({ visible: true }).check();
    if (journey.hours.choose === "Custom hours") {
      await page.getByRole("checkbox", { name: "Saturday" }).filter({ visible: true }).check();
      await page.getByLabel("Saturday Opens").filter({ visible: true }).fill("09:00");
      await page.getByLabel("Saturday Closes").filter({ visible: true }).fill("13:00");
      // A time with its picker button needs about 120px; narrower fields cut the digits off.
      for (const name of ["Saturday Opens", "Saturday Closes"]) {
        const field = await page.getByLabel(name).filter({ visible: true }).boundingBox();
        expect(field!.width, `${name} is too narrow to read`).toBeGreaterThanOrEqual(120);
      }
    }
    await page.getByLabel("Name on the account").filter({ visible: true }).fill(holderName);
    const everythingKept = () => page.evaluate(() => JSON.stringify(Object.entries(window.localStorage)));
    for (const secret of [journey.payout.destination, journey.payout.destination.replace(/\s+/g, ""), "0788 123 456", "0788123456", "100200300", PASSWORD, documentName, "KG 11 Ave", "30.1127"]) {
      expect(await everythingKept(), "the copy on this device holds no private detail").not.toContain(secret);
    }
    await expect(page.getByText("Must match the name on your National ID or RDB certificate so payouts are not delayed.").filter({ visible: true })).toBeVisible();
    await audit(page, "/sell step 3");
    await page.getByRole("button", { name: "Save and continue" }).filter({ visible: true }).click();

    // ---- Step 4: agreement, security check, e-mailed code ----
    await expect(page.getByRole("heading", { name: "Step 4 of 4: Review and send" }).filter({ visible: true })).toBeVisible();
    await expect(page.getByText("Everything we need is in place").filter({ visible: true })).toBeVisible();
    // Only the masked form of the payout number comes back.
    await expect(page.getByText(`${journey.payout.label} to ${journey.payout.masked}`, { exact: true }).filter({ visible: true })).toBeVisible();

    // ---- Reload after step 3: the dispatch point comes back from the server ----
    await page.reload();
    await expect(page.getByRole("heading", { name: "Step 4 of 4: Review and send" }).filter({ visible: true })).toBeVisible();
    await page.getByRole("button", { name: "Back" }).filter({ visible: true }).click();
    await expect(page.getByRole("heading", { name: "Step 3 of 4: Dispatch and payout" }).filter({ visible: true })).toBeVisible();
    await expect(page.getByLabel("Name of this place").filter({ visible: true })).toHaveValue("Kimironko stockroom");
    await expect(page.getByLabel("Street or landmark").filter({ visible: true })).toHaveValue("KG 11 Ave, near Kimironko market");
    await expect(page.getByLabel("Map pin: latitude").filter({ visible: true })).toHaveValue("-1.9441");
    await expect(page.getByLabel("Map pin: longitude").filter({ visible: true })).toHaveValue("30.1127");
    await page.reload();
    await expect(page.getByRole("heading", { name: "Step 4 of 4: Review and send" }).filter({ visible: true })).toBeVisible();
    await expect(page.getByText(journey.hours.shown, { exact: true }).filter({ visible: true })).toBeVisible();

    // ---- The full agreement opens over the application; closing it returns to the button ----
    const read = page.getByRole("button", { name: "Read full Seller Agreement" }).filter({ visible: true });
    await read.click();
    const agreement = page.getByRole("dialog", { name: /^Synthetic test agreement/ }).filter({ visible: true });
    await expect(agreement).toBeVisible();
    await audit(page, "/sell agreement dialog");
    await page.keyboard.press("Escape");
    await expect(agreement).toBeHidden();
    await expect(read).toBeFocused();
    await expect(page.getByRole("heading", { name: "Step 4 of 4: Review and send" }).filter({ visible: true })).toBeVisible();

    const accept = page.getByRole("checkbox", { name: /accept the BeautyBOX Seller Agreement/ }).filter({ visible: true });
    const box = await accept.boundingBox();
    expect(Math.min(box!.width, box!.height)).toBeGreaterThanOrEqual(44);
    await accept.check();
    const send = page.getByRole("button", { name: "Send application" }).filter({ visible: true });
    await expect(send).toBeEnabled();
    await audit(page, "/sell step 4");
    await send.click();
    const dialog = page.getByRole("dialog", { name: "Confirm it is you" }).filter({ visible: true });
    await expect(dialog).toBeVisible();
    const sentTo = dialog.getByText(`Your 6-digit code goes to ${email}.`, { exact: false }).filter({ visible: true });
    await expect(sentTo).toBeVisible();
    await audit(page, "/sell step-up dialog");
    const code = await emailedCode(email);
    expect(await everythingKept(), "the e-mailed code is never kept on the device").not.toContain(code);

    if (journey.viewport.width === 1280) {
      await test.step("closing the code window returns the cursor to Send application", async () => {
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        await expect(send).toBeFocused();
        await send.click();
        await expect(dialog).toBeVisible();
        await dialog.getByRole("button", { name: "Cancel" }).filter({ visible: true }).click();
        await expect(dialog).toBeHidden();
        await expect(send).toBeFocused();
        // Opening it again uses the same code: no second one is sent.
        await send.click();
        await expect(dialog).toBeVisible();
        await expect(sentTo).toBeVisible();
      });
    }

    if (journey.viewport.width === 1280) {
      await test.step("422 shows Fix buttons that move focus to the field", async () => {
        // The server names a missing item this screen did not know about, and the fresh look fails.
        await page.route("**/api/v1/vendor/onboarding/submit", (route) =>
          route.fulfill({
            status: 422,
            contentType: "application/json",
            body: JSON.stringify({ code: "VALIDATION_ERROR", message: "Complete the missing parts of your application.", fieldErrors: [{ field: "kycHolderName", message: "This is required before you can submit." }] }),
          }),
        );
        await page.route((url) => url.pathname === "/api/v1/vendor/onboarding", (route) => (route.request().method() === "GET" ? route.abort() : route.continue()));
        await dialog.getByLabel("6-digit code").filter({ visible: true }).fill(code);
        await dialog.getByRole("button", { name: "Send application" }).filter({ visible: true }).click();
        await expect(dialog).toBeHidden();
        const fix = page.getByRole("button", { name: "Fix in step 2" }).filter({ visible: true });
        await expect(fix).toBeFocused();
        const again = page.getByRole("button", { name: "Check again", exact: true }).filter({ visible: true });
        await expect(again).toBeVisible();
        // Looking again still fails: the seller is told so, and can try once more.
        await again.click();
        await expect(page.getByText("We still could not look at your application. Check your connection, then choose Check again.").filter({ visible: true })).toBeVisible();
        await expect(again).toBeVisible();
        await page.unrouteAll({ behavior: "wait" });
        await fix.click();
        await expect(page.getByRole("heading", { name: "Step 2 of 4: Documents" }).filter({ visible: true })).toBeVisible();
        await expect(page.getByLabel("Business name on your RDB certificate").filter({ visible: true })).toBeFocused();
      });
    }

    // ---- The phone drops the tab: the same code is still the one to type, and no second one is sent ----
    await page.reload();
    await test.step("step 4 says a code is still open after reload", async () => {
      await expect(page.getByText(`A code was already sent to ${email}.`, { exact: false }).filter({ visible: true })).toBeVisible();
    });
    await accept.check();
    await expect(send).toBeEnabled();
    await send.click();
    await expect(sentTo).toBeVisible();
    await expect(dialog.getByLabel("6-digit code").filter({ visible: true })).toBeVisible();
    const [codes] = await sql<{ sent: string }>(
      "SELECT count(*) AS sent FROM devsim.email_messages WHERE recipient = $1 AND subject LIKE '%verification code%'",
      [email],
    );
    expect(Number(codes!.sent)).toBe(1);
    const digits = dialog.getByLabel("6-digit code").filter({ visible: true });
    const confirm = dialog.getByRole("button", { name: "Send application" }).filter({ visible: true });
    if (journey.viewport.width === 1280) {
      await page.route("**/vendor/onboarding/submit", route => route.fulfill({
        status: 401, json: { code: "UNAUTHORIZED", reason: "SESSION_ENDED", message: "Sign in again." },
      }), { times: 1 });
      await digits.fill(code);
      await confirm.click();
      await expect(page.getByText(/You are signed out/).filter({ visible: true })).toBeVisible();
      await page.reload();
      await accept.check();
      await send.click();
    }
    await digits.fill(code === "123456" ? "654321" : "123456");
    await confirm.click();
    await expect(dialog.getByText(/invalid or has expired/).filter({ visible: true }).first()).toBeVisible({ timeout: 4000 });
    await dialog.getByLabel("6-digit code").filter({ visible: true }).fill(code);
    // The local confirmation appears before router.refresh() replaces the route metadata.
    // Waiting for a title alone can match the old one just before it disappears, and Next.js
    // can close the RSC stream as ERR_ABORTED once read, so wait for the response and its
    // request lifecycle to settle before running axe.
    const isSellRefresh = (request: { url(): string; headers(): Record<string, string> }) =>
      new URL(request.url()).pathname === "/sell" && request.headers().rsc === "1";
    let stopListening = () => {};
    const refreshSettled = new Promise<void>((resolve) => {
      const done = (request: { url(): string; headers(): Record<string, string> }) => {
        if (!isSellRefresh(request)) return;
        stopListening();
        resolve();
      };
      stopListening = () => {
        page.off("requestfinished", done);
        page.off("requestfailed", done);
      };
      page.on("requestfinished", done);
      page.on("requestfailed", done);
    });
    try {
      await Promise.all([
        page.waitForResponse(response => isSellRefresh(response.request())),
        refreshSettled,
        dialog.getByRole("button", { name: "Send application" }).filter({ visible: true }).click(),
      ]);
    } finally {
      stopListening();
    }
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.getByText("Your application has been sent").filter({ visible: true })).toBeVisible();
    await expect(page).toHaveTitle("Sell on BeautyBOX | BeautyBOX");
    await audit(page, "/sell sent");

    const [seller] = await sql<{ id: string; status: string }>(
      "SELECT s.id, s.status::text AS status FROM commerce.sellers s JOIN commerce.seller_memberships m ON m.seller_id = s.id WHERE m.email = $1",
      [email],
    );
    expect(seller?.status).toBe("PENDING_APPROVAL");
    expect(boundRequests.map(({ step }) => step)).toEqual(expect.arrayContaining([
      "kyc/upload-intents", "kyc/content", "kyc/finalize", "onboarding/submit",
      ...(journey.viewport.width === 1280 ? ["media/upload-intents", "media/content", "media/finalize"] : []),
    ]));
    expect([...new Set(boundRequests.map((request) => request.sellerId))]).toEqual([seller!.id]);

    // ---- The seller workspace while waiting ----
    await page.goto("/vendor");
    await expect(page.getByText("We are reviewing your application").filter({ visible: true })).toBeVisible();
    await expect(page.getByText("Waiting for BeautyBOX review", { exact: true }).filter({ visible: true })).toBeVisible();
    await audit(page, "/vendor waiting");

    // ---- Operations (aal2) reviews the flattened documents and approves ----
    const ops = await staffSession(browser, await operationsHeader(), journey.viewport);
    await ops.page.goto("/staff/vendors");
    await expect(ops.page.getByRole("heading", { name: "Seller shops", exact: true }).filter({ visible: true })).toBeVisible();
    await audit(ops.page, "/staff/vendors");
    await ops.page.getByRole("link", { name: shopName, exact: true }).filter({ visible: true }).click();
    await expect(ops.page.getByRole("heading", { name: shopName, exact: true }).filter({ visible: true })).toBeVisible();
    await expect(ops.page.getByText("Everything an approval needs is in place.").filter({ visible: true })).toBeVisible();
    await expect(ops.page.getByText(/^1 page, about \d+\.\d MB\. Opening a page is recorded in the audit trail\.$/).filter({ visible: true })).toHaveCount(2);
    await expect(ops.page.getByRole("status").filter({ visible: true, hasText: "These two names are different" })).toHaveCount(0);
    for (const label of ["Business registration certificate", "Tax (TIN) certificate"]) {
      const pages = ops.page.getByRole("group", { name: `Pages of ${label}` }).filter({ visible: true });
      await pages.getByRole("button", { name: "Show page 1" }).filter({ visible: true }).click();
      const preview = ops.page.getByRole("img", { name: `${label}, page 1 of 1` }).filter({ visible: true });
      await expect(preview).toBeVisible();
      await expect.poll(() => preview.evaluate((img: HTMLImageElement) => (img.complete ? img.naturalWidth : 0))).toBeGreaterThan(0);
    }
    await expect(ops.page.getByText(journey.hours.shown, { exact: true }).filter({ visible: true })).toBeVisible();
    // Once under the documents' name, and again as the payout name when the two match.
    await expect(ops.page.getByText(documentName, { exact: true }).filter({ visible: true })).toHaveCount(journey.holder === "same" ? 2 : 1);
    await expect(ops.page.getByText("These two names are different").filter({ visible: true })).toHaveCount(journey.holder === "same" ? 0 : 1);
    await audit(ops.page, "/staff/vendors detail with previews");
    await ops.page.getByRole("button", { name: "Approve shop", exact: true }).filter({ visible: true }).click();
    const approval = ops.page.getByRole("dialog", { name: `Approve ${shopName}` }).filter({ visible: true });
    await approval.getByLabel("Reason").filter({ visible: true }).fill("Synthetic documents checked in the browser rehearsal");
    await audit(ops.page, "/staff/vendors approval dialog");
    await approval.getByRole("button", { name: "Approve shop", exact: true }).filter({ visible: true }).click();
    await expect(approval).toBeHidden();
    await expect(ops.page.getByText("Approved", { exact: true }).filter({ visible: true }).first()).toBeVisible();
    await expect(ops.page.getByRole("button", { name: "Pause shop", exact: true }).filter({ visible: true })).toBeVisible();
    await audit(ops.page, "/staff/vendors approved");
    await ops.context.close();

    const [approved] = await sql<{ status: string; documents: string[] }>(
      "SELECT s.status::text AS status, array(SELECT d.status::text FROM commerce.seller_kyc_documents d WHERE d.seller_id = s.id ORDER BY 1) AS documents FROM commerce.sellers s WHERE s.id = $1",
      [seller!.id],
    );
    expect(approved).toEqual({ status: "APPROVED", documents: ["APPROVED", "APPROVED"] });

    await page.goto("/vendor");
    await expect(page.getByText("Your shop is approved").filter({ visible: true })).toBeVisible();
    await audit(page, "/vendor approved");
  });
}

// ---- Autosave of an unfinished application (Phase 2 M2b) ------------------------------------------

/** Opens seller applications if they are closed, so an autosave test also runs on its own (-g). */
async function ensureApplicationsOpen(page: Page) {
  const headers = { "x-test-staff": await adminHeader(), origin: appOrigin() };
  const current = await page.request.get("/api/v1/staff/settings", { headers });
  expect(current.status()).toBe(200);
  const settings = await current.json();
  if (settings.vendorSignupEnabled) return;
  const opened = await page.request.put("/api/v1/staff/settings", {
    headers: { ...headers, "Idempotency-Key": randomUUID() },
    data: { settings: { ...settings, vendorSignupEnabled: true }, expectedVersion: settings.version, reason: "Open seller applications for the browser rehearsal" },
  });
  expect(opened.status(), await opened.text()).toBe(200);
}

/** A new seller who has saved step 1 and is on step 2. Each autosave test makes its own. */
async function sellerOnDocuments(page: Page) {
  await ensureApplicationsOpen(page);
  const suffix = randomUUID().slice(0, 8);
  const email = `autosave-${suffix}@example.test`;
  await page.goto("/sell");
  await expect(page.getByText("Security check complete.").filter({ visible: true })).toBeVisible();
  await page.getByLabel("Your name or shop name").filter({ visible: true }).fill(`Autosave Glow ${suffix}`);
  await page.getByLabel("Email", { exact: true }).filter({ visible: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).filter({ visible: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Create account and start" }).filter({ visible: true }).click();
  await expect(page.getByRole("heading", { name: "Step 1 of 4: Your shop" }).filter({ visible: true })).toBeVisible();
  await page.getByLabel("Shop name", { exact: true }).filter({ visible: true }).fill(`Autosave Glow ${suffix}`);
  await expect(page.getByText(`beautyboxmarket.com/shops/autosave-glow-${suffix}`, { exact: true }).filter({ visible: true })).toBeVisible();
  await page.getByLabel("Area of Kigali").filter({ visible: true }).selectOption("Remera");
  await page.getByRole("radio", { name: /^Individual/ }).filter({ visible: true }).check();
  await page.getByLabel("Contact phone").filter({ visible: true }).fill("0788 777 360");
  await page.getByRole("button", { name: "Save and continue" }).filter({ visible: true }).click();
  await expect(page.getByRole("heading", { name: "Step 2 of 4: Documents" }).filter({ visible: true })).toBeVisible();
  const row = async () =>
    (await sql<{ id: string; version: number; name: string; bio: string | null; kyc_holder_name: string | null }>(
      "SELECT s.id, s.version, s.name, s.bio, s.kyc_holder_name FROM commerce.sellers s JOIN commerce.seller_memberships m ON m.seller_id = s.id WHERE m.email = $1",
      [email],
    ))[0]!;
  return { email, suffix, row };
}

const draftKeys = (page: Page) => page.evaluate(() => Object.keys(window.localStorage).filter((key) => key.startsWith("beautybox:sell-draft:")));

test("reload within 2 seconds restores the typed draft", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 360, height: 780 });
  const { suffix, row } = await sellerOnDocuments(page);

  // The name on the ID is typed and the page reloads at once: before the pause that starts a save,
  // and without waiting for "Saved". It is never kept on this device; the save sent as the page
  // closes brings it back.
  const holder = `Synthetic Holder ${suffix}`;
  const field = page.getByLabel("Full name on your ID").filter({ visible: true });
  await field.fill(holder);
  const typedAt = Date.now();
  expect(await page.evaluate(() => JSON.stringify(Object.entries(window.localStorage)))).not.toContain(holder);
  await page.waitForTimeout(300);
  await page.reload();
  const reloadedAfter = Date.now() - typedAt;
  test.info().annotations.push({ type: "reload-started-after-ms", description: String(reloadedAfter) });
  expect(reloadedAfter, "the reload happens within 2 seconds of the last key").toBeLessThan(2_000);
  await expect(page.getByRole("heading", { name: "Step 2 of 4: Documents" }).filter({ visible: true })).toBeVisible();
  await expect(field).toHaveValue(holder);
  expect((await row()).kyc_holder_name).toBe(holder);
  expect(await page.evaluate(() => JSON.stringify(Object.entries(window.localStorage)))).not.toContain(holder);
  // Nothing is left for a later page to wait for, and no conflict is blamed on another screen.
  expect(await page.evaluate(() => window.sessionStorage.getItem("beautybox:sell-final-save"))).toBeNull();
  await expect(page.getByText(/We loaded the latest version/i).filter({ visible: true })).toHaveCount(0);
});

test("Save and continue locks edits during both the flush and the manual save", async ({ page }) => {
  await sellerOnDocuments(page);
  await page.getByRole("button", { name: "Back" }).filter({ visible: true }).click();
  await page.getByRole("button", { name: "Change phone" }).filter({ visible: true }).click();
  const phone = page.getByLabel("Contact phone").filter({ visible: true });
  await phone.fill("0788 123 456");
  await page.getByLabel("About your shop").filter({ visible: true }).fill("Waiting");
  const locks: boolean[] = [];
  await page.route("**/vendor/onboarding", async route => {
    locks.push(await phone.isDisabled());
    await route.continue();
  });
  await page.getByRole("button", { name: "Save and continue" }).filter({ visible: true }).click();
  await expect(page.getByLabel("Full name on your ID").filter({ visible: true })).toBeVisible();
  expect(locks).toEqual([true, true]);
});

test("a stalled Save and continue unlocks the form within the limit, keeps the text and focuses the notice", async ({ page }) => {
  test.setTimeout(90_000);
  await sellerOnDocuments(page);
  await page.getByRole("button", { name: "Back" }).filter({ visible: true }).click();
  await page.getByRole("button", { name: "Change phone" }).filter({ visible: true }).click();
  const phone = page.getByLabel("Contact phone").filter({ visible: true });
  await phone.fill("0788 123 456");
  // Only the manual save is held: the autosave flush before it goes through.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/vendor/onboarding", async (route) => {
    if (route.request().method() === "PUT" && !String(route.request().postData()).includes('"autosave":true')) {
      await held;
      await route.abort().catch(() => {});
      return;
    }
    await route.continue();
  });
  try {
    await page.getByRole("button", { name: "Save and continue" }).filter({ visible: true }).click();
    await expect(phone).toBeDisabled();
    // The limit is 15 seconds; the form must be usable again soon after, not when the browser gives up.
    await expect(phone).toBeEnabled({ timeout: 20_000 });
    await expect(phone).toHaveValue("0788 123 456");
    const notice = page.locator("#sell-save-notice").filter({ visible: true });
    await expect(notice).toBeVisible();
    await expect(notice).toBeFocused();
    await expect(notice).toContainText("We couldn't reach BeautyBOX. Check your connection and try again.");
    await expect(page.getByRole("heading", { name: "Step 1 of 4: Your shop" }).filter({ visible: true })).toBeVisible();
  } finally {
    release();
  }
});

test("renaming a saved draft updates its read-only shop link through autosave and reload", async ({ page }) => {
  await sellerOnDocuments(page);
  await page.getByRole("button", { name: "Back" }).filter({ visible: true }).click();
  const suffix = randomUUID().slice(0, 8);
  const name = `Glow & Co ${suffix}`;
  const slug = `glow-co-${suffix}`;
  const preview = page.getByText(`beautyboxmarket.com/shops/${slug}`, { exact: true }).filter({ visible: true });
  const saved = page.waitForResponse(response => response.url().endsWith("/vendor/onboarding") &&
    response.request().method() === "PUT" && response.request().postDataJSON().shopName === name);
  await page.getByLabel("Shop name", { exact: true }).filter({ visible: true }).fill(name);
  await expect(preview).toBeVisible();
  const response = await saved;
  expect(response.request().postDataJSON()).not.toHaveProperty("slug");
  expect(await response.json()).toMatchObject({ slug });
  await page.reload();
  await expect(page.getByRole("heading", { name: "Step 2 of 4: Documents" }).filter({ visible: true })).toBeVisible();
  await page.getByRole("button", { name: "Back" }).filter({ visible: true }).click();
  await expect(preview).toBeVisible();
});

test("a rejected shop name leaves the cursor on that field once the form unlocks", async ({ page }) => {
  await sellerOnDocuments(page);
  await page.getByRole("button", { name: "Back" }).filter({ visible: true }).click();
  await page.getByRole("button", { name: "Change phone" }).filter({ visible: true }).click();
  await page.getByLabel("Contact phone").filter({ visible: true }).fill("0788 123 456");
  // A synthetic 422 for the manual save only: the autosave flush before it goes through.
  await page.route("**/vendor/onboarding", async (route) => {
    if (route.request().method() === "PUT" && !String(route.request().postData()).includes('"autosave":true')) {
      await route.fulfill({
        status: 422,
        contentType: "application/json",
        body: JSON.stringify({ code: "VALIDATION_ERROR", message: "Check the highlighted details.", fieldErrors: [{ field: "shopName", message: "Check your shop name." }] }),
      });
      return;
    }
    await route.continue();
  });
  await page.getByRole("button", { name: "Save and continue" }).filter({ visible: true }).click();
  const name = page.getByLabel("Shop name", { exact: true }).filter({ visible: true });
  await expect(name).toBeEnabled();
  await expect(name).toBeFocused();
  await expect(page.getByText("Check your shop name.").filter({ visible: true })).toBeVisible();
});

test("returning after a stalled final save reads the opened account before saving again", async ({ page }) => {
  const { row } = await sellerOnDocuments(page);
  const { id } = await row();
  const field = page.getByLabel("Full name on your ID").filter({ visible: true });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/vendor/onboarding", async route => {
    await held;
    await route.abort().catch(() => {});
  }, { times: 1 });
  const reads: string[] = [];
  page.on("request", req => {
    if (req.method() === "GET" && req.url().includes("/vendor/onboarding?")) reads.push(req.url());
  });
  try {
    await field.fill("Pending Save");
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow")));
    await field.fill("Latest Name");
    await expect.poll(() => reads.some(url => new URL(url).searchParams.get("expectedSellerId") === id), { timeout: 6500 }).toBe(true);
    await expect.poll(async () => (await row()).kyc_holder_name, { timeout: 6500 }).toBe("Latest Name");
  } finally {
    release();
  }
});

test("a second hide sends the undo of an unanswered final save", async ({ page }) => {
  const { row } = await sellerOnDocuments(page);
  const field = page.getByLabel("Full name on your ID").filter({ visible: true });
  await field.fill("Original Name");
  await expect.poll(async () => (await row()).kyc_holder_name).toBe("Original Name");
  await expect(page.getByText("Saved", { exact: true }).filter({ visible: true })).toBeVisible();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/vendor/onboarding", async route => {
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  }, { times: 1 });
  const hide = () => page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  try {
    await field.fill("Changed Name");
    await hide();
    await expect.poll(async () => (await row()).kyc_holder_name).toBe("Changed Name");
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow")));
    await field.fill("Original Name");
    await hide();
    await expect.poll(async () => (await row()).kyc_holder_name, { timeout: 3500 }).toBe("Original Name");
  } finally {
    release();
  }
});

for (const first of ["ordinary", "final"]) {
  test(`unchanged pagehide records one save when ${first} arrives first`, async ({ page }) => {
    const { row } = await sellerOnDocuments(page);
    const { id, version } = await row();
    const audits = async () => (await sql<{ n: number }>("SELECT count(*)::int AS n FROM commerce.audit_events WHERE entity_id = $1 AND action = 'VENDOR_ONBOARDING_DRAFT_SAVED'", [id]))[0]!.n;
    const before = await audits();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const keys: string[] = [];
    await page.route("**/vendor/onboarding", async route => {
      keys.push(route.request().headers()["idempotency-key"]!);
      if (keys.length === 1 && first === "final") await held;
      const response = await route.fetch();
      if (keys.length === 1) await held;
      await route.fulfill({ response });
    });
    try {
      await page.getByLabel("Full name on your ID").filter({ visible: true }).fill("Synthetic Seller");
      await expect.poll(() => keys.length).toBe(1);
      if (first === "ordinary") await expect.poll(async () => (await row()).version).toBe(version + 1);
      const response = page.waitForResponse("**/vendor/onboarding");
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
      expect((await response).status()).toBe(200);
    } finally {
      release();
    }
    await expect(page.getByText("Saved", { exact: true }).filter({ visible: true })).toBeVisible({ timeout: 5000 });
    expect(keys).toEqual([keys[0], keys[0]]);
    expect((await row()).version).toBe(version + 1);
    expect(await audits()).toBe(before + 1);
  });
}

test("a delayed recovery read cannot overwrite a competing bio", async ({ page }) => {
  const { row } = await sellerOnDocuments(page);
  const { id, version } = await row();
  await page.evaluate(marker => sessionStorage.setItem("beautybox:sell-final-save", JSON.stringify(marker)),
    { sellerId: id, baseVersion: version, generation: 0, key: randomUUID() });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/vendor/onboarding?*", async route => { await held; await route.continue(); });
  const reading = page.waitForRequest("**/vendor/onboarding?*");
  await page.reload();
  await reading;
  const bio = page.getByLabel("About your shop").filter({ visible: true });
  try {
    await page.getByRole("button", { name: "Back" }).filter({ visible: true }).click();
    await bio.fill("Local typing");
    const update = await page.request.put("/api/v1/vendor/onboarding", {
      headers: { origin: appOrigin(), "Idempotency-Key": randomUUID() },
      data: { expectedVersion: version, onboardingStep: 1, bio: "Other screen" },
    });
    expect(update.status()).toBe(200);
  } finally {
    release();
  }
  await expect(page.getByText(/About your shop changed on another screen/).filter({ visible: true })).toBeVisible({ timeout: 5000 });
  await expect(bio).toHaveValue("Local typing");
  await page.getByRole("button", { name: "Save and continue" }).filter({ visible: true }).click();
  expect((await row()).bio).toBe("Other screen");
  await page.getByRole("button", { name: "Keep my edit" }).filter({ visible: true }).click();
  await expect.poll(async () => (await row()).bio).toBe("Local typing");
});

test("pagehide saves the latest text even when the previous response is still in flight", async ({ page }) => {
  const { row } = await sellerOnDocuments(page);
  const field = page.getByLabel("Full name on your ID").filter({ visible: true });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/vendor/onboarding", async (route) => {
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await field.fill("Synthetic Earlier");
    await expect.poll(async () => (await row()).kyc_holder_name).toBe("Synthetic Earlier");
    await field.fill("Synthetic Latest");
    const response = page.waitForResponse((r) => r.request().method() === "PUT" && r.url().endsWith("/vendor/onboarding"));
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
    expect((await response).status()).toBe(200);
    expect((await row()).kyc_holder_name).toBe("Synthetic Latest");
  } finally {
    release();
  }
  await expect(page.getByText("Saved", { exact: true }).filter({ visible: true })).toBeVisible();
  expect((await row()).kyc_holder_name).toBe("Synthetic Latest");
});

test("a save during reload asks the seller to review and try again", async ({ page }) => {
  const { row } = await sellerOnDocuments(page);
  const { id, version } = await row();
  await page.evaluate((marker) => sessionStorage.setItem("beautybox:sell-final-save", JSON.stringify(marker)),
    { sellerId: id, baseVersion: version, generation: 0 });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/vendor/onboarding?*", async (route) => {
    await held;
    await route.continue();
  });
  const reading = page.waitForRequest("**/vendor/onboarding?*");
  await page.reload();
  await reading;
  try {
    await page.getByRole("button", { name: "Back" }).filter({ visible: true }).click();
    const update = await page.request.put("/api/v1/vendor/onboarding", {
      headers: { origin: appOrigin(), "Idempotency-Key": randomUUID() },
      data: { expectedVersion: version, onboardingStep: 1, bio: "Arrived during reload" },
    });
    expect(update.status()).toBe(200);
    await page.getByRole("button", { name: "Save and continue" }).filter({ visible: true }).click();
  } finally {
    release();
  }
  await expect(page.getByLabel("About your shop").filter({ visible: true })).toHaveValue("Arrived during reload");
  await expect(page.getByText(/check your details and choose Save and continue again/i).filter({ visible: true })).toBeVisible({ timeout: 4000 });
});

test("a manual conflict keeps the typed phone and moving focus preserves a disputed bio", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 780 });
  const { row } = await sellerOnDocuments(page);
  await page.getByRole("button", { name: "Back" }).filter({ visible: true }).click();
  const elsewhere = async (bio: string) => {
    const { version } = await row();
    const update = await page.request.put("/api/v1/vendor/onboarding", {
      headers: { origin: appOrigin(), "Idempotency-Key": randomUUID() },
      data: { expectedVersion: version, onboardingStep: 1, bio },
    });
    expect(update.status()).toBe(200);
  };
  await page.getByRole("button", { name: "Change phone" }).filter({ visible: true }).click();
  const phone = page.getByLabel("Contact phone").filter({ visible: true });
  const bio = page.getByLabel("About your shop").filter({ visible: true });
  await phone.fill("0788 123 456");
  await elsewhere("New bio");
  await page.getByRole("button", { name: "Save and continue" }).filter({ visible: true }).click();
  await expect(bio).toHaveValue("New bio");
  await expect(phone).toHaveValue("0788 123 456");
  await elsewhere("Other seller edit");
  await bio.fill("Local text");
  await phone.focus();
  await expect(page.getByText(/About your shop changed on another screen/).filter({ visible: true })).toBeVisible({ timeout: 6000 });
  await expect(bio).toHaveValue("Local text");
  await expect(page.getByRole("button", { name: "Keep my edit" }).filter({ visible: true })).toBeVisible();
  await page.getByRole("button", { name: "Save and continue" }).filter({ visible: true }).click();
  await expect(bio).toBeFocused();
  expect((await row()).bio).toBe("Other seller edit");
  const useSaved = page.getByRole("button", { name: "Use saved value" }).filter({ visible: true });
  for (const width of [320, 360, 1920]) {
    await page.setViewportSize({ width, height: 780 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    expect((await useSaved.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  await useSaved.click();
  await expect(bio).toHaveValue("Other seller edit");
  await expect(phone).toHaveValue("0788 123 456");
});

test("409 reloads and keeps the field being typed", async ({ browser }) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ baseURL: appOrigin(), viewport: { width: 360, height: 780 } });
  try {
    const here = await context.newPage();
    const { row } = await sellerOnDocuments(here);
    const other = await context.newPage();
    await other.goto("/sell");
    await expect(other.getByRole("heading", { name: "Step 2 of 4: Documents" }).filter({ visible: true })).toBeVisible();
    for (const page of [here, other]) {
      await page.getByRole("button", { name: "Back" }).filter({ visible: true }).click();
      await expect(page.getByRole("heading", { name: "Step 1 of 4: Your shop" }).filter({ visible: true })).toBeVisible();
    }
    // A previous final save must not silence a genuine conflict on this screen.
    await here.getByLabel("About your shop").filter({ visible: true }).fill("Before hiding");
    await here.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
    await expect.poll(async () => (await row()).bio).toBe("Before hiding");
    await other.reload();
    await other.getByRole("button", { name: "Back" }).filter({ visible: true }).click();
    // The other screen saves first.
    await other.getByLabel("About your shop").filter({ visible: true }).fill("Bio from the other screen");
    await expect.poll(async () => (await row()).bio, { timeout: 10_000 }).toBe("Bio from the other screen");
    await expect(other.getByText("Saved", { exact: true }).filter({ visible: true })).toBeVisible();

    // This screen, still on the older version, is typing the shop name.
    const name = here.getByLabel("Shop name", { exact: true }).filter({ visible: true });
    await name.fill("Name typed on this screen");
    await expect(here.getByText(/We loaded the latest version/i).filter({ visible: true })).toBeVisible({ timeout: 10_000 });
    await expect(name).toHaveValue("Name typed on this screen");
    await expect(here.getByLabel("About your shop").filter({ visible: true })).toHaveValue("Bio from the other screen");
    await expect.poll(async () => { const { name: saved, bio } = await row(); return { saved, bio }; }, { timeout: 10_000 }).toEqual({ saved: "Name typed on this screen", bio: "Bio from the other screen" });
    await expect(here.getByText("Saved", { exact: true }).filter({ visible: true })).toBeVisible();

    // The other screen has a change waiting to be saved when this one signs out. It stops at once:
    // the change is never sent, and no copy of the application comes back on this device.
    // Freeze this tab's debounce until sign-out has reached it. Navigation in
    // the other tab can take as long as it needs.
    await other.clock.install();
    await other.clock.pauseAt(new Date(Date.now() + 1000));
    await other.getByLabel("About your shop").filter({ visible: true }).fill("Typed just before signing out");
    await here.goto("/vendor");
    await here.getByRole("button", { name: "Sign out" }).filter({ visible: true }).click();
    // There is no browser auth provider in this fixture. Its cookie remains, so the workspace must offer retry.
    await expect(here.getByRole("button", { name: "Try signing out again" }).filter({ visible: true })).toBeVisible();
    await expect(here).toHaveURL(/\/vendor$/);
    await expect(other.getByText(/Sign-out failed on another screen/).filter({ visible: true })).toBeVisible();
    expect(await draftKeys(here)).toEqual([]);

    const reload = other.getByRole("button", { name: "Reload", exact: true }).filter({ visible: true });
    await expect(reload).toBeVisible({ timeout: 4000 });
    await other.clock.fastForward(5000);
    expect(await draftKeys(here)).toEqual([]);
    expect((await row()).bio).toBe("Bio from the other screen");
    await other.clock.resume();
    await reload.click();
    await expect(other.getByRole("heading", { name: "Step 2 of 4: Documents" }).filter({ visible: true })).toBeVisible();
  } finally {
    await context.close();
  }
});

test("an ADMIN closes seller applications again", async ({ page, browser }) => {
  const admin = await staffSession(browser, await adminHeader(), { width: 1280, height: 800 });
  await admin.page.goto("/staff/settings");
  await saveSellerSwitch(admin.page, false);
  await admin.context.close();
  await page.goto("/sell");
  await expect(page.getByText("Seller applications are closed for now").filter({ visible: true })).toBeVisible();
});
