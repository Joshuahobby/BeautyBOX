# Design board notes (copied 28 November 2026)

These are the notes kept beside the Marketplace board on the design canvas, copied word for word. HANDOFF.md is the implementation guide; these notes are the designer's running record.

## Marketplace homepage notes

```text
Marketplace homepage — notes

LOGO: official icon + wordmark in Inter 700, spelled BeautyBOX (the name everywhere, by your decision; the lockup file still says ‘BeautyBox’). Footer uses a light version of the icon on burgundy.

SECTIONS
1 Top bar (Track order, EN | FR) + header that stays on screen: search that filters the shelf, deliver-to pin, cart that opens a side panel (badge + total appear with the first item)
2 Category nav (Offers, Gifts, Shop all, 8 categories, Made in Rwanda) with mega menus (desktop): hover a category to see its types, brands and quick picks (only ones we stock, no counts shown), plus a featured product; Shop all shows every category. Click a name to go straight to it. Below 1024px a ☰ Categories button opens a side panel with the same list; 1024–1299px uses short labels (Braids & Wigs, Tools) and leaves out Shop all so the row fits.
3 Hero slider: campaign slide first, then 3 portraits (8 s each; pauses while hovered or keyboard-focused; swipe on phones; soft fade between slides; no autoplay for reduced motion) · side tiles: Product of the week + a seasonal tile (gift season, Black Friday to New Year: ‘Gift boxes from RWF 20,000, or build your own BeautyBOX’ → gift shop; rest of the year: the bundle with the biggest saving, with Add bundle). The delivery message lives in the header ‘Deliver to’ pin, the delivery band and the cart
3b Campaign deals band (only while a campaign runs): countdown, offer terms, deal products in a grid: 6, then Show all (4 on tablets and phones); Product of the week is left out so it isn’t shown twice; 12 Days of Beauty adds a day-by-day calendar
4 Shop by category — 8 photo tiles (no product counts)
5 On the shelf now — tabs, filters (Under RWF 10,000 / Made in Rwanda), sort, 12 products + Show all 27; while a campaign runs, ‘Featured’ lists products not on offer first (offers have their own band). Sale cards always show the old price on its own line under the offer price
5a The Season to Glow gift shop: 4 gift boxes (labelled by number of products), Build your own BeautyBOX (budget + up to 6 products; on desktop the box stays in view while you scroll the list), Gift guides (her, him, under 30k, party look, NYE makeup, festive skincare, looks expensive)
5b Bundle & save (4 sets)
5c Collections — Men’s Grooming, Professional Essentials (each opens its own product list)
6 Delivery fee band (Check fee shows ‘Delivery to [area]: [FEE]’ without leaving the page)
7 Under RWF 10,000: one row (6 desktop, 4 tablet, 2×2 phone), leaving out Made in Rwanda products (they have their own section) + See all 18
8 Braiding hair picker
9 Made in Rwanda
10 Brands
11 How ordering works + track order (shows a sample status panel)
12 FAQ
13 Footer: tagline, MoMo / Airtel Money, Visit or call us + Instagram / TikTok / WhatsApp, all 8 categories, Help links that jump to the right place

PAGE WIDTH
Content is 1,320px wide; from 1680px screens it grows to 1,520px (same 6 products per row, bigger cards, taller hero)

ON TABLETS (641–900px)
Categories 4 + 4, brands 3 + 3; gift banner text and photo side by side; gift box photos 4:3; Build your own keeps the box beside the list and on screen while you tap; header stays on one line (cart shows as an icon, 641–1023px); gift guides show 3 then Show all (up to 1139px); braiding hair photo 260px with soft edges; builder list uses smaller thumbnails so names fit on 2 lines

ON LAPTOPS (901–1299px)
Category row uses 14px text with short labels from 1024px; below 1024px it becomes the Categories button; shelf 4 per row below 1140px; How ordering works 2 + 2 below 1200px; braiding hair hides the model photo below 1100px so the hair photo sits beside the picker

ON PHONES
Sticky ☰ + logo + bag-icon cart, search below, 'Deliver to' pin line, short hero. Nothing scrolls sideways: categories 4 + 4, shelf tabs wrap onto two lines (product count sits on the Sort by row), Check fee button full width, shelf 2 per row (8 then Show all), offers 2×2 + Show all, gift boxes 2×2, builder shows 8 products + Show all, with a total bar pinned to the bottom once the first product is in the box, gift guides: a ‘Choose a guide’ dropdown, 4 products + Show all; braiding hair photo 220px; hero headline 21px below 375px so it stays on 2 lines; bundles 2 + Show all, collections stacked, Under RWF 10,000 2×2, Made in Rwanda 2 + Shop local

REMOVED in review: all sideways-scrolling rows and their ‹ › arrows; Skincare / Makeup / Haircare rows (repeated the shelf), Made in Rwanda collection tile (the section shows all 3)

FESTIVE CAMPAIGNS (follow the Kigali date; preview any with the Campaign tweak)
Black Friday 27–30 Nov · 12 Days of Beauty 1–12 Dec · Christmas Beauty Gifts 13–24 Dec · New Year Glow 25–31 Dec · New Year, New Routine 1–10 Jan · Weekend deals Fri–Sun otherwise
Left out on purpose (brief): reviews/testimonials, loyalty and referral rewards. Not added: free delivery over a threshold, gift with purchase (need margins + your OK)

TO REPLACE BEFORE LAUNCH
• Prices are SAMPLES (yours where you gave them: 15,000 / 12,000 / 10,000 / 10,500 / 7,000 / 6,500 / 5,000 / 4,000 / 3,000)
• [Brand] and [Local maker] names
• Photos are AI-generated (Cloudinary + Canva) — swap in real product shots
• [SERVICE AREAS], [SUPPORT PHONE], [WHATSAPP NUMBER], [SHOP ADDRESS], [OPENING HOURS], returns policy
• Social links (Instagram, TikTok, WhatsApp) need real addresses
• About us, Terms, Privacy pages still to write
• French copy (FR switch only changes the button for now)
• Product page, checkout + pin screen (next screens to design)
• [FEE] result and [ORDER STATUS] steps are placeholders
• ALL offer %s, bundle and gift box prices, the bestseller ranking, Product of the week and promo codes (GLOW10, NOV26) are SAMPLES
• ‘Was’ prices must be genuine regular prices
• Gift photos are AI-generated (Canva)
• [GIFT DELIVERY] answer in the FAQ
• Product types in the menus (Serums, Lips…) are SAMPLES — set them per real SKU
```

## Design choices tied to the brief

```text
Design choices tied to the brief

• No sign-in or account icon: guest checkout (D07)
• No reviews, ratings or 'recommended for you' (deferred)
• No speed or authenticity promises
• Only stocked categories appear; hide empty ones
• 'Track order' uses order number + phone
• EN / FR toggle shown; French copy pending
• Payment shown as text labels, not network logos, until merchant activation (D01)
```

## Placeholders to fill before launch

```text
Placeholders to fill before launch

• [PRICE] — real RWF prices per SKU (D09)
• [FEE] — delivery tariff once validated with rider quotes (D03). Proposed: RWF 1,500 up to 3 km, +300/km
• [SERVICE AREAS] — confirmed Kigali zones (D02)
• [DELIVERY WINDOW] — only once operations can keep it
• [SUPPORT PHONE] / [HOURS] — support coverage (D05)
• Product cards are sample listings, not real SKUs
• Photos are labelled placeholders
```
