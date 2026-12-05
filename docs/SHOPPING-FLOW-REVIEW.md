# Shopping flow review, 6 December 2026

Scope: homepage and shelf, catalogue and filters, product detail and variant selection, side cart, full cart, and delivery through payment review. The simulated purchase test also reaches confirmation as a regression check. The local source starts at `4334a60`. The review uses established CSS modules, the existing colour and type tokens, native controls where possible, and the storefront decisions in DR-065 to DR-093.

| Domain | Evidence inspected | Result |
| --- | --- | --- |
| Accessibility | Homepage picker keyboard and focus, carousel controls, cart dialog, checkout fields, and Chromium axe checks | Fixed shade focus and the missing-photo label mismatch. Screen readers remain unverified. |
| Layout | Homepage, shop, product, cart and checkout at phone width, purchase screenshots and synthetic fixture at four widths | Reworked shade placement and mobile delivery choices. Added direct links to mobile cart and checkout summaries. |
| Writing | Buy-now, failed cart load, estimated and confirmed delivery, product variants | Clarified what the customer is buying and how to recover when checkout cannot open. |
| Typography | Real product text, long fixture titles and variant labels, money and quantity | The tested fixtures reflowed without horizontal overflow, including after 200% root text sizing. |
| Colour | Chromium axe on the purchase surfaces and the worst-case fixture main content | Zero violations in the scoped scans. No independent scan of every state and campaign palette. |
| UI polish and motion | Product image and action states, keyboard interaction, carousel autoplay and reduced motion | Forms and amounts stay still. The existing carousel pause and reduced-motion behaviour passed. |

| Severity | Location | Before | After | Shopper impact |
| --- | --- | --- | --- | --- |
| High | `ProductPurchase.tsx:192` | A checkout failure after a successful cart write left Buy now available as a retry. | Show a cart recovery link after a confirmed addition. | Avoids adding the same units again during recovery. |
| High | `CartPanel.tsx` | A failed first load used the empty-cart state. | Show a connection error and retry. | A shopper can recover their cart and continue. |
| High | `ProductTile.tsx:195` | The blank image area gave no reason for the missing photo. A placeholder inside the image link then caused a visible label mismatch in axe. | Show the fallback outside the link. The title still opens the product. | The fallback is visible text and does not appear to be a link with a different name. |
| Medium | `ProductTile.tsx:97` | Shade choices occupied a fixed image area and disclosure changes could lose keyboard focus. | Move the picker into the card body, focus the selected shade and support Escape and focus return. | All 16 stress-fixture shade choices fit without covering the photo or badges. |
| Medium | `CheckoutFlow.tsx:776`, `CartView.tsx:204` | Phone shoppers had to scroll past the cart list or checkout form to review totals. | Add a jump to cart checkout and an amount with a link to the checkout summary. | Shoppers can reach totals without scrolling through every item or field. |
| Medium | `ProductExperience.tsx:233`, `checkout.module.css`, `parts.tsx:104` | The delivery example looked selected, phone delivery choices used six rows, and only shade appeared in checkout. | Separate example and saved area, use two columns on small screens, and show every variant attribute. | Shoppers can verify the correct location and option before paying. |

On a local development server, open `/dev/shopping-flow?data=worst`. The toggle persists across reloads and offers demo, worst case, empty, one item and many items. Its previews use the real homepage card and checkout summary components. Cart writes from the fixture cards are disabled. The page is gated to local development.

| Fixture | Inputs |
| --- | --- |
| Worst case | Long multi-word and unbroken product text within the 180-character product title limit, accented Latin and Arabic, a one-letter title, no photo, 16 shades with some unavailable, a long option within the 80-character attribute-value limit, 99 units and a seven-digit RWF total. |
| Empty, one, many | Zero, one and 27 seeded catalogue items in the tested environment. The many mode is capped at 60 items. It is a layout check. |
| Demo | Four seeded products and a four-line order summary. |

All five fixture modes fit at 320, 390, 768 and 1440 px in Chromium. The worst case passed keyboard opening and closing with focus return, axe on main content and a 200% root text-size overflow check at 320 and 1440 px. The browser suite covers populated purchase states and the normal simulated guest journey. See TEST-EVIDENCE for commands and limits.

Approved for the checked local scope. Real-device interaction, browser zoom, assistive technology and hosted verification remain open. The synthetic fixture covers product cards and the checkout summary. Real-route failure and recovery tests run separately.
