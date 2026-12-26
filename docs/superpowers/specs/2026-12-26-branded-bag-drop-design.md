# Branded BeautyBOX Shopping-Bag Add-to-Cart Experience — Design Spec

**Date:** 26 December 2026  
**Baseline commit:** `50b2abd` (`origin/main`)  
**Status:** Approved and implemented on branch `feat/branded-bag-drop` (DR-209)  
**Target decision record:** DR-209 (updated from DR-208 after PR #122 claimed DR-208 on `origin/main`; no schema, migration, or API contract change)

---

## 1. Intent and Why

Today, adding an item to the BeautyBOX cart is quiet: the header cart count/total updates, the button state changes, and a screen-reader status announces the addition. Nothing visually celebrates the moment or reinforces BeautyBOX's physical retail identity.

Inspired by the tactile boutique shopping-bag drop pattern (reference video: MANTO lookbook/PDP clip), this feature turns every storefront add-to-cart action into a brief, high-craft brand signature: a photorealistic **Deep Plum BeautyBOX** paper shopping bag pops up, the added product lifts from its card and physically drops *inside* the bag behind its front wall, and the bag glides up to the header cart icon.

The goal is unmistakable boutique polish that still feels fast, truthful, and non-blocking on Kigali mobile phones.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- Make adding an item on the storefront feel tactile, physical, and distinctively **BeautyBOX**.
- Achieve genuine physical paper realism for the bag (matte paper texture, 3/4 luxury silhouette, folded gussets, cream interior lining, woven coral handles, soft floor shadow, reversed **BeautyBOX** lockup).
- Work cleanly with **every** real BeautyBOX product photo (rectangular supplier and marketplace photos on varied backgrounds), without requiring transparent product cutouts.
- Stay fast and smooth on mobile (60fps compositor-only motion, lazy-loaded lightweight assets, zero new npm dependencies).
- Handle rapid consecutive taps and multi-item sets (bundles, gift boxes, box builder, "Add the full look") gracefully inside a single open bag.

### Non-Goals
- No changes to server cart endpoints, database schema, OpenAPI contract, pricing, or checkout logic.
- No interactive 3D bag rotation, drag-to-bag gestures, or sound effects.
- No automatic opening of the side Cart drawer after adding an item (the shopper stays in flow).
- No changes to `/staff/**` or `/vendor/**` workspaces.

### Anti-Goals (what makes this a failure even if it technically works)
- **Fake success:** Playing the drop before the server confirms the add (or when stock fails/rejects), violating BeautyBOX's truthful-cart rule.
- **Blocking the shopper:** Intercepting taps, scrolls, or rapid next clicks while the bag is visible.
- **Flat/unfinished look:** Shipping a visibly flat vector sketch instead of a photorealistic physical bag.
- **CSP or accessibility regressions:** Using inline `style` attributes in JSX (blocked by `DR-039` production CSP and ESLint), ignoring `prefers-reduced-motion`, hijacking keyboard focus, or breaking Playwright's visible-element assertions.
- **Jarring multi-adds:** Closing and reopening the bag 3–4 times in a row when a shopper adds a bundle or taps quickly.

---

## 3. Storefront Constraints and Guardrails

- **Strict CSP (`DR-039`):** Production sets `style-src 'self' 'nonce-...'` and ESLint enforces `react/forbid-dom-props` / `react/forbid-component-props` forbidding JSX `style` props. All static styling lives in CSS Modules; all dynamic start/end coordinates and keyframe transforms use the native **Web Animations API (`element.animate()`)**, which does not inject inline style attributes and runs on the GPU compositor (`transform`, `opacity`, `clip-path`).
- **Zero new runtime dependencies:** Built with React 19, CSS Modules, and native WAAPI.
- **Asset check compatibility:** Store the bag's static WebP assets under `src/design/bag/` (matching `src/design/not-found/*.webp`), imported as static ES modules so Next.js serves hashed immutable assets and `scripts/design/responsive-images.mjs --check` (`public/images/editorial` and `public/images/marketplace`) remains unaffected.
- **Accessibility:** Screen readers already receive polite announcements from `CartProvider.announce()`. The visual bag overlay is strictly decorative (`aria-hidden="true"`, `inert` / non-focusable, `pointer-events: none`) so it never duplicates speech or traps Tab focus.
- **Reduced motion:** Under `@media (prefers-reduced-motion: reduce)`, skip all flying product and bag trajectories; render a calm opacity-only confirmation pill (`Added to BeautyBOX bag`) near the bottom-center for ~900ms, or fall back cleanly to the header count update.

---

## 4. Approaches Considered and Chosen

### Approach A — Studio-Rendered 2-Layer Photographic Bag (WebP) + Native WAAPI *(Chosen by founder)*
- **How it works:** Produce a single studio-lit, photorealistic 3/4-angle **Deep Plum Signature BeautyBOX** paper shopping bag and split it into two pixel-aligned transparent WebP layers (`src/design/bag/bag-back.webp` and `src/design/bag/bag-front.webp`). A lightweight global overlay sandwiches the flying product thumbnail between those two layers (`z-index: 1` back → `z-index: 2` clipped item slot → `z-index: 3` front wall) and animates the product arc and bag handoff with `element.animate()`.
- **Trade-offs:** Hits the exact tactile physical realism of the reference video at ~40–60 KB total (lazy-loaded on storefront interaction/idle, cached thereafter), 60fps on mobile, zero runtime packages, 100% CSP-compliant. Future colorway or logo changes require regenerating the two static WebP layers.

### Approach B — Shaded Vector SVG Bag (`feTurbulence` + Gradients) + Native WAAPI *(Not chosen)*
- **How it works:** Same overlay and WAAPI motion, with the bag drawn in inline SVG using noise filters for paper texture and layered gradients.
- **Trade-offs:** Tiny (~8–10 KB) and themeable in code, but reads slightly illustrated next to real product photography, and SVG noise filters can drop frames on budget mobile GPUs.

### Real-Time 3D WebGL / Three.js *(Dropped)*
- Adds hundreds of KB of JS, risks WebGL initialization stutter on Kigali mobile devices, and provides free camera rotation that a 1.3-second pop-up never uses.

---

## 5. Visual Design of the BeautyBOX Boutique Bag

### Brand Specification (Founder-chosen: Option 1 — Deep Plum Signature)
- **Silhouette & proportions:** Wider luxury boutique paper tote (~1.15–1.20:1 front width-to-height, matching the reference clip's substantial proportions rather than a tall narrow bag), angled slightly in 3/4 view to show the folded left side gusset and open top mouth.
- **Exterior material:** Matte deep plum (`#3D0F25`) heavy paper with subtle natural paper grain, soft studio key lighting from top-left, crisp folded top rim, and gentle V-fold crease along the left side gusset.
- **Interior lining:** Warm cream (`#FCF6F1` shading softly into warm taupe shadow inside the cavity) so the open bag mouth reads clearly and gives contrast as items drop in.
- **Handles & hardware:** Woven/braided coral (`#E2614E`) cord or grosgrain ribbon handles passing cleanly through subtle dark-plum/metallic eyelets, with realistic soft cast shadows on the front wall.
- **Branding:** Official reversed **BeautyBOX** modular-B icon + `BeautyBOX` wordmark (`Beauty` in `#F7F2EC`, `BOX` in `#E2614E`, matching `src/components/layout/Wordmark.tsx` and DR-068) centered cleanly on the front face—**no `KIGALI` subtext** so the bag stays uncluttered.
- **Grounding:** Soft, subtle ambient studio shadow directly beneath the bag base (baked into `bag-back.webp`) so the bag looks anchored when floating above the `#FCF6F1` cream storefront.

### Two-Layer Asset Contract
- `src/design/bag/bag-back.webp`: Soft floor shadow, rear coral handle, open cream interior back wall and inner gusset cavity. Transparent background outside the bag silhouette.
- `src/design/bag/bag-front.webp`: Matte deep plum left gusset + front panel + centered reversed BeautyBOX lockup + eyelets + front coral handle. Transparent everywhere above the front top lip and outside the front/left walls.
- **Exact alignment:** Both files share identical canvas dimensions (e.g., `640×640` retina source, displayed at `168–192px` on desktop and `136–152px` on phones) so stacking them at `inset: 0` aligns every edge to the subpixel.
- **Mouth clipping mask:** The middle item layer uses a CSS `clip-path` polygon aligned to the interior walls and bottom of the bag so the dropping item is visible above the bag and inside the mouth opening, passes *in front of* the rear handle/back wall, and disappears *behind* `bag-front.webp` without ever poking out of the bag's sides or bottom.
- **Asset production workflow *(Builder call)*:** The builder generates the two layers as **Milestone 1** before wiring the final overlay:
  1. Generate a studio-lit, photorealistic unbranded 3/4-angle matte deep plum paper bag (`#3D0F25` body, warm cream `#FCF6F1` interior, coral `#E2614E` cord handles, soft ground shadow) using the workspace image generator (`image-generator`).
  2. Cleanly extract alpha transparency and split into pixel-aligned `640×640` `src/design/bag/bag-back.webp` and `src/design/bag/bag-front.webp`.
  3. Composite the official reversed vector **BeautyBOX** modular-B icon + wordmark (`src/components/layout/Wordmark.tsx` / `src/design/brand/BeautyBox_Platform_Hub_Lockup.svg`) onto `bag-front.webp` with perspective matching and subtle matte-paper lighting so logo geometry and spelling (`BeautyBOX`, DR-068) are 100% exact rather than AI-rendered text.
  4. Render an interactive preview for **founder visual sign-off** before authoring the final mouth `clip-path` polygon and completing the storefront wiring.

### Flying Product Card Styling
- Real BeautyBOX products have rectangular photos on varied backgrounds (studio green, coral stone, white supplier backdrops, etc.).
- Each flying item renders as a crisp **softly rounded mini product card** (`64×64px` desktop / `56×56px` mobile, `border-radius: 10px`, `2px` white frame, soft drop shadow, `object-fit: cover`) with a subtle natural tilt (`-8deg → +3deg → 0deg`) as it arcs and slides into the bag.
- **No-photo fallback:** If a product has no reviewed photo yet (`imageUrl === null`), render a clean warm-cream mini card with the BeautyBOX modular **B** mark / package icon so the drop still feels intentional.

---

## 6. Animation Choreography and Timing

All animated properties are GPU-composited (`transform`, `opacity`) using BeautyBOX's ease-out curve (`cubic-bezier(0.23, 1, 0.32, 1)`). Total single-item duration is **~1.30s**, snappier than the ~2.1s fashion clip so repeat shopping feels effortless.

1. **Trigger moment:** Fires immediately after `CartProvider`'s `setLine()` resolves with an increased quantity (online server confirmation OR accepted optimistic offline PWA edit). While the request is in flight, the button already shows its existing `Adding…` busy state. Failed/rejected requests never trigger the bag.
2. **Bag pop-up (`0ms → 220ms`):** The bag enters near bottom-center (`bottom: 24px` desktop; `bottom: max(20px, env(safe-area-inset-bottom) + 12px)` mobile, lifted safely above any sticky PDP bar if present) from `translateY(24px) scale(0.92)` + `opacity: 0` to resting `translateY(0) scale(1)` + `opacity: 1`. (Never `scale(0)`.)
3. **Product lift, arc & drop (`60ms → 580ms`):**
   - Origin is the bounding box center of the clicked product's visible image (or button fallback if no image is visible, e.g., inside Neza chat).
   - The mini product card starts scaled near the thumbnail, arcs smoothly upward/across toward the bag mouth center, scales down slightly (`0.96 → 0.74`), and drops vertically *behind* `bag-front.webp` into the bag cavity, fading out once fully inside.
   - If the clicked origin is off-screen or unavailable, the card spawns gracefully ~110px above the bag mouth and drops straight in.
4. **Catch, settle & counter (`460ms → 740ms`):**
   - As the item enters the bag, the bag performs a subtle physical weight catch (`scale(1.04, 0.955) translateY(3px)` → `scale(0.99, 1.01) translateY(-2px)` → `scale(1)`).
   - A small pill badge (`+1`, or `+N` when quantity > 1 or a bundle is added) floats gently upward from the bag mouth and fades out.
5. **Hold & fly to header Cart (`880ms → 1260ms`):**
   - After a brief readable pause (~180ms), the bag lifts and shrinks directly toward the live screen coordinates of `[data-bag-drop-target="cart"]` in `SiteHeader` (`scale(0.24)`, `opacity: 0`).
   - On arrival (~1140ms), the header `CartButton` performs a subtle 220ms pulse (`scale(1) → scale(1.08) → scale(1)`).
   - If the header cart target is not measurable/visible, the bag floats smoothly toward the top-right corner of the viewport (`right: 28px, top: 24px`).

---

## 7. Multi-Item, Rapid-Tap, and Edge-Case Rules

### Rapid Consecutive Adds
- If the shopper adds another item while the bag is already on screen (during entrance, drop, or hold—and even during early fly-out), the overlay cancels the pending exit, brings/keeps the bag open at resting position, drops the newly added product card into the *same* open bag, bumps the floating badge (`+1` → running total for the current open bag session, e.g. `+2`, `+3`), and restarts the hold/fly-out timer.

### Bundles, Gift Boxes, Box Builder, and "Add the Full Look"
- `useCartAdd.add()` (`src/app/(shop)/home/cart.ts`) loops through multiple `variantIds` via `setLine()`.
- To avoid firing 3–4 separate bag animations back-to-back, `useCartAdd.add()` suppresses per-line bag triggers during the loop and emits **one grouped bag-drop event** after the loop finishes, containing up to **4 distinct product thumbnails** (capped at 4 visual cards so large sets stay tidy) and the true total added count (`+N`).
- The overlay staggers those cards into the same open bag ~110ms apart, then settles and flies to the header once.
- If a multi-item add fails before any item is added, nothing plays. If it partially adds before failing, only the actually added items (if any) are reflected, or skip animation and let the error alert take priority *(Builder call: skip animation on partial failure so the shopper focuses immediately on the error message)*.

### Trigger Scope (Where It Plays vs. Where It Does Not)

| Surface / Action | Plays Bag Drop? | Origin Photo Source |
|---|---|---|
| Homepage `ProductTile` (single add, shade-picker add, inline `+` stepper) | **Yes** | Tile product `<img>` |
| Homepage `QuickLook` modal ("Add to cart") | **Yes** | Modal `.lookPhoto` `<img>` |
| Homepage `Hero` featured / Under-10k tile add | **Yes** | Tile product `<img>` |
| Homepage `Sections` (Bundles, "Add the full look") | **Yes (grouped)** | Bundle/look thumbnails (up to 4) |
| Homepage `Gifts` (Gift boxes, Box builder, Gift guides) | **Yes (grouped)** | Box / included item thumbnails (up to 4) |
| Catalogue / Search / Category / Shop `ProductCard` → `QuickAdd` | **Yes** | Card `<ProductMedia>` `<img>` |
| `NezaChat` product card → `QuickAdd` | **Yes** | Card button rect; `NezaChat` stays open (`z-index: 51`) while bag plays above it (`z-index: 55`), using top-right viewport fallback on mobile when full-screen chat occludes the header Cart |
| Product detail page `ProductPurchase` ("Add to cart") | **Yes** | Active gallery photo `[data-pdp-photo]` |
| Product detail page **Buy now with MoMo / Airtel** (`buyNow`) | **No** | Navigates straight to `/checkout` |
| `/cart` page (`CartView`) `+` / `-` steppers | **No** | Shopper is already inside the cart |
| Side `CartPanel` drawer `+` / `-` steppers | **No** | Shopper is already viewing the cart |
| Account `ReorderButton` ("Order again") | **No** | Navigates straight to `/cart` |
| `/staff/**` and `/vendor/**` routes | **No** | Overlay only mounts in `(shop)` layout |

### Additional Edge Cases
- **Route navigation mid-animation:** Watch `usePathname()` inside the overlay; if the route changes (e.g., user clicks Cart or a product link mid-drop), immediately cancel all active WAAPI animations and hide the overlay so it never bleeds into `/checkout` or another page.
- **Z-index layering & mobile dialogs *(Builder call)*:** Render `BagDropOverlay` at **`z-index: 55`** — above `SiteHeader` (`30`), sticky bars, and `NezaChat` (`50`/`51`, so shoppers adding products inside Neza see the bag without being kicked out of their chat), and below `CartPanel` (`60`), `DeliveryPicker` (`60`), `CategoriesMenu` (`60`), `ShopLimitDialog` (`70`/`71`), and `QuickLook` (`80`/`81`, which already closes on add). When a full-screen mobile dialog (`NezaChat` at `<= 650px`) occludes the header Cart button, detect the occlusion (or open dialog) and fly the bag to the top-right viewport fallback (`right: 28px, top: 24px`). On mobile PDP pages where the sticky jump bar sits at the bottom, offset the bag resting position comfortably above it (`bottom: 84px` when the mobile sticky bar is visible, else `bottom: 24px`).
- **Preloading assets:** Do not block initial page load (`LCP`). Preload `bag-back.webp` and `bag-front.webp` lazily on idle (`requestIdleCallback` / `setTimeout` fallback) or on first pointer hover/focus of an add button, so the very first click plays smoothly with zero image pop-in.
- **Asset decode fallback:** If either bag image has not finished loading yet on a slow connection when the first add happens, wait up to 200ms for `img.decode()` or fall back gracefully to the reduced-motion confirmation pill so the shopper never sees a broken/empty bag frame.

---

## 8. Architecture and Integration Seam

Keep the feature cleanly decoupled from cart API logic:

1. **`src/lib/bag-drop.ts`** *(new)*
   - Typed payload & lightweight browser event helper (`emitBagDrop(payload)` / `subscribeBagDrop(handler)` using a typed `CustomEvent("bb:bag-drop")` on `window`).
   - Payload shape:
     ```ts
     export type BagDropItem = {
       title: string;
       imageUrl: string | null;
       originRect?: { left: number; top: number; width: number; height: number } | null;
     };
     export type BagDropPayload = {
       items: BagDropItem[];
       addedCount: number;
     };
     ```
   - Helper `rectFromElement(el: Element | null)` to capture a plain `{ left, top, width, height }` snapshot before `await setLine(...)` (important because modals like `QuickLook` or shade pickers may close right after `setLine` resolves!).
2. **`src/components/cart/BagDropOverlay.tsx` + `BagDropOverlay.module.css`** *(new)*
   - Mounted once in `src/app/(shop)/layout.tsx` inside `<CartProvider>`.
   - Manages the single open bag instance, active WAAPI animations, rapid-tap queueing, route-change cleanup, header target lookup (`[data-bag-drop-target="cart"]`), and reduced-motion calm fade pill.
   - Zero JSX `style` props anywhere; all dynamic trajectories run via `element.animate(...)`.
3. **Header target (`src/components/layout/HeaderClient.tsx`)**
   - Add `data-bag-drop-target="cart"` to `CartButton`'s button/icon wrapper and listen for a tiny arrival pulse event (`bb:bag-arrived`) so the header cart icon gives a crisp 220ms scale bump when the bag reaches it.
4. **Storefront add-to-cart callers**
   - Capture `{ imageUrl, originRect }` right before calling `setLine(...)` (while the DOM node is still mounted) and call `emitBagDrop(...)` immediately after `setLine(...)` succeeds:
     - `src/app/(shop)/home/cart.ts` (`useCartAdd` accepts optional `items` / `originEl` metadata so `ProductTile`, `QuickLook`, `Hero`, `Gifts`, and `Sections` stay concise and consistent)
     - `src/components/commerce/QuickAdd.tsx` + `ProductCard.tsx` (optional `imageUrl?: string | null`; auto-locates closest card `img` if no explicit ref passed)
     - `src/app/(shop)/products/[slug]/ProductPurchase.tsx` (passes active variant/product image + `[data-pdp-photo]` rect)
   - `CartView`, `CartPanel`, `buyNow`, and `ReorderButton` do **not** call `emitBagDrop`.
5. **Static brand assets (`src/design/bag/`)**
   - `src/design/bag/bag-back.webp`
   - `src/design/bag/bag-front.webp`

---

## 9. Founder Decisions vs. Builder Calls

### Decided by the Founder
- **Core experience:** Branded BeautyBOX shopping bag pops up when adding an item, product drops into it behind the front wall, bag hands off to the header cart.
- **Bag visual direction:** **Option 1 — Deep Plum Signature** (matte deep plum `#3D0F25`, warm cream interior lining, coral handles, reversed BeautyBOX lockup).
- **Realism bar:** Physical realism is the priority; build using **Approach A** (studio-rendered 2-layer photographic WebP bag + native Web Animations API).

### Proposed Defaults / Builder Calls (Founder can override any)
- Remove `KIGALI` subtext on the bag so only the **B mark + BeautyBOX** lockup appears cleanly.
- Trigger only after add-to-cart confirmation (never animate a rejected/out-of-stock add); skip animation on partial bundle failure so errors stay front-and-center.
- Duration ~1.3s total, 100% non-blocking (`pointer-events: none`), cap multi-item visual stagger at 4 cards with exact `+N` count.
- Exclude `Buy now`, `/cart` steppers, `CartPanel` steppers, and `Order again`.
- Preload bag WebP layers lazily on idle/hover with a 200ms decode guard falling back to the calm confirmation pill on slow networks.
- Builder produces `bag-back.webp` and `bag-front.webp` in Milestone 1 (photorealistic blank studio bag via `image-generator` + alpha layer split + exact vector **BeautyBOX** lockup composited onto the front face) and presents an interactive preview for founder sign-off before finishing the wiring.
- Keep `NezaChat` open when adding a Neza product card and layer `BagDropOverlay` at `z-index: 55` (above Neza `51`, below `CartPanel` `60` and blocking dialogs `70`+), using the top-right viewport target when mobile full-screen chat covers the header Cart button.

---

## 10. Verification and Documentation Plan

- **Automated checks:**
  - `npm run verify` (design tokens, OpenAPI contract unchanged, `images:check`, `next typegen` + `tsc --noEmit`, ESLint including strict `no-style-prop` CSP rules, Vitest unit tests including queue/grouping/rect-capture logic for `bag-drop`).
  - Playwright e2e coverage (desktop `1440px` and mobile `390px`):
    - Product page & homepage add-to-cart triggers overlay, zero CSP console errors, zero axe WCAG 2.2 AA violations.
    - Rapid consecutive adds keep one bag open and increment cleanly; bundle add triggers a single grouped drop.
    - `Buy now`, `/cart` steppers, and `CartPanel` steppers do **not** trigger the bag overlay.
    - `prefers-reduced-motion: reduce` shows the opacity-only confirmation pill with no flying animation.
    - Existing storefront tests continue passing with `.filter({ visible: true })`.
- **Docs updated in the same PR (per `AGENTS.md`):**
  - `docs/DECISION-LOG.md` — add **DR-208**.
  - `docs/PROGRESS.md` — add dated entry.
  - `docs/TEST-EVIDENCE.md` — record commit, commands run, results, and anything not run (such as real-phone visual feel check).
