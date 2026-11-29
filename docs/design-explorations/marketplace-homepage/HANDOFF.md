# Marketplace homepage: design handoff

> **Status, 29 November 2026:** Part A is implemented on branch `design/marketplace-homepage` (DR-065 to DR-069). The founder chose: Part A now and Part B later, the automatic slideshow, the side cart panel plus `/cart`, and the "BeautyBOX" spelling. Part B and the founder questions it needs are still open. The design's images (AI-generated placeholders) are not copied into the repository; they live on the design board.

Prepared 28 November 2026 for the coding agent working in this repository. The design was made and reviewed on the Claude design canvas between 26 and 28 November 2026, at phone (320–390 px), tablet (700–1180 px) and desktop (1024–2560 px) widths.

It is a **design reference, not approved scope**. Parts of it need founder decisions and new data before they can be built (see "Part B" and "Decisions the founder needs to make"). Follow `AGENTS.md` for everything else: documentation, decision numbers, safety rules and pull requests.

## What is in this folder

| Path | What it is |
| --- | --- |
| `HANDOFF.md` | This guide: what to build, in what order, and how to check it. |
| `PROMPT.md` | A message the founder can paste into the coding agent to start the work. |
| `screenshots/full-*.jpg` | The whole page at 1440, 1024, 768 and 390 px wide. |
| `screenshots/state-*.jpg` | Interactive states: the four hero slides, four mega menus, the phone Categories panel, the gift box builder and the cart panel. |
| `reference/Marketplace.dc.html` | The design source: every style, breakpoint, piece of copy, sample data and behaviour. Read it for exact values. It only runs on the design canvas, so do not try to serve or ship it. |
| `reference/board-notes.md` | The designer's running notes from the canvas, word for word. |
| (not in the repository) | The design's images: AI-generated placeholders, kept on the design board and in the handoff zip, not shipped. |

The live design board is a private artifact on the founder's Claude account: https://claude.ai/artifact/AGAnzZhPvUdtUxVqvFUFZN. This folder is self-contained, so the agent does not need access to it.

## How to read `reference/Marketplace.dc.html`

- **Styles.** The `<style>` block at the top holds shared classes (`mk-…`) and every breakpoint rule. Search for `@media` to see what changes at each width. Most element styles are inline, so the exact sizes, colours and spacing sit on the element itself.
- **Markup.** `{{name}}` marks a value filled in by the script. `<sc-if value="{{x}}">` shows its content only when `x` is true. `<sc-for list="{{items}}" as="p">` repeats its content once per item.
- **Script** (bottom of the file):
  - Sample data: `P` (27 products), `CATS` (8 categories), `CAMPS` (festive campaigns), `DAYS`, `BOXES`, `BUNDLES`, `GUIDES`, `CODES`, `BEST`, `POW`.
  - Helpers: `kigali()` and `campaignFor()` give the date in Kigali time and the campaign running on it; `pct()` and `price()` give a product's offer price.
  - `renderVals()` builds every value the markup uses. Read it to see how a section decides what to show.
- **Images.** Paths look like `/_blob/<id>`: images stored on the design board. They are placeholders and are not in the repository.

All products, brands, prices, offer percentages, codes and stock in the design are **samples**. Build on the real catalogue module; never copy the sample data into the app.

## Ground rules for this repository

1. **`src/design/tokens.json` wins over the design file** ("Color values are authoritative over AI mockups"). Map the design's colours to the nearest token:

   | Design value | Used for | Repository token |
   | --- | --- | --- |
   | `#24121A` | Text | `color.text` `#2D1023` |
   | `#5C4650` | Secondary text | `color.muted` `#6D5A66` |
   | `#FCF6F1` | Page background | `color.canvas` `#FBF6F0` |
   | `#3D0F25` | Deep burgundy: buttons, bands, footer | `color.primary` `#301023` |
   | `#E2614E` | Coral: focus ring, numbers | `color.accent` `#D85F58` |
   | `#B8323A` | Offer prices, the Offers link | `color.dangerText` `#A12732`, or a new `offer` token if the founder wants a separate colour |
   | `#1E6B45` | "Save RWF …", success messages | `color.successText` `#24613B` |
   | `#E8D3A8`, `#F3E4C4` | Gold on the gift banner | New token (decision) |
   | Pastel card backgrounds | Product photo backdrops | Keep these with the imagery, not as UI tokens |

2. **Type.** The UI font is Manrope (DR-020); the design used DM Sans, so use Manrope. Headings in Bodoni Moda match the "signature storefront" note in `tokens.json`. The design drew the wordmark as text in Inter 700. Use the supplied lockup SVG from `src/design/brand/` instead, and raise the spelling question with the founder (see the decisions list).
3. **Width.** The design's content is 1,320 px wide, growing to 1,520 px on screens of 1,680 px and wider. The repository uses `layout.maxContent` 1,200 px. Keep 1,200 unless the founder decides otherwise.
4. **Reuse what exists:**
   - Header and menus: `SiteHeader`, `HeaderClient`
   - Hero: `FeatureCarousel`
   - Product cards and shade picking: `ProductCard`, `QuickAdd`, `VariantDialog`
   - Cart: `CartProvider`
   - Filters and sort: the logic in `/shop` (`ShopClient`)
   - Track order: `/order-access`
   - Delivery pin and fee: `LocationControls` and the delivery module
   - FAQ and help: `/help`
   - Copy: `src/messages/en.ts` and `src/content/beautybox.ts`
5. **Delivery wording.** The design makes no speed promise ("Delivery in Kigali", "selected areas"), because the brief ruled out unverified promises. The repository has a `deliveryPromise` setting that publication requires. Show that setting's value wherever the founder wants the promise, and never hard-code a time.
6. **Phase 1 rules still apply:**
   - Kigali only.
   - Products held at BeautyBOX only.
   - Guest checkout.
   - Mobile money only (MTN MoMo, Airtel Money).
   - The delivery fee is shown before paying.
   - No reviews, ratings or loyalty.
   - "Was" prices must be genuine earlier prices.

## Part A: build first (existing data, no schema change)

These sections work with the current catalogue and settings. Build them first, in one PR, on the existing homepage route `src/app/(shop)/page.tsx`. The screenshots show each one; the design source has exact values.

1. **Top bar.**
   - One line of current news (the campaign line while a campaign runs), then Track order, Help and the language switch.
   - On phones only the short news line and Track order show.
2. **Header.**
   - Logo, a search box that searches the catalogue, a "Deliver to · Drop your pin" button and a Cart button.
   - The Cart button shows its item count and total after the first item.
   - It stays fixed at the top while scrolling.
   - **Phones (≤640 px):** a ☰ Categories button, the logo and a cart icon on one line, the search box below, and a "Deliver to: Drop your pin to see the fee" line under the header.
   - **641–1023 px:** one line, with the cart shown as an icon.
3. **Category navigation and mega menus (1024 px and wider).**
   - The row reads Offers, Gifts, Shop all, the 8 categories, Made in Rwanda.
   - 1024–1299 px use the short labels "Braids & Wigs" and "Tools" and leave out "Shop all", so the row fits on one line. Nothing scrolls sideways.
   - Hovering opens a panel after 140 ms. Each panel has three columns:
     - Shop by type (from real product types)
     - Brands
     - Quick picks: Under RWF 10,000, Made in Rwanda, Newest first, Price: low to high
     - …and a featured product on the right.
   - No product counts anywhere (founder decision on the canvas).
   - Keyboard and pointer behaviour:
     - A mouse click on a name goes straight to that section.
     - Enter opens and closes a panel.
     - Esc closes it and returns focus to its button.
     - Tabbing out of a panel closes it.
   - **Below 1024 px** the row is replaced by the ☰ Categories side panel. It traps focus, closes with Esc or a tap outside, and returns focus to the button.
4. **Hero.**
   - A slideshow on the left and a side column on the right. While a campaign runs, the first slide is the campaign slide; the other three are the existing portrait slides.
   - See decision 2 before choosing the slideshow behaviour. As designed:
     - Each slide shows for 8 seconds, with a 0.6 s cross-fade.
     - It pauses while the pointer is over it, and while keyboard focus is inside it (focus from a mouse click does not pause it).
     - A pause/play button sits beside the dots.
     - It swipes on phones; an upward drag does not change the slide.
     - It doesn't play on its own when the device asks for reduced motion.
     - All slides keep the same height.
   - The campaign headline sits on a coloured band with a clear gap below it, and stays on two lines down to 320 px (21 px headline below 375 px).
5. **Side column beside the hero** (shown at 901 px and wider; phones show Product of the week under the hero).
   - Product of the week: its price, any offer and Add to cart.
   - The seasonal tile: gift boxes during gift season, the best bundle otherwise. It depends on Part B, so leave it out until B3 exists.
6. **Shop by category.**
   - 8 round photo tiles with no counts.
   - Layout: 8 across on desktop, 4 + 4 on tablets and phones.
7. **On the shelf now.**
   - Tabs: All, New in, Bestsellers, Skincare, Makeup, Haircare, Bath & Body.
   - The product count sits beside the tabs on wider screens and on the Sort row on phones.
   - Filter chips: Under RWF 10,000 and Made in Rwanda, plus removable chips for an active category, type, brand, search or collection.
   - Sort: Featured, Bestsellers, Newest, Price low to high, Price high to low.
   - Shows 12 products on wider screens and 8 on phones (2 per row on every phone down to 320 px), then "Show all N products".
   - Products per row:

     | Width | Per row |
     | --- | --- |
     | ≥1140 px | 6 |
     | 901–1139 px | 4 |
     | 641–900 px | 4 |
     | Phones | 2 |

   - While a campaign runs, the Featured order lists products that are not on offer first, so the shelf doesn't repeat the offers band.
8. **Under RWF 10,000.**
   - One row with no arrows: 6 on desktop, 4 on tablets, 2×2 on phones.
   - It leaves out Made in Rwanda products, which have their own section.
   - "See all N ↗" opens the shelf filtered to that price, sorted low to high.
9. **Braiding hair picker.**
   - Colour swatches and length buttons, a large photo of the chosen colour, the price per pack and Add to cart. Build it from the real braiding-hair variants.
   - The model photo hides below 1100 px. The colour photo is 220 px tall on phones and 260 px on tablets, with softly faded edges.
10. **Made in Rwanda.**
    - A short story with local products and "Shop local" (the shelf filtered to local products).
    - Phones show 2 products. It needs the local flag (B6).
11. **Top brands.**
    - 6 name tiles with no counts. A tap filters the shelf by that brand.
    - Layout: 3 + 3 on tablets and phones.
12. **How ordering works.**
    - 4 steps. Layout: 2 + 2 between 901 and 1199 px.
    - Beside them, the existing order lookup (order number and the phone used to pay).
13. **FAQ.** An accordion. Reuse the existing help content and add any new questions to `messages`/`content`.
14. **Footer.**
    - The lockup, the shop's contact details from Settings and the payment methods (as text, per the brief).
    - Social links that fit on one row on desktop and wrap on phones.
    - Shop, Help and BeautyBOX columns, with a "Back to top" link that has a 44 px tap target.
    - The "BeautyBOX" heading keeps its spelling: no text-transform: uppercase.
15. **Delivery fee band.**
    - "See your delivery fee before you pay" with a street box and Check fee. Connect it to the existing delivery quote logic.
    - The Check fee button is full width on phones.
16. **Cart.**
    - The design opens the cart as a side panel, while the repository has a `/cart` page. See decision 4. As designed, each line has a photo, name, details, a quantity stepper and its total.
    - Below the lines come the subtotal, "Total before delivery", a "Delivery: shown before you pay, once you drop your pin" note, Go to checkout and "MTN MoMo or Airtel Money · No account needed".

Requirements for every section:

- **Nothing scrolls sideways at any width from 320 to 2560 px.** The design removed every sideways-scrolling row. Long lists show a few items, then "Show all".
- Forms never reload the page and never lose the cart.
- Tap targets are at least 44 px. Text contrast meets WCAG AA. Focus is always visible.
- Offer cards always show the old price on its own line under the offer price, with "Regular price" read out to screen readers.
- Any grid row is either full or evenly split: no single item left alone on a row.

## Part B: needs new data and a founder decision first

Each item needs a decision row (`docs/DECISION-LOG.md`, from DR-065) and, where the API changes, a contract change (from CC-26). Build them one at a time, after Part A.

| # | Feature | What the design shows | What the code needs |
| --- | --- | --- | --- |
| B1 | Offers and festive campaigns | Offer prices with the old price crossed out and a −N% badge. A dark offers band with a countdown in Kigali time ("1 day 23 hrs", "2 days"), Offer terms, a grid of 6 (4 on tablets and phones) and "Show all N offers". The campaign hero slide and top-bar line. The 12 Days of Beauty calendar. Six campaigns: Black Friday 27–30 Nov · 12 Days 1–12 Dec · Christmas Gifts 13–24 Dec · New Year Glow 25–31 Dec · New Year, New Routine 1–10 Jan · Weekend deals Fri–Sun otherwise. | Per-variant offer price with start and end times, and a campaign schedule that staff edit (not hard-coded). Checkout must charge the offer price shown, and the earlier price must be genuine. |
| B2 | Promo codes | A code box in the cart. GLOW10 takes 10% off full-price items only (minimum basket RWF 30,000); NOV26 shows "ended on 25 November". | Pricing rules, validation, and showing the discount in the quote, order and receipt. An API contract change. |
| B3 | Gift boxes, bundles and "Build your own BeautyBOX" | 4 gift boxes (labelled by number of products). 4 bundles with "Save RWF …". A builder: pick a budget (30,000, 50,000 or 75,000), add up to 6 products, see a budget bar and an over-budget message, then "Add my BeautyBOX to cart". The builder's box panel stays on screen beside the list on tablets and desktop; phones get a total bar pinned to the bottom after the first product. Bundle lines in the cart show their three product photos. | A way to sell a set of variants as one cart line, with stock reserved for each part, plus staff tools to define boxes and bundles. |
| B4 | Gift guides | 7 curated guides as tabs (a "Choose a guide" dropdown on phones), each with 6 products and "Add the full look". | Curated lists that staff edit. |
| B5 | Merchandising | Product of the week, the Bestsellers tab and badge, "New" badges, the Featured order, and the Men's Grooming and Professional Essentials collections. | Settings or curated lists for these, or rules agreed with the founder (for example "New" = added in the last N days). |
| B6 | Made in Rwanda | The local badge, the filter, the nav link and the section. | A product attribute set by staff. |
| B7 | Seasonal hero tile | Gift season: "Gift boxes · From RWF 20,000, or build your own BeautyBOX" (price from the cheapest box). Otherwise the bundle with the biggest saving, with Add bundle. | Needs B3 first. |
| B8 | French | An EN \| FR switch in the top bar. | French copy. Until it exists, hide the switch rather than ship one that only changes the button. |

## Decisions the founder needs to make

Record each one in `docs/DECISION-LOG.md` before building what depends on it.

1. **Scope.** Which Part B features are in Phase 1, and which come after launch?
2. **Hero slideshow.** The current `FeatureCarousel` rotates only by hand, on purpose: "never replaces focused content on a timer". The new design plays automatically every 8 seconds, with pause on hover and keyboard focus, a pause button, and no autoplay for reduced motion. Choose one.
3. **Width and colours.** Keep the 1,200 px content width and the current tokens (recommended), or adopt the design's 1,320/1,520 px and add gold and offer-red tokens.
4. **Cart.** Keep the `/cart` page, or add the side panel from the design (the panel can link to `/cart` for the full view).
5. **Spelling.** The founder asked for "BeautyBOX" everywhere on the canvas, but the supplied lockup SVG reads "BeautyBox". Confirm which spelling the wordmark and copy use.
6. **Delivery promise.** Where the configured `deliveryPromise` text appears on the homepage, if anywhere.

## Checking the result

- Compare against the screenshots at the same widths. The design's page heights are references, not targets, because the real catalogue differs:

  | Width | Page height |
  | --- | --- |
  | 1440 px | 10,001 px |
  | 1024 px | 10,417 px |
  | 768 px | 12,335 px |
  | 390 px | 14,734 px |

- Browser checks worth automating (`tests/`, Playwright; remember `.filter({ visible: true })` from `AGENTS.md`):
  - No horizontal scroll at 320, 360, 390, 768, 1024, 1280, 1440 and 1920 px.
  - The category row fits on one line from 1024 to 1299 px; the ☰ panel works below 1024 px (focus, Esc, tap outside, navigation).
  - Mega menus: hover, click-through, Enter, Esc, Tab out.
  - The shelf shows 8 products on phones and 12 on wider screens, and Show all reveals the rest; tabs, chips and sort change the list.
  - Every grid row is full or evenly split at each width.
  - The carousel behaviour matches the decision taken (if automatic: 8 s, pause on hover and keyboard focus, swipe, reduced motion).
  - Forms do not reload the page, and the cart keeps its items.
- Run `npm run verify`, the integration tests and the end-to-end tests. Then update `docs/PROGRESS.md`, `docs/TEST-EVIDENCE.md` (including what was not run, and why), `docs/HOMEPAGE-RELEASE.md` and the decision log, in the same PR.
