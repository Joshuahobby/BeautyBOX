# Homepage launch polish

Prepared 16 November 2026 from the current GitHub main commit `f74ff554462a49836be88bbd4ec65d199e0596f1`. The upstream ref was fetched and unchanged before release preparation. The earlier audit of `197e926` is superseded.

## Changes

- Preserve the deployed editorial design and three manual hero slides. Keep the hero copy, primary action and campaign artwork clear at phone, tablet and desktop widths; make the Kigali shop introduction explicit.
- Improve section headings, category labels, small-screen actions, ritual spacing and tablet header search. The mobile category menu uses the existing header search rather than presenting a second search form.
- Add the BeautyBOX introduction, shopping guide and five-question FAQ, with working About and Help destinations.
- Complete About, Help and readable policy drafts using the supplied Phase 1 documents and current implementation. Source decisions and genuine business inputs still needed are recorded in [CONTENT-REVIEW.md](CONTENT-REVIEW.md).
- Exclude products with unsupported active parcel options from homepage recommendations before pagination. Explain special-delivery cart blocks and keep removal controls accessible so the customer can recover.
- Add a non-secret deployment revision response header when Vercel provides its Git SHA, so reviews can confirm the deployed version.

## Verification

- `npm run verify`: token and API-contract checks, TypeScript, ESLint and 132 unit tests passed.
- `npm run test:integration`: 187 passed, six skipped. Skips are the explicitly enabled external pawaPay sandbox and Supabase Storage suites; they are not claims of live-provider verification.
- Focused production-build Chromium suite: 14 passed across storefront, content and purchase-option scenarios. Covers all three slides, hero geometry at seven tablet/desktop breakpoints, keyboard menus, mobile search/category navigation, price and brand discovery, product images, special-parcel recovery, option changes and cart merging.
- Content checks at 360, 768 and 1440 pixels: About, Help and all three policies have no horizontal overflow, no bracket placeholders and no automated WCAG A/AA violations. Draft notices remain visible.
- Visual inspection of the full homepage at 390 and 1440 pixels, phone About/returns and desktop Help. Captures are kept in the private, ignored local review directory.
- Browser execution uses system Chromium 155 because the pinned browser download is unavailable in this environment. Local tests use the isolated test database and simulated providers.

## Staging scope

No database schema, migrations, inventory reseed, dependencies or hosted settings change. Keep the existing access wall, public holding page, staging/demo environment, payment sandbox, fake routing and disabled SMS. Policies remain unapproved drafts. This release does not open public ordering.

After merging through the authenticated repository owner, confirm the merge SHA's Vercel status and the protected storefront's revision header. Verify the new content, three slides, navigation and cart against the hosted catalogue. Hosted products and photographs can differ from local reference data; do not reset staging to reproduce screenshots.

## Readiness follow-up

The readiness PR preserves this homepage update and the approved carousel, menus, product/cart journey and business decisions. It adds responsive copies of the existing artwork without replacing originals or real SKU photographs, plus loading/read recovery. Current measurements, verification and direct PNG previews are in [READINESS-IMPROVEMENTS.md](READINESS-IMPROVEMENTS.md). Existing Vercel PR preview automation is observed; no hosted configuration/data change or public launch is authorized.

## Marketplace homepage, made identical to the design — 29 November 2026

Built on branch `design/marketplace-homepage-v2` from `main` at `fd66fd5` (DR-070 to DR-072), after the founder found Part A "totally different" from the design. Source: the founder's design file `Marketplace.dc.html` (the same file as [design-explorations/marketplace-homepage/reference](design-explorations/marketplace-homepage/reference/Marketplace.dc.html)) and its photographs.

- **Whole site:** the design's colours (tokens v1.2), DM Sans text, Bodoni Moda display, Inter 700 wordmark, 1,320 px content width (1,520 px from 1,680 px), coral focus ring and "normal" line height in the shop chrome. Other pages keep their layouts with the new type and colours.
- **Header and footer** as designed: campaign top bar with Track order, Help and EN | FR; logo, pill search, "Deliver to · Drop your pin", cart with count and total; the category row Offers · Gifts · Shop all · eight departments · Made in Rwanda, each with the design's mega menu; the phone "Deliver to" row and Categories drawer; the burgundy footer with "Visit or call us" (founder contact details), Shop, Help and BeautyBOX links.
- **Homepage sections**, in the design's order: campaign hero slider with product of the week and a gift-box or bundle tile; Shop by category; the campaign offers band (countdown, terms, 12 Days calendar); On the shelf now (tabs, filters, sort, 12 or 8 cards with tints, badges, offer prices, inline shade picker and in-cart stepper); The Season to Glow with gift boxes, Build your own BeautyBOX and gift guides; Bundle & save; Collections; the delivery-fee band; Under RWF 10,000; Braiding hair, in your colour; Made in Rwanda; Top brands; How ordering works with "Where's my order?"; Good to know.
- **Campaign calendar (Kigali time):** Black Friday Weekend 27–30 Nov, 12 Days of Beauty 1–12 Dec, Christmas Beauty Gifts 13–24 Dec, New Year Glow 25–31 Dec, New Year, New Routine 1–10 Jan, Weekend Beauty Deals on other Fridays to Sundays. Since DR-073 the offers are real database offers that the checkout charges; the design's SAMPLE percentages in `src/content/marketplace.ts` are only the source the seeds use to add the calendar as demo offers on the demo products. Staff add and end offers in Staff → Offers, and the offers band shows only while at least one offer is live.
- **Demo fallbacks (DR-071), to make real in later pull requests:** offer prices became real with DR-073 and bundle prices with DR-075 (gift boxes are a plain set at current prices); bundles, gift boxes, the builder and "full look" add each product separately; the fee check and "Where's my order?" explain the checkout fee and the private order link; promo codes and French are "not available yet". The design's social links are left out until real addresses exist.
- **Small, deliberate differences from the design:**
  - Between 641 and 767 px the header's "Search" text button is hidden so the field stays usable. Enter still searches.
  - The braiding-hair card says "Choose colour", because it needs a colour and length.
  - Button names spoken by screen readers start with their visible text, for example "Add to cart: Makeup Bag".
  - The cart lists a bundle's or box's products separately.
  - Department links go to the shop's category pages. The design filtered the homepage shelf instead.
- **Products (DR-072):** the design's 27 products as synthetic `demo-` products with the design's photographs, added by `scripts/seed-demo.ts` (also to an existing local database) and `scripts/seed-staging.ts`.
- **Before merging, staging needs the new products.** From a checkout of this branch, with the founder's staging settings file: `npx tsx --conditions=react-server --env-file=.env.staging.local scripts/seed-staging.ts`. It only adds missing categories and `demo-` products and changes nothing else. Without it, staging shows the new look with whichever design products exist, and leaves out sections whose products are missing.

## Marketplace homepage, Part A — 29 November 2026

Built on branch `design/marketplace-homepage` from `main` at `56c00a3`, from the reviewed design in [design-explorations/marketplace-homepage](design-explorations/marketplace-homepage/HANDOFF.md) (DR-065 to DR-069).

- **Header.** A dark top bar (shop line, Help, Delivery & returns). A sticky row with the "BeautyBOX" wordmark, search with a Search button, a "Delivery in Kigali · Fee shown before you pay" link and a Cart button that shows the item count and subtotal. At 1024 px and wider, a department row (Shop all, stocked departments, Under RWF 10,000) with mega menus: Shop by type, Brands, Quick picks and a featured product, all from the stocked shelf, with no counts. 1024–1299 px use short labels and drop Shop all so the row fits. Below 1024 px a Categories button opens a side panel; phones get a delivery line under the header.
- **Cart panel.** The header cart opens a side panel with steppers and totals, "Go to checkout" and "View full cart". Anything that needs attention sends the shopper to `/cart`.
- **Hero.** The three existing features on coloured panels with a photograph, playing every 8 seconds with the pause rules in DR-066. Beside it: a Featured product (the existing editorial order) with Add to cart, and an Under RWF 10,000 tile (hidden at 900 px and below).
- **Sections.** Shop by category (round tiles). On the shelf now. A delivery fee band linking to Delivery & returns, showing the configured delivery promise when Settings has one. Under RWF 10,000 (6, 4 or 2×2, with See all N). Top brands. How ordering works (4 steps). Good to know (the existing five questions). A new burgundy footer.
- **Removed from the homepage:** the "everyday edit", "Find your own rhythm" and "About" sections and the old assurance row. The About page, help centre and FAQ copy are unchanged.
- No sideways scrolling at any width from 320 to 1920 px.
