# Branded BeautyBOX Shopping-Bag Drop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show a photorealistic Deep Plum **BeautyBOX** boutique shopping bag whenever a shopper adds an item on the storefront, drop the product card behind the bag's front wall, and glide the bag to the header Cart button.

**Architecture:** Produce two pixel-aligned transparent WebP layers (`src/design/bag/bag-back.webp` and `bag-front.webp`) that sandwich a clipped flying product thumbnail inside a single `BagDropOverlay` mounted once in `ShopLayout` (`src/app/(shop)/layout.tsx`). Storefront add-to-cart callers emit a typed `bb:bag-drop` CustomEvent via `src/lib/bag-drop.ts` only after `CartProvider.setLine` confirms the add; `BagDropOverlay` drives all dynamic coordinates and curves with native Web Animations API (`element.animate()`), requiring zero inline JSX `style` attributes and zero new npm packages.

**Tech Stack:** Next.js 16.4.6, React 19, TypeScript 6, CSS Modules, native Web Animations API (`element.animate`), `sharp` (dev asset verification/processing), Vitest (unit), Playwright + `@axe-core/playwright` (e2e).

**Spec:** `docs/superpowers/specs/2026-12-26-branded-bag-drop-design.md`

## Global Constraints

- **Strict CSP (`DR-039`):** Production enforces `style-src 'self' 'nonce-...'` and ESLint forbids `style` JSX props (`react/forbid-dom-props`, `react/forbid-component-props`). Zero inline `style` attributes in JSX or server HTML; dynamic positions/transforms run strictly through `element.animate()` and CSS Module classes.
- **Zero new runtime npm dependencies:** No `motion`, `framer-motion`, `gsap`, or `three`.
- **Brand spelling & palette (`DR-068`, `tokens.css`):** Exact spelling `BeautyBOX` (`Beauty` `#F7F2EC`, `BOX` `#E2614E`), Deep Plum body `#3D0F25`, Warm Cream lining `#FCF6F1`, Coral handles `#E2614E`, no `KIGALI` subtext; ease-out curve `cubic-bezier(0.23, 1, 0.32, 1)`.
- **Asset placement:** Static bag WebP assets live in `src/design/bag/` (not `public/images/editorial` or `public/images/marketplace`) so `npm run images:check` remains unchanged.
- **No schema, migration, or API contract changes:** `npm run contract:check` must stay clean (`v1.2.22`).
- **Accessibility & reduced motion:** `BagDropOverlay` is decorative (`aria-hidden="true"`, non-focusable, `pointer-events: none`); `CartProvider.announce()` remains the sole screen-reader announcement; `@media (prefers-reduced-motion: reduce)` shows an opacity-only bottom confirmation pill (~900ms) with zero flying transforms.
- **Playwright visibility rule (`AGENTS.md`):** Browser assertions use `.filter({ visible: true })`.
- **Commit author (`AGENTS.md`):** Every commit uses author `Joshuahobby <gashua02@gmail.com>` with no AI or co-author trailers.

## Review Focus

1. **Rapid double-tap during bag fly-out:** Adding a second item while the bag is mid-exit toward the header must cancel the exit animation immediately, restore resting position, accumulate the floating badge (`+1` → `+2`), and drop the second card into the same open bag without getting stuck invisible (pinned in Task 3 unit test & Task 5 e2e).
2. **Detached or off-screen origin rect after slow `setLine`:** Modals (`QuickLook`) or shade pickers close right after `setLine`, or a user scrolls away while the request is in flight; `originRect` must be captured *before* `await setLine`, and `0×0` or off-viewport rects must fall back cleanly to upper-center above the bag mouth rather than flying from `(0, 0)` (pinned in Task 2 unit test & Task 4 caller wiring).
3. **Slow/failed bag WebP decode or missing product photo:** If `bag-back.webp`/`bag-front.webp` cannot decode within `200ms` (or fails to load), the overlay must degrade to the calm confirmation pill instead of showing an empty broken bag; if `imageUrl` is `null`, the dropping card must render the BeautyBOX fallback card with no broken `<img>` (pinned in Task 3 unit test).
4. **Full-screen mobile `NezaChat` occlusion & sticky mobile PDP bottom bar:** When `NezaChat` (`z-index: 51`) covers the header `CartButton` (`z-index: 30`) at `<= 650px`, the overlay (`z-index: 55`) must detect occlusion via `document.elementsFromPoint` and fly to the top-right viewport fallback; when `[data-sticky-bottom]` is visible on a mobile PDP, the bag must lift its resting offset to `84px` above the bottom (pinned in Task 3 unit test & Task 5 e2e).
5. **Mid-animation route change or Cart drawer opening:** Navigating to `/cart` or `/checkout` mid-drop must immediately cancel all WAAPI animations and unmount/reset the overlay on `usePathname()` change; opening `CartPanel` (`z-index: 60`) must cleanly layer above any active bag (`z-index: 55`) (pinned in Task 3 unit test & Task 5 e2e).

---

## File Map

| File | Action | Responsibility |
|---|---|---|
| `src/design/bag/bag-back.webp` | Create | Studio-lit 3/4 rear layer (cream lining, rear coral handle, ambient floor shadow, transparent exterior, `640×640`) |
| `src/design/bag/bag-front.webp` | Create | Studio-lit 3/4 front layer (matte deep plum body/gusset, exact reversed `BeautyBOX` lockup, eyelets, front coral handle, transparent above lip, `640×640`) |
| `src/design/bag/geometry.ts` | Create | Exported image imports + verified pixel dimensions and mouth/interior anchor ratios matched to the artwork |
| `src/lib/bag-drop.ts` | Create | Typed `BagDropPayload`/`BagDropItem` contract, `bb:bag-drop`/`bb:bag-arrived` event helpers, viewport rect capture, payload normalization, and pure WAAPI keyframe calculators |
| `src/components/cart/BagDropOverlay.tsx` | Create | Global storefront overlay managing lazy asset preloading, 200ms decode guard, rapid-tap/bundle queueing, WAAPI 3-layer drop & fly-to-cart, occlusion/sticky-bar detection, route cleanup, and reduced-motion pill |
| `src/components/cart/BagDropOverlay.module.css` | Create | Strict-CSP styling (`z-index: 55`, `pointer-events: none`, 3-layer sandwich + mouth `clip-path`, rounded product card, `+N` pill, mobile PDP offset, reduced-motion confirmation pill) |
| `src/components/layout/HeaderClient.tsx` | Modify | Add `data-bag-drop-target="cart"` to `CartButton` and subscribe to `bb:bag-arrived` for a 220ms arrival scale pulse |
| `src/components/layout/Layout.module.css` | Modify | Add `.cartPulse` class for `CartButton` arrival pulse (gated by `prefers-reduced-motion`) |
| `src/app/(shop)/layout.tsx` | Modify | Mount `<BagDropOverlay />` once inside `<CartProvider>` |
| `src/app/(shop)/home/cart.ts` | Modify | Extend `useCartAdd` with optional bag-drop metadata; group multi-item `add()` into one emit after full success (skip on error); emit from `set()` only when quantity increases |
| `src/app/(shop)/home/ProductTile.tsx` | Modify | Pass product image & card `<img>` origin on single add, shade-picker add, and inline `+` stepper (never `-`) |
| `src/app/(shop)/home/QuickLook.tsx` | Modify | Capture `.lookPhoto` rect and photo before `await add(...)` and modal close |
| `src/app/(shop)/home/Hero.tsx` | Modify | Pass `pow.img` and thumbnail element on `PowTile` add |
| `src/app/(shop)/home/Gifts.tsx` | Modify | Pass item images & origin container on `Boxes`, `Builder`, and `Guides` ("Add the full look") |
| `src/app/(shop)/home/Sections.tsx` | Modify | Pass item images & origin container on `Bundles` and `Braids` |
| `src/components/commerce/QuickAdd.tsx` | Modify | Accept optional `imageUrl?: string | null`; capture closest card `<img>` or button rect before `setLine` and emit on success |
| `src/components/commerce/ProductCard.tsx` | Modify | Pass `imageUrl={image?.url ?? null}` to `<QuickAdd />` |
| `src/components/neza/NezaChat.tsx` | Modify | Pass `imageUrl={p.imageUrl ?? null}` to `<QuickAdd />` |
| `src/components/commerce/ProductGallery.tsx` | Modify | Add `data-pdp-photo="true"` to the active gallery stage frame |
| `src/app/(shop)/products/[slug]/ProductPurchase.tsx` | Modify | Emit bag drop on `add()` using active variant/product image and `[data-pdp-photo]` rect; keep `buyNowExpress()` excluded |
| `tests/unit/bag-assets.test.ts` | Create | Verify `bag-back.webp` & `bag-front.webp` dimensions (`640×640`), alpha channel, combined size budget (`<= 80 KB`), and `geometry.ts` bounds |
| `tests/unit/bag-drop.test.ts` | Create | Unit tests for `src/lib/bag-drop.ts` normalization, rect capture, viewport fallback, keyframe math, and event bus |
| `tests/unit/bag-drop-overlay.test.ts` | Create | Unit tests for overlay queue state transitions (rapid-tap during fly-out, decode fallback, occlusion fallback, route reset) |
| `tests/unit/bag-drop-callers.test.ts` | Create | Unit tests for `useCartAdd` grouped bundle emit, partial-failure suppression, and increase-only `set()` |
| `tests/e2e/bag-drop.spec.ts` | Create | Playwright checks on desktop (`1440px`) and mobile (`390px`) for PDP/homepage/bundle/rapid-tap/reduced-motion/exclusions/CSP/axe |
| `docs/DECISION-LOG.md`, `docs/PROGRESS.md`, `docs/TEST-EVIDENCE.md`, `AGENTS.md` | Modify | Record `DR-208`, dated progress entry, test evidence, and bump next free DR to `DR-209` |

---

### Task 1: Produce 2-Layer Photographic Deep Plum BeautyBOX Bag Assets & Founder Sign-Off

**Files:**
- Create: `src/design/bag/bag-back.webp`
- Create: `src/design/bag/bag-front.webp`
- Create: `src/design/bag/geometry.ts`
- Test: `tests/unit/bag-assets.test.ts`

**Interfaces:**
- Consumes: Official brand lockup paths from `src/design/brand/BeautyBox_Platform_Hub_Lockup.svg` and `src/components/layout/Wordmark.tsx` (exact `BeautyBOX` spelling, DR-068).
- Produces:
  - `src/design/bag/bag-back.webp` (`640×640`, RGBA WebP)
  - `src/design/bag/bag-front.webp` (`640×640`, RGBA WebP)
  - `export const BAG_ASSETS: { back: StaticImageData; front: StaticImageData; width: 640; height: 640; mouthCenterXRatio: number; mouthTopYRatio: number; interiorBottomYRatio: number; clipPolygon: string }` in `src/design/bag/geometry.ts`.

- [ ] **Step 1: Write the failing asset contract test**

Create `tests/unit/bag-assets.test.ts` asserting with `sharp`:
- Both `src/design/bag/bag-back.webp` and `src/design/bag/bag-front.webp` exist.
- Both decode as `format === "webp"`, `width === 640`, `height === 640`, and `hasAlpha === true`.
- Combined byte size is `<= 81_920` bytes (80 KB budget; target ~40–60 KB).
- `BAG_ASSETS.mouthCenterXRatio`, `mouthTopYRatio`, `interiorBottomYRatio` are in `(0, 1)` with `mouthTopYRatio < interiorBottomYRatio`, and `BAG_ASSETS.clipPolygon` is a valid `polygon(...)` string.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run --project unit tests/unit/bag-assets.test.ts`
Expected: FAIL because `src/design/bag/bag-back.webp`, `bag-front.webp`, and `geometry.ts` do not exist yet.

- [ ] **Step 3: Generate studio-lit unbranded Deep Plum bag and split into pixel-aligned layers with official vector BeautyBOX lockup**

1. Use `image-generator` to generate a clean, studio-lit, photorealistic **unbranded** 3/4-angle luxury paper shopping bag on a solid light studio backdrop: wider luxury tote proportions (~1.18:1 front width-to-height), matte deep plum (`#3D0F25`) heavy paper with natural paper grain and soft folded left gusset, warm cream (`#FCF6F1`) interior lining visible inside the open top mouth, braided/grosgrain coral (`#E2614E`) cord handles through subtle dark metallic eyelets with realistic contact shadows, and a soft studio floor shadow beneath the base. Zero text or logo generated by the AI.
2. Process with a one-off Node/`sharp` + SVG compositing script in the conversation scratch folder (do not leave scratch scripts in the repo):
   - Extract clean alpha transparency on the exterior background (`640×640` canvas, centered with comfortable shadow margin).
   - Separate cleanly along the exact front-panel top lip and front handle contour into `src/design/bag/bag-back.webp` (ambient floor shadow + rear handle + cream interior mouth) and `src/design/bag/bag-front.webp` (matte deep plum left gusset + front panel + eyelets + front handle, transparent above the front lip).
   - Composite the exact reversed vector **BeautyBOX** modular-B icon + `BeautyBOX` wordmark (`#F7F2EC` + `#E2614E`, no `KIGALI`) onto `bag-front.webp` with perspective skew matching the front wall plane and subtle matte-paper multiply/highlight blend so it looks printed on real paper.
   - Verify no visual halo, seam gap, or misregistration between back and front layers by inspecting an overlaid composite PNG with a test BeautyBOX product card (`public/images/editorial/lip-hue.webp`) sandwiched between the two layers.
3. Export the exact verified mouth anchor ratios and `clipPolygon` in `src/design/bag/geometry.ts`.

- [ ] **Step 4: Present interactive photographic preview for founder visual sign-off (Milestone 1 gate)**

Render a quick interactive HTML preview (`html_preview` → `html_render`) in the conversation using the real `bag-back.webp`, `bag-front.webp`, and a real BeautyBOX product photo (`lip-hue.webp`) so the founder confirms physical realism before Task 3 finalizes the overlay styling. (If tweaks are requested, iterate on Step 3 until signed off.)

- [ ] **Step 5: Run asset test to verify it passes**

Run: `npx vitest run --project unit tests/unit/bag-assets.test.ts`
Expected: PASS (all assertions green; combined WebP size `<= 80 KB`).

- [ ] **Step 6: Commit**

```bash
git add src/design/bag/bag-back.webp src/design/bag/bag-front.webp src/design/bag/geometry.ts tests/unit/bag-assets.test.ts
git commit --author="Joshuahobby <gashua02@gmail.com>" -m "feat(cart): add 2-layer photographic BeautyBOX boutique bag assets"
```

---

### Task 2: Decoupled Bag-Drop Event Bus & Pure Trajectory Helpers (`src/lib/bag-drop.ts`)

**Files:**
- Create: `src/lib/bag-drop.ts`
- Test: `tests/unit/bag-drop.test.ts`

**Interfaces:**
- Consumes: None (pure browser/math module, SSR-safe when `window` is undefined).
- Produces (exported from `src/lib/bag-drop.ts`):
  - `export type BagDropRect = { left: number; top: number; width: number; height: number }`
  - `export type BagDropItem = { title: string; imageUrl: string | null; originRect?: BagDropRect | null }`
  - `export type BagDropPayload = { items: BagDropItem[]; addedCount: number }`
  - `export const BAG_DROP_EVENT = "bb:bag-drop"`
  - `export const BAG_ARRIVED_EVENT = "bb:bag-arrived"`
  - `export const MAX_BAG_DROP_CARDS = 4`
  - `export const BAG_DROP_EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)"`
  - `export function rectFromElement(el: Element | null | undefined): BagDropRect | null`
  - `export function isRectVisibleInViewport(rect: BagDropRect | null | undefined, viewportWidth: number, viewportHeight: number): boolean`
  - `export function normalizeBagDropPayload(payload: BagDropPayload): BagDropPayload | null`
  - `export function computeProductDropKeyframes(params: { originRect: BagDropRect | null; bagRect: BagDropRect; mouthXRatio: number; mouthYRatio: number; dropDepthPx: number; viewportWidth: number; viewportHeight: number; index: number }): Keyframe[]`
  - `export function computeBagExitKeyframes(params: { bagRect: BagDropRect; targetRect: BagDropRect | null; viewportWidth: number }): Keyframe[]`
  - `export function emitBagDrop(payload: BagDropPayload): void`
  - `export function subscribeBagDrop(handler: (payload: BagDropPayload) => void): () => void`
  - `export function emitBagArrived(): void`
  - `export function subscribeBagArrived(handler: () => void): () => void`

- [ ] **Step 1: Write the failing unit tests**

Create `tests/unit/bag-drop.test.ts` with tests covering:
- `normalizeBagDropPayload` caps `items` at `MAX_BAG_DROP_CARDS` (`4`) while preserving `addedCount` (e.g., 6 items → 4 visual cards, `addedCount: 6`), returns `null` when `addedCount <= 0` or `items.length === 0`.
- `rectFromElement` returns `null` for `null`, `undefined`, or a detached `0×0` rect (`{ left: 0, top: 0, width: 0, height: 0 }`), and snapshots plain numeric fields for a valid rect.
- `isRectVisibleInViewport` returns `false` when a rect is completely above (`top + height <= 0`), below (`top >= vh`), left, or right of the viewport (Review Focus #2).
- `computeProductDropKeyframes` produces 5 compositor-only keyframes (`transform` and `opacity` only—no `left`/`top`/`width`/`height`):
  - With a valid visible `originRect`, frame 0 starts near the `originRect` center offset from the bag mouth, frame 2 peaks above the mouth, and frames 3–4 drop `dropDepthPx` inside the bag cavity at `scale(0.74)` → `opacity: 0`.
  - With `originRect: null` or an off-screen `originRect` (Review Focus #2), frame 0 falls back cleanly to `(0, -110px)` above the bag mouth rather than `(0, 0)` viewport corner.
- `computeBagExitKeyframes` targets `targetRect` center relative to `bagRect` center ending at `scale(0.24)` and `opacity: 0`, and falls back to `(viewportWidth - 28, 24)` when `targetRect` is `null`.
- `emitBagDrop` / `subscribeBagDrop` and `emitBagArrived` / `subscribeBagArrived` deliver payloads and unsubscribe cleanly; calling `emitBagDrop` with invalid payload (`addedCount: 0`) emits nothing.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run --project unit tests/unit/bag-drop.test.ts`
Expected: FAIL with module-not-found for `@/lib/bag-drop`.

- [ ] **Step 3: Implement `src/lib/bag-drop.ts`**

Implement all exported types, constants, and functions cleanly:
- Guard `typeof window === "undefined"` in emit/subscribe helpers for SSR safety.
- Use slight alternating arc spread (`index`) when staggering 2–4 bundle items so cards don't overlap identically.
- Ensure every keyframe uses only `transform` and `opacity` strings.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run --project unit tests/unit/bag-drop.test.ts`
Expected: PASS (all unit tests green).

- [ ] **Step 5: Commit**

```bash
git add src/lib/bag-drop.ts tests/unit/bag-drop.test.ts
git commit --author="Joshuahobby <gashua02@gmail.com>" -m "feat(cart): add bag-drop event bus and WAAPI trajectory helpers"
```

---

### Task 3: Global `BagDropOverlay`, Header Cart Pulse, and `ShopLayout` Integration

**Files:**
- Create: `src/components/cart/BagDropOverlay.tsx`
- Create: `src/components/cart/BagDropOverlay.module.css`
- Create: `src/components/cart/bag-drop-state.ts` (pure queue/session reducer & DOM probe helpers for occlusion/sticky-bar so state logic is unit-testable without full browser WAAPI)
- Modify: `src/components/layout/HeaderClient.tsx:108-165`
- Modify: `src/components/layout/Layout.module.css`
- Modify: `src/app/(shop)/layout.tsx:1-101`
- Test: `tests/unit/bag-drop-overlay.test.ts`

**Interfaces:**
- Consumes:
  - `BAG_ASSETS` from `src/design/bag/geometry.ts` (Task 1)
  - `subscribeBagDrop`, `emitBagArrived`, `subscribeBagArrived`, `computeProductDropKeyframes`, `computeBagExitKeyframes`, `rectFromElement`, `BAG_DROP_EASE_OUT` from `src/lib/bag-drop.ts` (Task 2)
  - `prefersReducedMotion` from `src/lib/view-transition.ts`
- Produces:
  - `export function BagDropOverlay(): React.ReactNode` (mounted once inside `<CartProvider>` in `src/app/(shop)/layout.tsx`)
  - `data-bag-drop-target="cart"` on `CartButton` in `src/components/layout/HeaderClient.tsx`
  - `data-bag-drop-overlay="active" | "reduced"` attribute on the rendered overlay root (for reliable Playwright assertions without relying on CSS class hashes)

- [ ] **Step 1: Write the failing unit tests for overlay state, occlusion, decode fallback, and route cleanup**

Create `tests/unit/bag-drop-overlay.test.ts` testing `src/components/cart/bag-drop-state.ts`:
- **Rapid double-tap during fly-out (Review Focus #1):** Dispatching a second `BagDropPayload` while `phase === "exiting"` transitions back to `phase === "open"`, increments `sessionAddedCount` (`1 + 1 = 2`), appends new dropping cards with unique keys, and bumps `exitGeneration` so stale exit timers are ignored.
- **Route navigation reset (Review Focus #5):** Dispatching `reset` returns `phase === "idle"`, `cards: []`, `sessionAddedCount: 0`.
- **Decode timeout fallback (Review Focus #3):** `awaitBagAssetsReady(decodeFns, 200)` resolves `true` when both decode promises resolve within 200ms, and resolves `false` (triggering the calm confirmation pill fallback) if either rejects or exceeds 200ms.
- **Occlusion probe (Review Focus #4):** `resolveCartTargetRect(targetEl, elementsFromPointFn)` returns `null` (triggering top-right viewport fallback) when the element at `targetEl`'s center is inside a `[role="dialog"]` that does not contain `targetEl` (e.g. mobile full-screen `NezaChat`), and returns `rectFromElement(targetEl)` when unoccluded.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run --project unit tests/unit/bag-drop-overlay.test.ts`
Expected: FAIL because `src/components/cart/bag-drop-state.ts` does not exist yet.

- [ ] **Step 3: Implement `bag-drop-state.ts`, `BagDropOverlay.module.css`, and `BagDropOverlay.tsx`**

1. Create `src/components/cart/bag-drop-state.ts` with the pure queue reducer (`bagDropReducer`), `awaitBagAssetsReady(urls, timeoutMs = 200)`, `resolveCartTargetRect()`, and `hasVisibleStickyBottomBar()` (`Boolean(document.querySelector('[data-sticky-bottom]'))`).
2. Create `src/components/cart/BagDropOverlay.module.css`:
   - `.root`: `position: fixed; inset: 0; z-index: 55; pointer-events: none; overflow: hidden;`
   - `.bagAnchor`: bottom-center resting slot (`bottom: 24px` desktop, `bottom: max(20px, env(safe-area-inset-bottom) + 12px)` mobile, width `176px` desktop / `144px` mobile, aspect-ratio `1 / 1`); `.bagAnchorLift` modifier adds `bottom: max(84px, env(safe-area-inset-bottom) + 72px)` when `[data-sticky-bottom]` is present.
   - 3-layer sandwich inside `.bagStage`: `.layerBack` (`z-index: 1`), `.itemMask` (`z-index: 2`, `clip-path` matching `BAG_ASSETS.clipPolygon` copied as static CSS), `.layerFront` (`z-index: 3`), `.badge` (`z-index: 4`, `+N` pill).
   - `.dropCard`: `64×64px` desktop / `56×56px` mobile, `border-radius: 10px`, `2px solid #FFFFFF`, soft elevation shadow, `object-fit: cover`; `.fallbackCard` styled in warm cream `#FCF6F1` with plum modular-B / package icon when `imageUrl === null` (Review Focus #3).
   - `.reducedPill`: calm bottom-center confirmation pill (`#3D0F25` surface, `#FCF6F1` text, `Added to BeautyBOX bag`) animated with opacity-only fade (~900ms).
3. Create `src/components/cart/BagDropOverlay.tsx`:
   - Zero JSX `style` attributes anywhere (ESLint `react/forbid-dom-props` clean).
   - Decorative only: `aria-hidden="true"`, no focusable children, `pointer-events: none`.
   - Lazy preload `BAG_ASSETS.back.src` and `BAG_ASSETS.front.src` on browser idle (`requestIdleCallback` with `1200ms` `setTimeout` fallback) after mount so LCP is untouched.
   - Subscribe to `subscribeBagDrop`. On payload:
     - If `prefersReducedMotion()` OR `!(await awaitBagAssetsReady(...))`: render the calm `.reducedPill` (`opacity: 0 → 1 → 0`, `900ms`) and emit `emitBagArrived()`.
     - Otherwise:
       - If already open/exiting, cancel any active bag exit animation immediately and keep/restore the bag at resting transform (`scale(1)`), bumping `sessionAddedCount`.
       - Else run bag entrance (`translateY(24px) scale(0.92) opacity: 0` → `translateY(0) scale(1) opacity: 1`, `220ms`, `BAG_DROP_EASE_OUT`).
       - For each card in `payload.items`, stagger `index * 110ms` and run `cardEl.animate(computeProductDropKeyframes(...), { duration: 520, easing: BAG_DROP_EASE_OUT })` starting `60ms` into entrance.
       - At catch (`460ms + lastStagger`), run subtle bag catch settle (`scale(1.04, 0.955) translateY(3px)` → `scale(0.99, 1.01) translateY(-2px)` → `scale(1)`, `240ms`) and float the `+N` pill upward (`540ms`).
       - After hold (`~180ms` post-settle), run `bagEl.animate(computeBagExitKeyframes(...), { duration: 360, easing: BAG_DROP_EASE_OUT, fill: "forwards" })` toward `resolveCartTargetRect(document.querySelector('[data-bag-drop-target="cart"]'))`, emit `emitBagArrived()` near arrival (`240ms` into exit), and return to `idle` on completion (guarding with `exitGeneration` so rapid adds cancel cleanly).
   - Watch `usePathname()`; on change, cancel all active WAAPI animations via `.getAnimations().forEach(a => a.cancel())` and dispatch `reset`.

- [ ] **Step 4: Wire `HeaderClient.tsx` pulse and mount `<BagDropOverlay />` in `ShopLayout`**

1. In `src/components/layout/HeaderClient.tsx` (`CartButton`):
   - Add `data-bag-drop-target="cart"` on the cart `<button>`.
   - Subscribe to `subscribeBagArrived` in a `useEffect`; toggle a brief `pulsing` boolean for `240ms` applying `styles.cartPulse` (skipped when `prefersReducedMotion()`).
2. In `src/components/layout/Layout.module.css`:
   - Add `.cartPulse` using a short `220ms` transform-only keyframe (`scale(1)` → `scale(1.09)` → `scale(1)`) inside `@media (prefers-reduced-motion: no-preference)`.
3. In `src/app/(shop)/layout.tsx`:
   - Import and render `<BagDropOverlay />` once directly inside `<CartProvider>` alongside the storefront shell.

- [ ] **Step 5: Run unit tests, typecheck, and lint**

Run: `npx vitest run --project unit tests/unit/bag-drop-overlay.test.ts; npm run typecheck; npm run lint`
Expected: PASS (0 TS errors, 0 ESLint errors including zero `react/forbid-dom-props` violations).

- [ ] **Step 6: Commit**

```bash
git add src/components/cart/bag-drop-state.ts src/components/cart/BagDropOverlay.tsx src/components/cart/BagDropOverlay.module.css src/components/layout/HeaderClient.tsx src/components/layout/Layout.module.css src/app/(shop)/layout.tsx tests/unit/bag-drop-overlay.test.ts
git commit --author="Joshuahobby <gashua02@gmail.com>" -m "feat(cart): add CSP-safe BagDropOverlay and header cart pulse"
```

---

### Task 4: Wire All Storefront Add-to-Cart Callers (and Keep Exclusions Clean)

**Files:**
- Modify: `src/app/(shop)/home/cart.ts:1-59`
- Modify: `src/app/(shop)/home/ProductTile.tsx:85-345`
- Modify: `src/app/(shop)/home/QuickLook.tsx:35-145`
- Modify: `src/app/(shop)/home/Hero.tsx:205-260`
- Modify: `src/app/(shop)/home/Gifts.tsx:85-135, 315-345, 405-430`
- Modify: `src/app/(shop)/home/Sections.tsx:20-85, 210-290`
- Modify: `src/components/commerce/QuickAdd.tsx:1-60`
- Modify: `src/components/commerce/ProductCard.tsx:75-90`
- Modify: `src/components/neza/NezaChat.tsx:205-215`
- Modify: `src/components/commerce/ProductGallery.tsx:55-75`
- Modify: `src/app/(shop)/products/[slug]/ProductPurchase.tsx:205-245`
- Test: `tests/unit/bag-drop-callers.test.ts`

**Interfaces:**
- Consumes: `emitBagDrop`, `rectFromElement`, `BagDropItem` from `src/lib/bag-drop.ts` (Task 2).
- Produces:
  - Extended `useCartAdd()` in `src/app/(shop)/home/cart.ts`:
    - `add(variantIds: string[], label: string, dropItems?: BagDropItem[]): Promise<boolean>` — emits ONE grouped `emitBagDrop({ items: dropItems, addedCount: variantIds.length })` only after every `setLine` in the loop succeeds; emits nothing on partial or full failure.
    - `set(variantId: string, quantity: number, label: string, dropItem?: BagDropItem): Promise<void>` — computes `delta = quantity - previousQty`; emits `emitBagDrop({ items: [dropItem], addedCount: delta })` ONLY when `delta > 0` and `setLine` succeeds (never on `-` decrements or errors).
  - Extended `<QuickAdd variantId={string} title={string} imageUrl?: string | null />` in `src/components/commerce/QuickAdd.tsx`.
  - `data-pdp-photo="true"` on the active gallery `.frame` in `src/components/commerce/ProductGallery.tsx`.

- [ ] **Step 1: Write the failing unit tests for grouped bundle emit and increase-only guard**

Create `tests/unit/bag-drop-callers.test.ts` testing a pure helper extracted or exported from `src/app/(shop)/home/cart.ts` (`runGroupedCartAdd` / `computeAddedDelta`):
- Adding 3 bundle items emits `emitBagDrop` **once** with `addedCount: 3` and all 3 `BagDropItem` entries (never 3 separate emits).
- If item 2 of a 3-item bundle throws an error, `emitBagDrop` is called **0 times** (partial failure skips animation so the error stays focused).
- `set()` from `qty 1 → 2` emits `addedCount: 1`; `set()` from `qty 2 → 1` or `1 → 0` emits **0 times**.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run --project unit tests/unit/bag-drop-callers.test.ts`
Expected: FAIL because helper/extension does not exist yet.

- [ ] **Step 3: Implement `useCartAdd` grouping and wire every storefront caller**

1. **`src/app/(shop)/home/cart.ts`:** Update `add()` and `set()` with optional `BagDropItem[]` / `BagDropItem` support; snapshot `originRect` before `await setLine(...)`, emit once after loop completes, and never emit on error or decrement.
2. **`src/app/(shop)/home/ProductTile.tsx`:** Hold a ref to the tile `<article>` / `<img>`; pass `{ title: item.name, imageUrl: item.img ?? null, originRect: rectFromElement(imgRef.current) }` into `add(...)` (single add and shade-picker add) and into the inline `+` stepper `set(single.id, q + 1, ...)` (leave `−` untouched).
3. **`src/app/(shop)/home/QuickLook.tsx`:** Hold a ref to `.lookPhoto`; snapshot `originRect` **before** `await add(...)` (since `QuickLook` closes immediately on success — Review Focus #2).
4. **`src/app/(shop)/home/Hero.tsx`:** Hold a ref to `.promoImg` in `PowTile` and pass `{ title: pow.name, imageUrl: pow.img ?? null, originRect }`.
5. **`src/app/(shop)/home/Gifts.tsx`:**
   - `Boxes`: snapshot the `.boxCard` `<img>` rect before `await add(variantIds(list), b.name, list.map(...))`.
   - `Builder`: snapshot `#mk-build-box` rect before `await add(variantIds(inBox), "Your BeautyBOX", inBox.map(...))`.
   - `Guides` ("Add the full look"): snapshot the clicked button / `#mk-guide-panel` rect before `await add(variantIds(list), g.label, list.map(...))`.
6. **`src/app/(shop)/home/Sections.tsx`:**
   - `Bundles`: snapshot each bundle `.bundleThumbs` image rect (or card container rect) before `await add(ids, b.name + " bundle", list.map(...))`.
   - `Braids`: snapshot `.braidPort img` rect before `await add([variant.id], ..., [{ title: hair.name, imageUrl: hair.img ?? "/images/marketplace/portrait-braids.webp", originRect }])`.
7. **`src/components/commerce/QuickAdd.tsx`, `ProductCard.tsx`, `NezaChat.tsx`:**
   - Add optional `imageUrl?: string | null` prop to `QuickAdd`.
   - Before `await setLine(variantId, current + 1)`, locate the closest `article, li` container's `img` (falling back to the button itself) and snapshot `originRect = rectFromElement(...)`; emit `emitBagDrop({ items: [{ title, imageUrl: imageUrl ?? null, originRect }], addedCount: 1 })` on success.
   - Pass `imageUrl={image?.url ?? null}` from `ProductCard.tsx` and `imageUrl={p.imageUrl ?? null}` from `NezaChat.tsx`.
8. **`src/components/commerce/ProductGallery.tsx` & `src/app/(shop)/products/[slug]/ProductPurchase.tsx`:**
   - Add `data-pdp-photo="true"` to `.frame` in `ProductGallery.tsx`.
   - In `ProductPurchase.tsx` `add()`, before `await setLine(variant.id, inCart + quantity)`, compute `photoUrl = variant.imageUrl ?? productImage(product)?.url ?? null` and `originRect = rectFromElement(document.querySelector('[data-pdp-photo="true"]'))`; emit `emitBagDrop({ items: [{ title: product.title, imageUrl: photoUrl, originRect }], addedCount: quantity })` after `setLine` resolves.
   - Verify `buyNowExpress()`, `CartView.tsx`, `CartPanel.tsx`, and `Reorder.tsx` remain untouched (never emit `bb:bag-drop`).

- [ ] **Step 4: Run unit tests, typecheck, and lint**

Run: `npx vitest run --project unit tests/unit/bag-drop-callers.test.ts; npm run verify`
Expected: PASS (0 tsc errors, 0 ESLint errors/warnings, all unit tests pass, tokens/contract/images checks pass).

- [ ] **Step 5: Commit**

```bash
git add src/app/(shop)/home/cart.ts src/app/(shop)/home/ProductTile.tsx src/app/(shop)/home/QuickLook.tsx src/app/(shop)/home/Hero.tsx src/app/(shop)/home/Gifts.tsx src/app/(shop)/home/Sections.tsx src/components/commerce/QuickAdd.tsx src/components/commerce/ProductCard.tsx src/components/neza/NezaChat.tsx src/components/commerce/ProductGallery.tsx src/app/(shop)/products/[slug]/ProductPurchase.tsx tests/unit/bag-drop-callers.test.ts
git commit --author="Joshuahobby <gashua02@gmail.com>" -m "feat(cart): trigger BeautyBOX bag drop across storefront add flows"
```

---

### Task 5: End-to-End Verification (Playwright, CSP, Mobile, Reduced Motion) & Project Documentation

**Files:**
- Create: `tests/e2e/bag-drop.spec.ts`
- Modify: `docs/DECISION-LOG.md` (add `DR-208`)
- Modify: `docs/PROGRESS.md` (add dated entry under top/current status)
- Modify: `docs/TEST-EVIDENCE.md` (add dated verification log with commit SHA, commands, results, and what was not run)
- Modify: `AGENTS.md` (update next free decision number from `DR-208` to `DR-209`)

**Interfaces:**
- Consumes: `data-bag-drop-overlay="active" | "reduced"` and `data-bag-drop-target="cart"` from Task 3; all wired callers from Task 4; existing Playwright fixtures (`tests/e2e/fixtures.ts`, which automatically fail any test on CSP violations).

- [ ] **Step 1: Write Playwright e2e spec `tests/e2e/bag-drop.spec.ts`**

Using `tests/e2e/fixtures.ts` (strict CSP violation listener) and `.filter({ visible: true })` assertions:
1. **Desktop (`1440×900`) storefront & PDP bag drop:** Adding an item on `/` and on `/products/lip-hue` renders `[data-bag-drop-overlay="active"]` with both `bag-back` and `bag-front` images loaded (`naturalWidth > 0`), remains non-blocking (`pointer-events: none`), settles back to hidden after ~1.5s, increments header cart count, triggers zero CSP errors, and passes `@axe-core/playwright` WCAG 2.1/2.2 A/AA scan.
2. **Rapid consecutive adds & grouped bundle drop:** Clicking Add on two distinct homepage tiles within 400ms keeps one overlay active and increments the floating badge to `+2` (Review Focus #1); clicking `Add bundle` triggers one grouped drop overlay with `+N` (not multiple sequential popups).
3. **Exclusions:** Incrementing `+` inside `CartPanel` and on `/cart` (`CartView`), and clicking `Buy now with MoMo / Airtel` on PDP do **not** render `[data-bag-drop-overlay]`.
4. **Mobile (`390×844`) & route cleanup:** Adding on mobile PDP with `[data-sticky-bottom]` visible lifts the bag above the bar without horizontal overflow; clicking the Cart button / navigating to `/cart` mid-drop clears `[data-bag-drop-overlay]` immediately (Review Focus #4 & #5).
5. **Reduced motion (`reducedMotion: "reduce"`):** Adding an item renders `[data-bag-drop-overlay="reduced"]` (`Added to BeautyBOX bag`) with zero flying card elements.

- [ ] **Step 2: Run full local verification & build**

Run:
```powershell
npm run verify
npx next build
```
If local PostgreSQL is available, also run:
```powershell
npx playwright test tests/e2e/bag-drop.spec.ts tests/e2e/csp.spec.ts tests/e2e/marketplace-homepage.spec.ts tests/e2e/purchase-flow-part-a.spec.ts
```
Expected: `npm run verify` and `npx next build` exit `0`. If local PostgreSQL is unavailable in this Windows environment, note explicitly in `docs/TEST-EVIDENCE.md` that Playwright e2e ran in GitHub Actions CI (never mark skipped checks as passed).

- [ ] **Step 3: Update BeautyBOX documentation (`AGENTS.md` checklist)**

1. `docs/DECISION-LOG.md`: Add **DR-208** (dated `26 December 2026`) recording the branded BeautyBOX boutique shopping-bag add-to-cart experience (Deep Plum Signature 2-layer photographic WebP bag, native WAAPI, truthful post-confirm trigger, exclusions, reduced-motion fallback, zero DB/API changes).
2. `AGENTS.md`: Update `"the next decision is **DR-208**"` → `"the next decision is **DR-209**"`.
3. `docs/PROGRESS.md`: Add a dated entry (`26 December 2026`) summarizing the feature and verification status.
4. `docs/TEST-EVIDENCE.md`: Add a dated entry (`26 December 2026`) with the source commit SHA, exact commands run, results, and what was not run and why (e.g., real iPhone/Android feel-check, plus local e2e if deferred to CI).

- [ ] **Step 4: Re-run `npm run verify` and commit**

Run: `npm run verify`
Expected: PASS (exit `0`).

```bash
git add tests/e2e/bag-drop.spec.ts docs/DECISION-LOG.md docs/PROGRESS.md docs/TEST-EVIDENCE.md AGENTS.md docs/superpowers/specs/2026-12-26-branded-bag-drop-design.md docs/superpowers/plans/2026-12-26-branded-bag-drop.md
git commit --author="Joshuahobby <gashua02@gmail.com>" -m "test(cart): add bag-drop e2e checks and record DR-208 docs"
```
