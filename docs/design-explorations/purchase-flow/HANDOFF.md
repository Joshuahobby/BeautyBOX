# Purchase flow screens: design handoff

Prepared 2 December 2026 for the coding agent working in this repository. Ten connected screens covering the customer journey from product page to order tracking, designed and reviewed on the design canvas. Every screen passed a double review for accessibility (44 px touch targets, WCAG AA contrast, visible focus, ARIA live announcements) and native view transitions.

It is a **design reference, not approved scope**. Follow `AGENTS.md` for everything else: documentation, decision numbers, safety rules and pull requests. The homepage itself is governed by the earlier `../marketplace-homepage/HANDOFF.md`; this package covers the screens downstream of it.

## What is in this folder

| Path | What it is |
| --- | --- |
| `HANDOFF.md` | This guide: what to build, in what order, and how to check it. |
| `PROMPT.md` | A message the founder can paste into the coding agent to start the work. |
| `reference/*.dc.html` | The 10 design sources: every style, breakpoint, piece of copy, sample data and behaviour. They only run on the design canvas — do not serve or ship them. |
| `reference/assets/` | The 47 images the designs use. Paths in the designs are `./assets/<file>`, so keep this folder beside the `.dc.html` files. |

## The 10 screens and where they belong

| Design file | Screen | Repository route | Status |
| --- | --- | --- | --- |
| `Marketplace.dc.html` | Homepage with embedded order-tracking section | `/` (`src/app/(shop)/page.tsx`) | Exists — homepage scope is in the marketplace-homepage handoff; the embedded tracking section here matches `Tracking.dc.html` |
| `Product.dc.html` | Product detail: shades, quantity, delivery zone, express checkout | `/products/[slug]` | Exists — update |
| `Cart.dc.html` | Cart lines, quantity steppers, promo code, totals | `/cart` | Exists — update |
| `Checkout.dc.html` | Three states: form → waiting for phone approval → confirmed | `/checkout` (form + confirmed) and `/payment/[attemptId]` (waiting) | Exists, checkout closed — update; map the waiting state to the payment page |
| `Tracking.dc.html` | Order lookup (order number + phone) and the tracking timeline | `/order-access` (lookup) and `/orders/[orderId]` (timeline) | Exists — update |
| `Delivery.dc.html` | Delivery zone picker with map pins, fee display | Part of checkout; `LocationControls` + delivery module | Exists partially — update |
| `Help-FAQ.dc.html` | FAQ accordion | `/help` and `/help/[topic]` | Exists — update |
| `Orders.dc.html` | Order history list with status badges, Track and Reorder | New route `/orders` | **New** — Part B |
| `Login.dc.html` | Phone + OTP login, MoMo/Airtel OTP delivery | New route `/login` | **New** — Part B |
| `Account.dc.html` | Profile, addresses, delivery preferences, order history | New route `/account` | **New** — Part B |

## How to read the design files

- **Styles.** The `<style>` block at the top holds shared classes and breakpoints. Most element styles are inline — exact sizes, colours and spacing sit on the element itself.
- **Markup.** `{{name}}` marks a value filled in by the script. `<sc-if value="{{x}}">` shows content only when `x` is true. `<sc-for list="{{items}}" as="p">` repeats per item.
- **Script** (bottom of file, `<script type="text/x-dc">`): sample data, state and `renderVals()` which builds every value the markup uses. Read it to see how each state decides what to show (e.g. Checkout's `checkoutState`: `form` / `waiting` / `done`).
- **Sample data.** All products, prices, orders (`BB-XXXXXX`), promo codes and stock are **samples**. Build on the real catalogue, cart, order and delivery modules; never copy sample data into the app.

## Ground rules for this repository

1. **`src/design/tokens.json` wins over the design files.** Map design colours to the nearest token, same as the homepage handoff:

   | Design value | Used for | Repository token |
   | --- | --- | --- |
   | `#24121A` | Text | `color.text` `#2D1023` |
   | `#5C4650` | Secondary text | `color.muted` `#6D5A66` |
   | `#FCF6F1` | Page background | `color.canvas` `#FBF6F0` |
   | `#3D0F25` | Deep burgundy: buttons, bands, footer | `color.primary` `#301023` |
   | `#E2614E` | Coral: focus ring, accents | `color.accent` `#D85F58` |
   | `#1E6B45` | Success messages | `color.successText` `#24613B` |

2. **Type.** The UI font is Manrope (DR-020); the designs used DM Sans, so use Manrope. Headings in Bodoni Moda match the "signature storefront" note in `tokens.json`. Use the supplied lockup SVG from `src/design/brand/`, not a text wordmark.
3. **Width.** Keep the repository's `layout.maxContent` 1,200 px unless the founder decides otherwise.
4. **Reuse what exists:** `SiteHeader`, `ProductCard`, `QuickAdd`, `VariantDialog`, `CartProvider`, `LocationControls`, the delivery module, and copy in `src/messages/en.ts` / `src/content/beautybox.ts`.
5. **Phase 1 rules still apply:** Kigali only; guest checkout; mobile money only (MTN MoMo, Airtel Money); the delivery fee is shown before paying; no reviews, ratings or loyalty. Checkout stays closed to the public until the founder opens it — all checkout work is sandbox/staging only.
6. **RWF formatting** and Kigali delivery-zone copy come from the real settings and delivery module, not the design's sample values.

## The accessibility contract (what the review enforced)

These are acceptance criteria, not suggestions. Every screen in this package was reviewed against them:

- **Touch targets ≥ 44 px** on every interactive element, including quantity steppers, zone chips, dots, badges and map pins.
- **Visible focus** — `:focus-visible` outlines using the accent colour on all interactive elements; never `outline: none` without a replacement.
- **WCAG AA contrast** for text and status badges (pending = amber, packed = blue, on-the-way = coral, delivered = green — keep text/background pairs at AA).
- **ARIA live announcements** for state changes that don't move focus: checkout state transitions, tracking lookup results, reorder confirmations, cart count changes.
- **Keyboard operability** — the delivery map pins are `<button>` elements in the design (not `<g>`), so the real map/list must offer an equivalent keyboard path. A zone list beside the map is acceptable and preferred.
- **Errors are linked to inputs** (`aria-invalid`, `aria-describedby`), clear on re-type, and focus moves to the first invalid field on submit.
- **No raw arrow characters** (`→`, `↩`) in button labels; use SVG icons or plain text.
- **State transitions use the platform's transition capability** — the designs call `document.startViewTransition` around state changes (checkout form→waiting→confirmed, tracking lookup→timeline, product shade changes). In Next.js implement the equivalent with React transitions/CSS, without breaking SSR, and respect reduced motion.
- **Loading states** on payment buttons (`aria-busy`, spinner, disabled while pending). No double-submit.

## Part A: build first — the guest purchase flow

Works with existing routes and data. One PR per screen is fine, or group Product+Cart and Checkout+Tracking. Suggested order:

1. **Product** (`/products/[slug]`): shade selector with checkmark on the active shade, quantity stepper, delivery-zone clarity chip, WhatsApp share, express-checkout entry point.
2. **Cart** (`/cart`): line items with steppers, promo code field, totals before delivery, "MTN MoMo or Airtel Money · No account needed".
3. **Checkout** (`/checkout` + `/payment/[attemptId]`): three states as designed — form (contact, zone chips, street input, MoMo/Airtel radio) → waiting for phone approval (map to the payment attempt page) → confirmation with order number and tracking link. Sandbox only.
4. **Tracking** (`/order-access` + `/orders/[orderId]`): lookup with order number + phone, then the status timeline, items ordered, and support actions (WhatsApp/call). Deep-linkable as `/orders/[orderId]?order=BB-XXXXXX`.
5. **Delivery zone picker**: 44 px pins/chips, fee shown before payment, keyboard-accessible zone list.
6. **Help-FAQ** (`/help`): accordion with 44 px headers, `aria-expanded`, plus the tracking and ordering questions from the design.

## Part B: needs a founder decision — accounts

`Login.dc.html`, `Account.dc.html` and `Orders.dc.html` introduce customer accounts. Phase 1 is guest checkout ("No account needed"), so these are **post-launch unless the founder says otherwise**. If approved, they need:

- Phone + OTP authentication (customer-facing, separate from staff auth), with a session model.
- `/orders` list fed by the customer's phone number, with Track and Reorder actions.
- `/account` with profile, saved addresses and delivery preferences — new schema, so a contract change and decision rows.
- Reorder must re-validate prices and stock against the live catalogue, never replay the old order's totals.

## Decisions the founder needs to make

Record each in `docs/DECISION-LOG.md` before building what depends on it.

1. **Accounts scope.** Are Login/Account/Orders (Part B) in Phase 1, or post-launch? Recommended: post-launch.
2. **Express checkout.** Product.dc.html has a buy-now express path beside Add to cart. Keep it, or route everything through `/cart`?
3. **Checkout waiting state.** Confirm the design's waiting screen maps onto the existing `/payment/[attemptId]` page rather than a new in-page state.
4. **Order tracking deep links.** The designs pass `?order=BB-XXXXXX` between screens. Confirm the real route params (`/orders/[orderId]`) and whether phone verification is required on every view (recommended: yes, via `/order-access`).
5. **View transitions.** Adopt them as designed (with reduced-motion fallback), or keep instant state changes?

## Checking the result

- Compare against the design files at 390, 768, 1024 and 1440 px. No horizontal scroll at any width from 320 to 1920 px.
- Automated checks worth adding (`tests/`, Playwright; remember `.filter({ visible: true })` from `AGENTS.md`):
  - Full guest journey: product → shade/qty → cart → checkout form → (sandbox) payment waiting → confirmation → tracking timeline.
  - Every interactive element has a ≥ 44 px target; tab through each screen and confirm visible focus.
  - Checkout validation: empty phone/name shows linked errors, focus moves to the first invalid field, errors clear on re-type.
  - Tracking lookup with a bad order number shows an error state; a good one shows the timeline; aria-live announces the change.
  - Payment button disables while pending; no double-submit.
  - Reduced motion: no autoplaying transitions.
- Run `npm run verify`, the integration tests and the end-to-end tests. Then update `docs/PROGRESS.md`, `docs/TEST-EVIDENCE.md` (including what was not run, and why) and the decision log, in the same PR.
