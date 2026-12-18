import sharp from "sharp";
import { test, expect, type Page } from "./fixtures";
import { catalogueSql as sql, signInCatalogueSeller } from "./catalogue-helpers";
import { adminHeader, axeViolations, expectNoHorizontalScroll } from "./helpers";

// Phase 2 M2c: the seller's "60-second" product composer and product pages, on a phone.
// A synthetic approved seller on the local TEST database only, signed in through the TEST-only
// vendor cookie; photos are generated here with sharp. Seller journeys run at 360 and 320 px wide.

test.beforeEach(async ({ context }) => { await signInCatalogueSeller(context); });

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).filter({ visible: true });
const field = (page: Page, name: string) => page.getByLabel(name, { exact: true }).filter({ visible: true });
const text = (page: Page, value: string) => page.getByText(value, { exact: true }).filter({ visible: true });
const photos = (page: Page) => page.getByRole("img", { name: /^Photo \d/ }).filter({ visible: true });
const uploaded = (page: Page) => page.getByRole("status").filter({ visible: true, hasText: /^Uploaded$/ });
const photoGroup = (page: Page, name: string) => page.getByRole("group", { name, exact: true }).filter({ visible: true });
/** The photo list's one announcement: what the last reorder or removal did. */
const announcement = (page: Page) => page.locator("#photo-announcement").filter({ visible: true });
/** Where focus is: the photo group it is in (or the button's name), never the page body. */
const focused = (page: Page) => page.evaluate(() => {
  const active = document.activeElement;
  return {
    body: !active || active === document.body,
    group: active?.closest("[role=group]")?.getAttribute("aria-label") ?? null,
    name: active?.textContent?.trim() ?? "",
  };
});

async function choose(page: Page, count: number) {
  const files = await Promise.all(Array.from({length: count}, async (_,i) => ({
    name: `synthetic-${i}.png`, mimeType: "image/png",
    buffer: await sharp({create:{width:1800,height:900,channels:3,background:{r:255,g:100+i*20,b:160}}}).png().toBuffer(),
  })));
  const chooser = page.waitForEvent("filechooser");
  await button(page, "Choose from phone").click();
  const input = await chooser;
  // Never a forced camera: the gallery and WhatsApp downloads stay reachable (spec 3.2).
  expect(await input.element().getAttribute("capture")).toBeNull();
  expect(await input.element().getAttribute("accept")).toBe("image/*");
  await input.setFiles(files);
}

async function submit(page: Page, title = "Synthetic balm") {
  await field(page, "Product name").fill(title);
  await field(page, "Category").selectOption({index:1});
  await field(page, "Brand").fill("Synthetic");
  await field(page, "Description").fill("Test balm");
  await field(page, "Price (RWF)").fill("15000");
  await field(page, "Quantity in stock").fill("3");
  await button(page, "Submit").click();
  await expect(page).toHaveURL("/vendor/products");
  await expect(text(page, "Waiting for review")).toBeVisible();
}

async function audit(page: Page) {
  await expectNoHorizontalScroll(page);
  await expect(page.locator("body").filter({visible:true})).not.toContainText(/\b(?:slug|SKU|bps|VendorOrder)\b|→/i);
  const issues = (await axeViolations(page)).filter(v => v.impact === "serious" || v.impact === "critical");
  expect(issues.map(v => [v.id, v.nodes.map(n => n.target)])).toEqual([]);
}

/** Staff screens: no overflow and no serious accessibility issue (the seller word rules do not apply). */
async function staffAudit(page: Page) {
  await expectNoHorizontalScroll(page);
  const issues = (await axeViolations(page)).filter(v => v.impact === "serious" || v.impact === "critical");
  expect(issues.map(v => [v.id, v.nodes.map(n => n.target)])).toEqual([]);
}

async function editApproved(page: Page, count = 1, title = "Synthetic balm") {
  await page.goto("/vendor/products/new");
  await choose(page, count);
  await expect(photos(page)).toHaveCount(count);
  await submit(page, title);
  await text(page,title).click();
  await expect(page).toHaveURL(/\/vendor\/products\/[a-f0-9-]{36}$/);
  const productId = page.url().split("/").pop()!;
  await sql("UPDATE commerce.product_media SET review_state='APPROVED' WHERE product_id=$1", [productId]);
  await sql("UPDATE commerce.products SET moderation_state='APPROVED',publish_state='PUBLISHED',published_at=now() WHERE id=$1", [productId]);
  await page.reload();
  await expect(text(page,"Approved")).toBeVisible();
}

test("the moderation queue shows the submitted product as a card at 360px and a table row at 1280px", async ({ page, context }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const title = "Synthetic review balm";
  await page.goto("/vendor/products/new");
  await choose(page, 1);
  await expect(uploaded(page)).toHaveCount(1);
  await submit(page, title);
  await context.clearCookies({ name: "bb_test_vendor" });
  await context.setExtraHTTPHeaders({ "x-test-staff": await adminHeader() });
  await page.goto("/staff/moderation");
  const cards = page.getByRole("list", { name: "Products to review" }).filter({ visible: true });
  const table = page.getByRole("table").filter({ visible: true });
  const card = cards.getByRole("listitem").filter({ visible: true, hasText: title });
  await expect(card).toContainText("Waiting for review");
  const link = card.getByRole("link", { name: title, exact: true }).filter({ visible: true });
  await expect(link).toHaveAttribute("href", /^\/staff\/moderation\/[a-f0-9-]{36}$/);
  const href = await link.getAttribute("href");
  await expect(table).toHaveCount(0);
  await staffAudit(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(cards).toHaveCount(0);
  const row = table.getByRole("row").filter({ visible: true, hasText: title });
  await expect(row).toContainText("Waiting for review");
  await expect(row.getByRole("link", { name: title, exact: true }).filter({ visible: true })).toHaveAttribute("href", href!);
  await staffAudit(page);
});

test("staff see an approved seller product in Moderation, reach it from Catalog, and see the seller's offer as a shop offer", async ({ page, context }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const title = "Synthetic approved balm";
  await editApproved(page, 1, title);
  await page.goto("/vendor/promotions");
  await field(page, title).check();
  await field(page, "Discount (%)").fill("10");
  await field(page, "Ends (Kigali time)").fill(new Date(Date.now() + 86400000).toISOString().slice(0, 16));
  await button(page, "Create offer").click();
  await expect(text(page, "Offer created.")).toBeFocused();
  await context.clearCookies({ name: "bb_test_vendor" });
  await context.setExtraHTTPHeaders({ "x-test-staff": await adminHeader() });

  // R17: the Approved tab, as cards at 360px and a table at 1280px.
  await page.goto("/staff/moderation?state=APPROVED");
  const cards = page.getByRole("list", { name: "Approved seller products" }).filter({ visible: true });
  const card = cards.getByRole("listitem").filter({ visible: true, hasText: title });
  await expect(card).toContainText("In the shop");
  const pause = card.getByRole("link", { name: `Pause or send back ${title}`, exact: true }).filter({ visible: true });
  await expect(pause).toHaveAttribute("href", /^\/staff\/moderation\/[a-f0-9-]{36}#moderation-decision$/);
  await expect(page.getByRole("table").filter({ visible: true })).toHaveCount(0);
  await staffAudit(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(cards).toHaveCount(0);
  const row = page.getByRole("table").filter({ visible: true }).getByRole("row").filter({ visible: true, hasText: title });
  await expect(row).toContainText("In the shop");
  await expect(row.getByRole("link", { name: `Pause or send back ${title}`, exact: true }).filter({ visible: true })).toBeVisible();
  await staffAudit(page);

  // R17: Staff → Catalog links a seller's product to Moderation.
  await page.goto("/staff/catalog?q=" + encodeURIComponent(title));
  const review = page.getByRole("link", { name: `Review ${title} in Moderation`, exact: true }).filter({ visible: true });
  await expect(review).toHaveAttribute("href", /^\/staff\/moderation\/[a-f0-9-]{36}$/);

  // Founder, Task 6: the seller's offer reads "Shop offer · <shop name>"; staff can end it, not edit it.
  await page.goto("/staff/offers");
  const offer = page.getByRole("table").filter({ visible: true }).getByRole("row").filter({ visible: true, hasText: title });
  await expect(offer).toContainText("Shop offer · Synthetic catalogue");
  await expect(offer.getByRole("button", { name: `End now: ${title}`, exact: true }).filter({ visible: true })).toBeVisible();
  await expect(offer.getByRole("button", { name: `Edit offer: ${title}`, exact: true })).toHaveCount(0);
  await expect(offer.getByRole("button", { name: /^Reuse/ })).toHaveCount(0);
  await staffAudit(page);
});

for (const viewport of [{width:360,height:780},{width:320,height:568}]) {
  test.describe(`${viewport.width}px`, () => {
    test.use({viewport});

    test("offers and bundles with a price check and a step-up dialog that returns focus to its opener", async ({page}) => {
      await editApproved(page);
      await editApproved(page, 1, "Synthetic cream");
      await page.goto("/vendor/products");
      await page.getByRole("link", { name: "Offers and bundles" }).filter({ visible: true }).click();
      await expect(page).toHaveURL("/vendor/promotions");
      await expect(page.getByRole("group", { name: "Type of promotion", exact: true }).filter({ visible: true })).toBeVisible();
      await field(page, "Synthetic balm").check();
      // Founder, Task 6, and D3: each thing left wrong has its own message.
      await button(page, "Create offer").click();
      await expect(text(page, "Enter a discount from 1% to 90%.")).toBeFocused();
      await field(page, "Discount (%)").fill("10");
      await button(page, "Create offer").click();
      await expect(text(page, "Choose when the offer ends.")).toBeFocused();
      await field(page, "Discount (%)").fill("25");
      const end = new Date(Date.now() + 86400000).toISOString().slice(0, 16);
      await field(page, "Ends (Kigali time)").fill(end);
      const warning = page.getByRole("group", { name: "This discount is above 20%." }).filter({ visible: true });
      await expect(warning).toContainText("RWF 15,000");
      await expect(warning).toContainText("RWF 11,300");
      await audit(page);
      await field(page, "I confirm this price").check();
      await button(page, "Create offer").click();
      await expect(text(page, "Offer created.")).toBeFocused();
      await button(page, "End offer").click();
      await expect(text(page, "Offer ended.")).toBeFocused();
      await expect(button(page, "End offer")).toHaveCount(0);
      await field(page, "Synthetic cream").check();
      await field(page, "Discount (%)").fill("50");
      await field(page, "Ends (Kigali time)").fill(end);
      await field(page, "I confirm this price").check();
      const opener = button(page, "Create offer");
      await opener.click();
      const dialog = page.getByRole("dialog").filter({ visible: true });
      await expect(dialog).toContainText("RWF 15,000");
      await expect(dialog).toContainText("RWF 7,500");
      await expect(field(page, "6-digit code")).toBeEnabled();
      await audit(page);
      await button(page, "Cancel").click();
      await expect(dialog).toHaveCount(0);
      await expect(opener).toBeFocused();
      await field(page, "Bundle").check();
      await field(page, "Bundle name").fill("Synthetic set");
      await field(page, "Synthetic balm").check();
      await field(page, "Synthetic cream").check();
      await field(page, "Discount (%)").fill("20");
      await button(page, "Create bundle").click();
      await expect(text(page, "Bundle created.")).toBeFocused();
      await expect(button(page, "End bundle")).toBeVisible();
      await expect(text(page, "Products: Synthetic balm, Synthetic cream")).toBeVisible();
      await audit(page);
      await button(page, "End bundle").click();
      await expect(text(page, "Bundle ended.")).toBeFocused();
    });

    test("lists a product with five photos in one pass", async ({page}) => {
      await page.goto("/vendor/products");
      await page.getByRole("link",{name:"Add a product"}).filter({visible:true}).click();
      await expect(page).toHaveURL("/vendor/products/new");
      // Each photo goes through its three upload steps before the next one starts.
      const steps: string[] = [];
      page.on("request", request => {
        const step = new URL(request.url()).pathname.match(/\/vendor\/media\/(?:[^/]+\/)?(upload-intents|content|finalize)$/);
        if (step) steps.push(step[1]!);
      });
      await choose(page, 5);
      await expect(uploaded(page)).toHaveCount(5);
      expect(steps).toEqual(Array(5).fill(["upload-intents","content","finalize"]).flat());
      await expect(photos(page)).toHaveCount(5);
      const cover = await photos(page).last().getAttribute("src");
      await button(page,"Set as cover").last().click();
      await expect(photos(page).first()).toHaveAttribute("src",cover!);
      await audit(page);
      await submit(page);
      await text(page,"Synthetic balm").click();
      await expect(page).toHaveURL(/\/vendor\/products\/[a-f0-9-]{36}$/);
      await expect(photos(page).first()).toHaveAttribute("src",new RegExp(cover!.split("/").pop()!.replaceAll(".", "\\.")));
      await expect(photos(page)).toHaveCount(5);
      await expect(text(page,"Product code (automatic)")).toBeVisible();
    });

    test("keeps focus with the photo and announces once after reordering or removing", async ({page}) => {
      await page.goto("/vendor/products/new");
      await choose(page, 3);
      await expect(uploaded(page)).toHaveCount(3);
      const third = await photos(page).nth(2).getAttribute("src");

      // Set as cover: the photo's own Set as cover and Move left buttons are gone, so its group has focus.
      await photoGroup(page, "Photo 3").getByRole("button", { name: "Set as cover", exact: true }).click();
      await expect(photos(page).first()).toHaveAttribute("src", third!);
      await expect.poll(() => focused(page)).toMatchObject({ body: false, group: "Photo 1" });
      await expect(announcement(page)).toHaveText("This photo is now the cover, photo 1 of 3.");
      // Only the one announcement speaks: no photo's own status changed because it moved.
      await expect(uploaded(page)).toHaveCount(3);
      await expect(page.getByRole("status").filter({ visible: true, hasText: /cover|position/ })).toHaveCount(1);

      // Move right into the last slot: its Move right button is gone, so focus stays on the photo's group.
      const second = await photos(page).nth(1).getAttribute("src");
      await photoGroup(page, "Photo 2").getByRole("button", { name: "Move right", exact: true }).click();
      await expect(photos(page).last()).toHaveAttribute("src", second!);
      await expect.poll(() => focused(page)).toMatchObject({ body: false, group: "Photo 3" });
      await expect(announcement(page)).toHaveText("Photo moved to position 3 of 3.");
      await expect(page.getByRole("status").filter({ visible: true, hasText: /cover|position/ })).toHaveCount(1);

      // Move left keeps focus on the same button while the photo has one.
      await photoGroup(page, "Photo 3").getByRole("button", { name: "Move left", exact: true }).click();
      await expect.poll(() => focused(page)).toMatchObject({ body: false, group: "Photo 2", name: "Move left" });
      await expect(announcement(page)).toHaveText("Photo moved to position 2 of 3.");

      // Remove: focus moves to the photo now in its place, and to "Choose from phone" when none is left.
      await photoGroup(page, "Photo 1").getByRole("button", { name: "Remove", exact: true }).click();
      await expect(photos(page)).toHaveCount(2);
      await expect.poll(() => focused(page)).toMatchObject({ body: false, group: "Photo 1" });
      await expect(announcement(page)).toHaveText("Photo removed. 2 of 5 photos.");
      await photoGroup(page, "Photo 2").getByRole("button", { name: "Remove", exact: true }).click();
      await expect.poll(() => focused(page)).toMatchObject({ body: false, group: "Photo 1" });
      await photoGroup(page, "Photo 1").getByRole("button", { name: "Remove", exact: true }).click();
      await expect(photos(page)).toHaveCount(0);
      await expect.poll(() => focused(page)).toMatchObject({ body: false, name: "Choose from phone" });
      await expect(announcement(page)).toHaveText("Photo removed. 0 of 5 photos.");
    });

    test("restores the composer after a reload", async ({page}) => {
      await page.goto("/vendor/products/new");
      await field(page,"Product name").fill("Synthetic colour");
      await choose(page,1);
      await expect(photos(page)).toHaveCount(1);
      await button(page,"Add shades or sizes").click();
      const saved = page.waitForResponse(r => r.url().includes("/api/v1/vendor/products/drafts") && r.request().method() === "PUT"
        && (r.request().postData() ?? "").includes("Pearl") && r.ok());
      await field(page,"Shade 1").fill("Pearl");
      await saved;
      await expect(text(page,"Saved")).toBeVisible();
      // From the server draft alone.
      await page.evaluate(() => localStorage.clear());
      await page.reload();
      await expect(field(page,"Shade 1")).toHaveValue("Pearl");
      await expect(photos(page)).toHaveCount(1);
      // Typed a moment before the reload: the copy on this phone, or the save sent as the page closed.
      await field(page,"Brand").fill("Quick edit");
      await page.reload();
      await expect(field(page,"Brand")).toHaveValue("Quick edit");
      await expect(field(page,"Product name")).toHaveValue("Synthetic colour");
      await expect(field(page,"Shade 1")).toHaveValue("Pearl");
    });

    test("shows the net earnings line in RWF", async ({page}) => {
      await page.goto("/vendor/products/new");
      await field(page,"Price (RWF)").fill("15000");
      await expect(text(page,"You keep RWF 13,500 after 10% BeautyBOX fee")).toBeVisible();
    });

    test("warns before a text edit on an approved product", async ({page}) => {
      await editApproved(page);
      // Shown before anything is typed (the founder's review wait, MODERATION_TYPICAL_WAIT).
      await expect(text(page,"Changing the name, description, brand or category sends this product back for review. Review usually takes place within 1 working day.")).toBeVisible();
      await audit(page);
      await field(page,"Product name").fill("Updated balm");
      await button(page,"Save changes").click();
      await expect(text(page,"Waiting for review")).toBeVisible();
      await expect(text(page,"Updated balm")).toBeVisible();
    });

    test("the seller adds and removes a photo on an approved product and sees the review notice", async ({page}) => {
      await editApproved(page);
      await expect(text(page, "Adding or removing a photo sends this product back for review. Review usually takes place within 1 working day.")).toBeVisible();
      await expect(button(page, "Remove")).toBeDisabled();
      const save = button(page, "Save changes");
      let resume!: () => void;
      const upload = new Promise<void>(resolve => { resume = resolve; });
      await page.route("**/vendor/media/upload-intents", async route => {
        await upload;
        await route.continue();
      }, { times: 1 });
      try {
        await choose(page, 2);
        await expect(text(page, "Uploading")).toBeVisible();
        await expect(save).toBeDisabled();
        await expect(save).toHaveAccessibleDescription("Saving is available when your photos finish uploading.");
        await expect(page.locator(".u-danger, #product-photos-error").filter({ visible: true })).toHaveCount(0);
      } finally {
        resume();
      }
      await expect(uploaded(page)).toHaveCount(3);
      await expect(save).toBeEnabled();
      await expect(save).toHaveAccessibleDescription("");
      const cover = await photos(page).last().getAttribute("src");
      await button(page, "Set as cover").last().click();
      await expect(announcement(page)).toHaveText("This photo is now the cover, photo 1 of 3.");
      await button(page, "Remove").nth(1).click();
      await audit(page);
      await button(page, "Save changes").click();
      await expect(text(page, "Changes saved and sent for review")).toBeVisible();
      await expect(text(page, "Waiting for review")).toBeVisible();
      await page.reload();
      await expect(photos(page)).toHaveCount(2);
      await expect(photos(page).first()).toHaveAttribute("src", cover!);
      await audit(page);
    });

    test("a failed photo explains how to enable saving, and retry clears the error", async ({page}) => {
      await editApproved(page);
      await page.route("**/vendor/media/upload-intents", route => route.abort(), { times: 1 });
      await choose(page, 1);
      const failure = "Retry or remove the photos that failed, then save.";
      const save = button(page, "Save changes");
      await expect(page.locator("#product-photos-error.u-danger").filter({ visible: true })).toHaveText(failure);
      // Founder, Task 4b: the message is shown once, at the photos.
      await expect(text(page, failure)).toHaveCount(1);
      await expect(save).toBeDisabled();
      await expect(save).toHaveAccessibleDescription(failure);
      await button(page, "Retry").click();
      await expect(uploaded(page)).toHaveCount(2);
      await expect(save).toBeEnabled();
      await expect(text(page, failure)).toHaveCount(0);
    });

    test("the seller raises and lowers stock down to the reservation floor", async ({page}) => {
      await editApproved(page);
      const productId = page.url().split("/").pop()!;
      await sql(`UPDATE commerce.inventory_lots l SET reserved_qty=1, committed_qty=1, version=l.version+1
        FROM commerce.variants v WHERE l.variant_id=v.id AND v.product_id=$1`, [productId]);
      await page.reload();
      const deltas: number[] = [];
      page.on("request", request => {
        if (request.url().endsWith(`/vendor/products/${productId}/stock`)) deltas.push(request.postDataJSON().delta);
      });
      const more = button(page, "Increase stock");
      const less = button(page, "Decrease stock");
      const status = page.locator("#stock-announcement").filter({ visible: true });
      await expect(text(page, "2 reserved for active orders")).toBeVisible();
      await more.dblclick();
      await expect(status).toHaveText("Stock saved. 5 in stock.");
      await expect(more).toBeFocused();
      expect(deltas).toEqual([2]);
      await less.click({ clickCount: 3 });
      await expect(status).toHaveText("Stock saved. 2 in stock.");
      await expect(less).toBeFocused();
      await expect(less).toBeDisabled();
      await expect(page.getByRole("status").filter({ visible: true, hasText: "Stock saved" })).toHaveCount(1);
      await audit(page);
      const add = field(page, "Quantity to add");
      await expect(add).toHaveAttribute("inputmode", "numeric");
      await add.fill("0");
      await button(page, "Add stock").click();
      await expect(status).toHaveText("Enter a valid stock change.");
      await add.fill("10");
      await add.press("Enter");
      await expect(status).toHaveText("Stock saved. 12 in stock.");
      await expect(add).toBeFocused();
      await expect(add).toHaveValue("");
      expect(deltas).toEqual([2, -3, 10]);
      await page.reload();
      await expect(text(page, "12 in stock")).toBeVisible();
      await expect(text(page, "Approved")).toBeVisible();
      await audit(page);

      // A new reservation in another session invalidates the seller's view.
      await sql(`UPDATE commerce.inventory_lots l SET reserved_qty=2, version=l.version+1
        FROM commerce.variants v WHERE l.variant_id=v.id AND v.product_id=$1`, [productId]);
      await less.click();
      await expect(status).toHaveText("Stock levels changed. Reload and try again.");
      await expect(less).toBeFocused();
      await expect(less).toBeDisabled();
      await page.reload();
      await expect(text(page, "12 in stock")).toBeVisible();
      await expect(text(page, "3 reserved for active orders")).toBeVisible();
    });

    test("says Saving stock only while the change is being sent", async ({page}) => {
      await editApproved(page);
      const productId = page.url().split("/").pop()!;
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      await page.route(`**/api/v1/vendor/products/${productId}/stock`, async route => { await held; await route.continue(); }, { times: 1 });
      await button(page, "Increase stock").click();
      // Founder, Task 5: not while taps are still being gathered (600 ms) ...
      await expect(text(page, "Saving stock…")).toHaveCount(0, { timeout: 300 });
      // ... only while the request is in flight.
      await expect(text(page, "Saving stock…")).toBeVisible();
      release();
      await expect(page.locator("#stock-announcement").filter({ visible: true })).toHaveText("Stock saved. 4 in stock.");
      await expect(text(page, "Saving stock…")).toHaveCount(0);
    });

    test("an approved product without stock says so and goes in the shop once stock is added", async ({page}) => {
      await editApproved(page);
      const productId = page.url().split("/").pop()!;
      // What a staff approval leaves behind for a product that never reached the shop (editApproved only sets the
      // states): a draft with no publishedAt and the content and image-rights confirmations the approval records.
      await sql(`UPDATE commerce.products SET publish_state='DRAFT', published_at=NULL,
        content_reviewed_at=now(), image_rights_confirmed_at=now() WHERE id=$1`, [productId]);
      await sql(`UPDATE commerce.inventory_lots l SET quantity_on_hand=0, version=l.version+1
        FROM commerce.variants v WHERE l.variant_id=v.id AND v.product_id=$1`, [productId]);
      await page.reload();
      // R16: the pill and the reason, on the product page and the product list.
      await expect(text(page, "Approved · not in the shop yet")).toHaveCount(2);
      await expect(text(page, "Add stock to put it in the shop.")).toBeVisible();
      await audit(page);
      await page.goto("/vendor/products");
      await expect(text(page, "Approved · not in the shop yet")).toBeVisible();
      await expect(text(page, "Add stock to put it in the shop.")).toBeVisible();
      await audit(page);
      await page.goBack();
      await button(page, "Increase stock").click();
      await expect(page.locator("#stock-announcement").filter({ visible: true })).toHaveText("Stock saved. 1 in stock.");
      // The page reloads its shop status: the product is in the shop now.
      await expect(text(page, "Add stock to put it in the shop.")).toHaveCount(0);
      await expect(text(page, "Approved")).toBeVisible();
    });

    test("focus stays in the photo section after removing a photo on the edit page", async ({page}) => {
      await editApproved(page, 2);
      await button(page, "Set as cover").click();
      await button(page, "Save changes").click();
      await expect(text(page, "Changes saved")).toBeVisible();
      await expect(text(page, "Approved")).toBeVisible();
      await button(page, "Remove").first().click();
      await expect.poll(() => focused(page)).toMatchObject({ body: false, group: "Photo 1" });
      await expect(announcement(page)).toHaveText("Photo removed. 1 of 5 photos.");
      await expect(page.getByRole("status").filter({ visible: true, hasText: /Photo removed/ })).toHaveCount(1);
      await expect(button(page, "Remove")).toBeDisabled();
      await audit(page);
      await button(page, "Save changes").click();
      await expect(text(page, "Waiting for review")).toBeVisible();
      await page.reload();
      await expect(photos(page)).toHaveCount(1);
    });

    test("no horizontal overflow and no banned words", async ({page}) => {
      await page.goto("/vendor/products");
      await audit(page);
      await page.goto("/vendor/products/new");
      await expect(button(page,"Take photo")).toBeVisible();
      await button(page,"Add shades or sizes").click();
      await expect(field(page,"Shade 1")).toBeVisible();
      await audit(page);
    });
  });
}
