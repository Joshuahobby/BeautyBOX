# BeautyBOX Phase 2 — Milestone 2c (Vendor Catalogue, Stock, Offers & Same-Shop Bundles, Staff Moderation, Paginated Media Sync & Marketplace Isolation) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Approved pilot sellers list a product in about 60 seconds from a phone (photos resized one by one to 1200px, automatic shop web link and product code, stock they manage themselves), run percentage offers and same-shop bundles with safe-discount guard rails, and staff moderate every third-party listing against the Rwanda FDA criteria in Staff → Moderation — while `marketplaceEnabled = false` keeps every third-party product, photo, offer and bundle out of the storefront, Neza, the CDN and `/media/[...key]`.

**Architecture:** One additive migration adds vendor-managed lots with a tenant guard trigger, a third-party moderation guard trigger on `products`, `seller_id` on `bundles` and `bundle_items` with composite foreign keys that make a mixed-seller bundle impossible, membership attribution on offers and bundles, and `vendor_product_drafts` for tab-eviction-safe composer drafts. Deep vendor modules (`src/modules/vendors/products.ts`, `stock.ts`, `promotions.ts`) take a server-minted `VendorContext` and derive `sellerId` from it only. `src/modules/staff/moderation.ts` owns the review queue and decisions under the existing `catalog.moderate` capability. `MEDIA_PUBLIC_SYNC_BATCH` (job type added in M2a) pages through photos 100 at a time and replaces the unbounded per-photo loops.

**Tech Stack:** Next.js 16.4.6, React 19.3.1, TypeScript 6.0.3, Prisma 7.10.1, PostgreSQL 16/17, `sharp` (server re-encode), Canvas resizer `src/lib/image-resize.ts`, Vitest 4.1.12, Playwright 1.64.1 + `@axe-core/playwright`.

**Spec:** [phase2 design](../specs/2026-12-14-phase2-marketplace-design.md) §1.2 goal 4 (offers guard rails: "> 20% warning with RWF math preview, ≥ 50% confirmation + Step-Up OTP"), §3.2 (resizer: 1200px, never force `capture`), §4.2.2 (`isSellerSellable()` everywhere; durable paginated `MEDIA_PUBLIC_SYNC`; "≤ 15 minutes" removal SLA), §4.3.C (Rwanda FDA criteria, `trustedAutoPublish`, re-moderation on text edits, `InventoryLot.isVendorManaged`, `supplier_id IS NULL`, `Bundle.sellerId`, tenant FKs/triggers), §7.0, §7.1 products and promotions UX, §7.3 (mobile cards below 768px on `/staff/moderation`), §9.3 M2 exit gate, §10; PROGRESS M0 handoff ("Filter blocked third-party variants from staff payment-request and shelf levels pickers").

**Plan family:** [M2a](2026-12-16-phase2-m2a-order-slices-and-jobs.md) → [M2b](2026-12-16-phase2-m2b-vendor-app-pwa-identity.md) → **M2c (this plan)**. M2c needs M2a's `MEDIA_PUBLIC_SYNC_BATCH` job type and M2b's vendor shell, `useDebouncedSave`, `VENDOR_PUSH_EVENTS` and the `œ`/`æ`/`ß` link fix.

**Before you write Next.js code, read:** `node_modules/next/dist/docs/01-app/01-getting-started/15-route-handlers.md`, `01-app/03-api-reference/03-file-conventions/route.md`, `01-app/03-api-reference/03-file-conventions/dynamic-routes.md`, `01-app/01-getting-started/07-mutating-data.md`, `01-app/02-guides/forms.md`, `01-app/01-getting-started/12-images.md` (to confirm `next/image` stays unused).

---

## Global Constraints

- **DR-037:** `20261216200000_phase2_m2c_vendor_catalogue` is additive and must pass the M2b build's checks. Every new `NOT NULL` column on an existing table is filled by a `BEFORE INSERT` trigger so the M2b build's inserts (staff bundles) still succeed. Triggers only refuse rows the M2b build never writes (third-party products, lots and bundles).
- **Isolation is the release gate:** with `marketplaceEnabled = false`, a third-party product that is approved, published, photographed and stocked must be absent from every shopper surface and every CDN copy. Each isolation test has a positive control (same fixture with the flag set to `true` directly in the test database) so it cannot pass vacuously. `updateSettings` keeps refusing to turn the flag on (CC-50).
- **Tenant isolation:** every `/api/v1/vendor/**` handler calls `requireEligibleVendorContext()` and takes `sellerId` from `ctx.sellerId` only; payloads with `sellerId`, `moderationState`, `trustedAutoPublish`, `isVendorManaged` or `supplierId` are rejected (`422`, `z.strictObject`).
- **No business or legal content decided here.** The FDA checklist is the spec text verbatim, held in one founder-owned constant; categories that need a label photo, the typical review wait, product-decision e-mail copy and the photo limit are constants listed as founder questions.
- **Mobile and copy rules (spec §7.0):** no inline `style`, no `next/image`, ≥ 44px controls, 320–1920px with no overflow, `overscroll-behavior-y: contain` on the composer, banned words never shown ("Product code (automatic)", "Shop web link", "10% fee"), `formatRwf` with tabular numbers, Africa/Kigali dates, `accept="image/*"` with "Take photo" and "Choose from phone" (never `capture` forced). Playwright locators use `.filter({ visible: true })`.
- **Synthetic data only** in every test and seed. Never touch hosted databases, storage or providers.
- **Numbering:** DR-164 to DR-168; contract change **CC-52** (version `1.2.16`). Commits as Joshuahobby only, no attribution trailers.
- **Founder decisions, 16 December 2026 (record in DR-165 and DR-167):**
  - **Moderation wait:** the seller app promises review "within 1 working day" (`MODERATION_TYPICAL_WAIT`), not the spec's "typically < 2 hours".
  - **Trusted Vendor:** an ADMIN may mark a pilot seller Trusted from the start, including at approval time. Only ADMIN can set `trustedAutoPublish`; it is audited. A Trusted seller's submissions are approved by the system with an audit row.
  - **Defaults chosen by engineering:** at most 5 photos per product (`MAX_PRODUCT_PHOTOS = 5`); the ingredient/expiry/batch label photo is needed in every category (`LABEL_PHOTO_CATEGORY_SLUGS = "ALL"`); staff offers and bundles refuse third-party products, because the seller owns their prices; seller-created records are real data (`VERIFIED`), reviewed through moderation.
  - **Still to be reviewed:** the FDA checklist wording (spec text verbatim) and the product-decision e-mail copy go to the founder and legal review before an external pilot.

---

## Review Focus

1. **Marketplace off means invisible everywhere (`Task 8`):** with `marketplaceEnabled = false`, an approved, published third-party product with an approved photo and vendor stock is absent from `listProducts`, `listCategories` counts, the product page (404), cart add (refused), live offers, live bundles, Neza product search, `shelfLevels()`, the staff new-order picker, and `/media/<key>` for an anonymous request (404); the storage adapter's `publish` is never called for its photo and `unpublish` is called if a public copy existed. The positive control flips each assertion.
2. **A bundle can never mix sellers, and a lot can never cross tenants (`Task 1`):** raw SQL as the runtime role cannot insert a `bundle_items` row whose product belongs to another seller (`23503`), cannot insert a third-party lot with a `supplier_id` (`23514`/trigger error), cannot insert a lot whose variant's product seller differs from its location's seller, and cannot publish a third-party product whose moderation is not `APPROVED`.
3. **Cross-tenant IDOR on every new vendor route (`Task 9`):** vendor B gets `404` for vendor A's product, draft, photo upload, stock change, offer and bundle — by path, query and body — and cannot read A's unpublished photo through `/media/<key>`; nothing of A's changes.
4. **Moderation rules hold (`Task 4`, `Task 3`):** a non-trusted seller's title, description, brand or category edit on an approved product returns it to `PENDING_REVIEW` and unpublishes it, while price and stock edits stay live; a trusted seller's submission is `APPROVED` with an audit row naming the system decision; only roles with `catalog.moderate` can decide; `trustedAutoPublish` cannot be changed by a seller or by a role without `vendors.configureCommercial`.
5. **Discount guard rails and stock floor are server-side (`Task 6`, `Task 5`):** a vendor offer above 20% without `previewConfirmed: true` is `422`; at or above 50% it needs a valid Step-Up code bound to that exact payload (a code for 50% does not authorise 60%); a stock decrease below `reserved + committed` is refused with `STOCK_CHANGED`, and every accepted change writes one `InventoryMovement` with `actorType = VENDOR` and the member's id. The paginated sync removes 1,000 photos of a suspended seller in ≤ 10 job runs (`Task 7`).

---

## File Structure

| File | Responsibility | Task |
| --- | --- | --- |
| `prisma/schema.prisma`, `prisma/migrations/20261216200000_phase2_m2c_vendor_catalogue/migration.sql` | Vendor-managed lots, tenant and moderation triggers, bundle seller FKs, attribution columns, `vendor_product_drafts` | 1 |
| `tests/integration/phase2-m2c-schema.test.ts` | DB-level tenant and moderation guarantees | 1 |
| `src/lib/vendor-product-form.ts`, `src/lib/image-resize.ts` | Auto link and product code, net-earnings preview, 1200px option | 2 |
| `src/modules/vendors/products.ts`, `src/modules/media/uploads.ts`, `src/server/http/vendor-schemas.ts`, `src/app/api/v1/vendor/products/**`, `src/app/api/v1/vendor/media/**`, `src/app/media/[...key]/route.ts` | Drafts, submit, edits, product photos, owner preview | 2, 3 |
| `src/components/vendor/ProductComposer.tsx`, `PhotoPicker.tsx`, `StockStepper.tsx`, `src/app/vendor/(workspace)/products/**` | Composer, photo list, stock stepper, product list and edit pages | 3, 5 |
| `src/modules/staff/moderation.ts`, `src/modules/catalog/admin.ts`, `src/modules/vendors/notifications.ts`, `src/app/api/v1/staff/moderation/**`, `src/app/staff/(workspace)/moderation/**`, `src/components/staff/StaffShell.tsx` | Queue, decisions, publication guard, trusted auto-publish, Staff → Moderation | 4 |
| `src/modules/vendors/stock.ts`, `src/modules/inventory/stock.ts` | Vendor stock commands with the floor | 5 |
| `src/modules/vendors/promotions.ts`, `src/modules/catalog/offers.ts`, `src/modules/catalog/bundles.ts`, `src/app/api/v1/vendor/promotions/**`, `src/app/vendor/(workspace)/promotions/**` | Vendor offers and bundles, guard rails, staff-side seller checks | 6 |
| `src/modules/media/publication.ts`, `src/modules/settings/admin.ts`, `src/modules/staff/vendors.ts`, `src/modules/jobs/worker.ts`, `src/modules/jobs/deferred.ts` | `MEDIA_PUBLIC_SYNC_BATCH` handler and callers | 7 |
| `src/modules/staff/overview.ts`, `src/app/staff/(workspace)/orders/page.tsx`, `tests/integration/phase2-m2c-isolation.test.ts` | Picker filters; isolation suite | 8 |
| `tests/integration/phase2-m2c-idor.test.ts`, `tests/e2e/phase2-m2c-catalogue.spec.ts` | IDOR suite; composer, moderation and promotions browser tests | 9 |
| `src/modules/staff/vendors.ts`, `src/app/staff/(workspace)/vendors/**`, `src/modules/shared/sensitive-text.ts`, `src/modules/media/uploads.ts` | Deferred M1 minors touching these files | 9 |
| `scripts/contract/build-contract.mjs`, `docs/**`, `AGENTS.md` | CC-52, DR-164–DR-168, runbook, evidence, P2-G2 | 10 |

---

### Task 1: Migration — tenant guards, bundle sellers, drafts

**Files:** Modify `prisma/schema.prisma`; create `prisma/migrations/20261216200000_phase2_m2c_vendor_catalogue/migration.sql`, `tests/integration/phase2-m2c-schema.test.ts`.

**Interfaces:**
- Consumes: `inventory_lots` (`variant_id`, `location_id`, `supplier_id`, `ownership`; CHECK `lots_supplier_matches_ownership` in `prisma/sql/0001_invariants.sql`), `dispatch_locations.seller_id`, `products.seller_id`, `bundles`, `bundle_items`, `offers`, `seller_memberships`, trigger hardening pattern (`SET search_path = ''`).
- Produces:
  - `InventoryLot.isVendorManaged Boolean @default(false)`; trigger `inventory_lots_tenant_guard` (`BEFORE INSERT OR UPDATE OF variant_id, location_id, supplier_id, ownership`): the variant's product seller must equal the location's seller; when that seller is `THIRD_PARTY`, require `supplier_id IS NULL`, `ownership = 'OWNED'` and `is_vendor_managed`.
  - Trigger `products_third_party_moderation` (`BEFORE INSERT OR UPDATE`): for a `THIRD_PARTY` seller, `moderation_state <> 'NOT_REQUIRED'`, and `publish_state = 'PUBLISHED'` requires `moderation_state = 'APPROVED'`. `UNIQUE (id, seller_id)` on `products`.
  - `Product.createdByMembershipId String?`, `Product.moderationSubmittedAt DateTime?`, `Product.moderationChecks Json?` (the ticked checklist and its version).
  - `Bundle.sellerId String` (NOT NULL; trigger `bundles_fill_seller` uses the `FIRST_PARTY` seller when omitted; backfill existing rows), `UNIQUE (id, seller_id)`; `BundleItem.sellerId String` (NOT NULL; trigger fills from the bundle; backfill); composite FKs `bundle_items (bundle_id, seller_id) → bundles (id, seller_id)` and `bundle_items (product_id, seller_id) → products (id, seller_id)`.
  - `Offer.createdByMembershipId String?`, `Bundle.createdByMembershipId String?` (FK `seller_memberships.id`).
  - `model VendorProductDraft` → `commerce.vendor_product_drafts`: `id`, `sellerId`, `membershipId`, `payload Json` (non-secret composer fields and finished upload ids), `version Int`, `createdAt`, `updatedAt`, `submittedAt DateTime?`; composite FK `(membership_id, seller_id)` as in M2b; CHECK `pg_column_size(payload) <= 32768`.
  - DR-009 grants for the new table; `REVOKE DELETE, TRUNCATE`.
  - A guard at the top of the migration: `DO $$ … RAISE EXCEPTION … $$` if any existing lot's product seller differs from its location's seller, or any existing bundle item's product seller differs from its bundle's backfilled seller, so the apply stops (and rolls back) instead of creating rows the new triggers would refuse on their next update.

- [ ] **Step 1: Failing test** — `phase2-m2c-schema.test.ts`, all as `beautybox_runtime`: `refuses a bundle item from another seller`; `fills bundle seller for a staff bundle insert that omits it` (the M2b code path); `refuses a third-party lot with a supplier`; `refuses a lot whose product and location belong to different sellers`; `refuses NOT_REQUIRED moderation on a third-party product`; `refuses publishing an unapproved third-party product`; `first-party products, lots and bundles behave as before` (insert each the way the M2b build does); `draft payload above 32 KB is refused`; `runtime role cannot delete drafts`.
- [ ] **Step 2: Run, expect FAIL** — `npm run test:integration -- tests/integration/phase2-m2c-schema.test.ts`.
- [ ] **Step 3: Implement**; `npx prisma validate; npm run db:generate; npm run db:migrate`.
- [ ] **Step 4: Run, expect PASS**, plus `tests/integration/bundles.test.ts tests/integration/offers.test.ts tests/integration/staff-catalog.test.ts` unchanged.
- [ ] **Step 5: Commit** — `git commit -m "db(phase2-m2c): add vendor-managed lots, tenant and moderation guards and same-shop bundle keys"`.

---

### Task 2: Vendor product commands, photos and owner preview

**Files:** Create `src/lib/vendor-product-form.ts`, `src/modules/vendors/products.ts`, `src/app/api/v1/vendor/products/route.ts` (`GET` list, `POST` submit), `src/app/api/v1/vendor/products/[productId]/route.ts` (`GET`, `PATCH`), `src/app/api/v1/vendor/products/drafts/route.ts` (`GET`, `PUT`), `tests/unit/vendor-product-form.test.ts`, `tests/integration/phase2-m2c-vendor-products.test.ts`. Modify `src/modules/media/uploads.ts` (vendor intent at line 281 gains `purpose`), `src/app/api/v1/vendor/media/upload-intents/route.ts`, `src/server/http/vendor-schemas.ts` (line 137 `z.literal("SHOP_BRANDING")` becomes an enum), `src/app/media/[...key]/route.ts`, `src/lib/image-resize.ts` (`PrepareOptions` at line 32).

**Interfaces:**
- Consumes: `slugFrom(name)` (`src/lib/vendor-onboarding-form.ts:77`, with M2b's ligature fix), SKU pattern `/^[A-Z0-9][A-Z0-9._-]{1,63}$/` and slug pattern from `catalog/admin.ts`, `finalizeVendorBranding` flow, `readProductMedia(key)`, `vendorFrom(request, opts)`, `currentSettings()` (`defaultCommissionBps`), `Seller.commissionBpsOverride` if present (else default), `idempotency` helpers, `audit`.
- Produces:
  ```ts
  // src/lib/vendor-product-form.ts
  export const MAX_PRODUCT_PHOTOS = 5;          // founder may change (question 6)
  export const PRODUCT_PHOTO_MAX_EDGE = 1200;   // spec §3.2
  export function productLinkFrom(title: string, suffix: string): string;   // slugFrom(title) + "-" + 4-char suffix
  export function productCodeFrom(shopSlug: string, suffix: string): string; // e.g. "KGLW-7Q2M", matches the SKU pattern
  export function keepAfterFee(priceRwf: bigint, commissionBps: number): bigint; // price − (price × bps + 5000) / 10000
  // src/lib/image-resize.ts
  export type PrepareOptions = { allowPdf?: boolean; maxEdge?: number };
  // src/modules/vendors/products.ts
  export async function saveVendorProductDraft(ctx: VendorContext, input: { expectedVersion: number | null; payload: ComposerDraft }, requestId: string | null): Promise<{ id: string; version: number }>;
  export async function submitVendorProduct(ctx: VendorContext, input: SubmitVendorProduct, key: string, requestId: string | null): Promise<{ productId: string; moderationState: "PENDING_REVIEW" | "APPROVED" }>;
  export async function updateVendorProduct(ctx: VendorContext, productId: string, input: UpdateVendorProduct, key: string, requestId: string | null): Promise<{ moderationState: ProductModerationState; reReview: boolean }>;
  export async function listVendorProducts(ctx: VendorContext, cursor?: string): Promise<VendorProductPage>;
  export async function getVendorProduct(ctx: VendorContext, productId: string): Promise<VendorProductView>; // 404 when not ctx.sellerId's
  export function textFieldsChanged(before: ProductText, after: ProductText): boolean; // title, description, brand, categoryId
  ```
  `submitVendorProduct` (APPROVED sellers only) creates in one transaction: the product (`sellerId = ctx.sellerId`, automatic link and code with a retry on unique conflict, `dataOrigin` per DR-164, `publishState = DRAFT`, `moderationState = PENDING_REVIEW`, `moderationSubmittedAt`, `createdByMembershipId`), variants ("Single item" default, or shades/sizes), `ProductMedia` from the seller's own `FINALIZED` `PRODUCT_PHOTO` uploads (cover first), and one vendor-managed lot per variant at the seller's active dispatch location (Task 5's command). Trusted sellers go to Task 4's auto-approval. `updateVendorProduct` applies price changes live; when `textFieldsChanged` is true for a non-trusted seller on an approved product, it sets `PENDING_REVIEW`, unpublishes, and enqueues a batch media sync for that product. Vendor product photo finalize re-encodes to WebP with a 1200px longest edge. `/media/[...key]` additionally serves a non-public product photo, `private, no-store`, to a vendor session whose `sellerId` owns the upload.

- [ ] **Step 1: Failing tests** — unit: `builds a link from a French title` (`"Crème Éclat"` → `creme-eclat-xxxx`), `product code matches the SKU pattern for any shop`, `keepAfterFee(15000n, 1000) is 13500n` (spec example), `detects text edits but not price edits`, `resize honours maxEdge 1200`. Integration: `submits a product with variants, photos and stock as PENDING_REVIEW`; `refuses a DRAFT or PENDING seller`; `refuses photos owned by another seller`; `refuses sellerId or moderationState in the body (422)`; `retries a clashing automatic link`; `a text edit on an approved product returns it to review and unpublishes it`; `a price edit stays live`; `the owner can preview an unpublished photo and an anonymous request cannot`; `a saved draft survives and a stale version is 409`.
- [ ] **Step 2: Run, expect FAIL** — `npm run test:unit -- tests/unit/vendor-product-form.test.ts; npm run test:integration -- tests/integration/phase2-m2c-vendor-products.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS**, plus `tests/integration/media.test.ts tests/integration/media-publication.test.ts`.
- [ ] **Step 5: Commit** — `git commit -m "feat(phase2-m2c): add vendor product drafts, submission, edits and product photos"`.

---

### Task 3: The 60-second composer and product pages

**Files:** Create `src/components/vendor/ProductComposer.tsx`, `PhotoPicker.tsx`, `src/app/vendor/(workspace)/products/new/page.tsx`, `products/[productId]/page.tsx`; modify `products/page.tsx` (M2b empty state), `labels.ts`, `Vendor.module.css`, `tests/e2e/phase2-m2c-catalogue.spec.ts`.

**Interfaces:**
- Consumes: `prepareUploadFiles(files, onProgress, { allowPdf: false, maxEdge: 1200 })` (sequential), vendor media intent/content/finalize routes, `useDebouncedSave` (M2b), `VendorBackBar` (M2b), `keepAfterFee`, `formatRwf`.
- Produces: composer steps on one scrolling page — photos (each committed as it finishes, `role="status"` per file with Cancel and Retry; Move left / Move right / Set as cover / Remove buttons; "Take photo" and "Choose from phone"); title, category `<select>`, brand, description; price with the live line "You keep RWF 13,500 after 10% BeautyBOX fee" (spec copy, numbers computed); "Single item" default with "Add shades or sizes"; quantity in stock (`inputmode="numeric"`); "Product code (automatic)" shown read-only; Submit. Draft autosaves to the server and a non-secret `localStorage` copy. The edit page shows, before any text field is edited, the founder-owned notice built from `MODERATION_TYPICAL_WAIT` ("Changing the name, description, brand or category sends this product back for review. Review typically takes under 2 hours.") and the moderation state as an icon-and-text pill.

- [ ] **Step 1: Failing E2E** (`cspGuard`, approved synthetic vendor, 360×780 and 320×568): `lists a product with five photos in one pass` (fixture images, sequential progress announced, cover is photo 1 after "Set as cover"); `restores the composer after a reload`; `shows the net earnings line in RWF`; `warns before a text edit on an approved product`; `no horizontal overflow and no banned words` (page text has none of `slug`, `SKU`, `bps`, `VendorOrder`, `→`); axe zero critical or serious.
- [ ] **Step 2: Run, expect FAIL** — `npm run test:e2e -- tests/e2e/phase2-m2c-catalogue.spec.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** — `git commit -m "feat(phase2-m2c): add the seller product composer and product pages"`.

---

### Task 4: Staff → Moderation and the publication guard

**Files:** Create `src/modules/staff/moderation.ts`, `src/modules/catalog/moderation-checks.ts`, `src/app/api/v1/staff/moderation/route.ts`, `src/app/api/v1/staff/moderation/[productId]/route.ts`, `src/app/api/v1/staff/moderation/[productId]/decision/route.ts`, `src/app/staff/(workspace)/moderation/page.tsx`, `[productId]/page.tsx`, `tests/integration/phase2-m2c-moderation.test.ts`. Modify `src/modules/catalog/admin.ts` (`setPublication` line 474, `bulkSetPublication` line 558, `buildStaffProductView` line 140, `sellableVerifiedStock` line 100), `src/modules/vendors/notifications.ts`, `src/modules/vendors/push.ts` (`VENDOR_PUSH_EVENTS`), `src/components/staff/StaffShell.tsx` (NAV), `src/modules/staff/vendors.ts` (`trustedAutoPublish` set only under `vendors.configureCommercial`, already gated — add the test).

**Interfaces:**
- Consumes: `can(role, "catalog.moderate")` (ADMIN, OPERATIONS; currently unused), `staffFrom(request, cap)`, `enqueueVendorNotification`, `enqueuePublicSyncBatch` (Task 7), `Seller.trustedAutoPublish`.
- Produces:
  ```ts
  // src/modules/catalog/moderation-checks.ts — founder-owned, spec §4.3.C verbatim source
  export const FDA_CRITERIA_TEXT = "Require clear ingredient/expiry/batch label photo on skincare/cosmetics; prohibit hydroquinone, mercury, unregistered steroids, and medical claims.";
  export const MODERATION_CHECKS_VERSION = 1;
  export const MODERATION_CHECKS: readonly { id: "LABEL_PHOTO" | "NO_BANNED_INGREDIENTS" | "NO_MEDICAL_CLAIMS"; label: string }[];
  export const LABEL_PHOTO_CATEGORY_SLUGS: readonly string[] | "ALL"; // founder question 1; default "ALL"
  export const MODERATION_TYPICAL_WAIT = "within 1 working day"; // founder decision, 16 December 2026 (replaces the spec's "typically < 2 hours")
  export function flagTerms(text: string): string[]; // highlights hydroquinone, mercury, steroid, cure, treat… for the reviewer; never decides
  // src/modules/staff/moderation.ts
  export async function moderationQueue(staff: StaffIdentity, query: { state?: "PENDING_REVIEW" | "REJECTED" | "SUSPENDED"; cursor?: string }): Promise<ModerationPage>;
  export async function moderationItem(staff: StaffIdentity, productId: string): Promise<ModerationView>;
  export async function decideModeration(staff: StaffIdentity, productId: string, input: { expectedVersion: number; decision: "APPROVE" | "REJECT" | "SUSPEND"; checks: Record<string, boolean>; note?: string }, key: string, requestId: string | null): Promise<ModerationView>;
  export async function autoApproveTrusted(tx: Tx, productId: string, requestId: string | null): Promise<void>;
  ```
  `APPROVE` needs every check ticked (each `MODERATION_CHECKS` id true), records `moderationChecks` with the version, sets `contentReviewedAt/By` and `imageRightsConfirmedAt/By`, approves the photos, sets `APPROVED`, and publishes when `buildStaffProductView` has no errors (else it stays `DRAFT` and the reviewer sees why). `REJECT` and `SUSPEND` need a note shown to the seller, unpublish, and queue a batch media sync. Each decision sends a vendor notification (`VENDOR_PRODUCT_APPROVED`, `VENDOR_PRODUCT_CHANGES_NEEDED`, `VENDOR_PRODUCT_SUSPENDED`; draft copy in `notifications.ts` for founder review) and joins `VENDOR_PUSH_EVENTS`. `setPublication`/`bulkSetPublication` refuse a third-party product unless `APPROVED` (`PUBLICATION_BLOCKED` with `MODERATION_REQUIRED`). `sellableVerifiedStock` counts lots at the product seller's active dispatch location (`settings.activeLocationId` for the first-party seller), so a third-party product's own stock satisfies `NO_VERIFIED_STOCK`. The page uses table rows from 768px and cards below it (spec §7.3).

- [ ] **Step 1: Failing tests** — `approves only with every check ticked`; `rejection unpublishes, notes the reason and notifies the seller`; `trusted seller submission is approved by the system with an audit row`; `SUPPORT and FINANCE get 403 on moderation routes`; `staff cannot publish a pending third-party product from the catalog screen`; `bulk publish skips unapproved third-party products with MODERATION_REQUIRED`; `vendor stock at the seller's own location counts for publication`; `seller cannot change trustedAutoPublish; OPERATIONS cannot either; ADMIN can`; `first-party publication is unchanged` (existing `staff-catalog.test.ts`).
- [ ] **Step 2: Run, expect FAIL** — `npm run test:integration -- tests/integration/phase2-m2c-moderation.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS**, plus `tests/integration/staff-catalog.test.ts tests/integration/phase2-m1-workflows.test.ts`.
- [ ] **Step 5: Commit** — `git commit -m "feat(phase2-m2c): add Staff Moderation with FDA checks, trusted auto-publish and a publication guard"`.

---

### Task 5: Vendor stock with a floor

**Files:** Create `src/modules/vendors/stock.ts`, `src/components/vendor/StockStepper.tsx`, `src/app/api/v1/vendor/products/[productId]/stock/route.ts`, `tests/integration/phase2-m2c-vendor-stock.test.ts`. Modify `src/modules/inventory/stock.ts` (reuse `applyLotDelta(tx, lotId, deltas, movement)` line 29), `products/[productId]/page.tsx`.

**Interfaces:**
- Consumes: `applyLotDelta` (guards ≥ 0 and capacity, throws `STOCK_CHANGED`), `ActorType.VENDOR`, `MovementType.RECEIPT` and `ADJUSTMENT`, DR-011 order (`inventory_lots` ascending id).
- Produces:
  ```ts
  export async function ensureVendorLot(tx: Tx, ctx: VendorContext, variantId: string): Promise<string>; // one active vendor-managed lot per variant at the seller's active location
  export async function changeVendorStock(ctx: VendorContext, input: { variantId: string; expectedVersion: number; delta: number }, key: string, requestId: string | null): Promise<{ onHand: number; reserved: number; available: number; version: number }>;
  ```
  A decrease below `reservedQty + committedQty` is refused; the product page shows "2 reserved for active orders" (spec copy, number computed). Movements: `RECEIPT` for increases, `ADJUSTMENT` for decreases, `actorType = VENDOR`, `actorId = ctx.membershipId`, reason "Seller stock update". The stepper debounces taps for 600 ms into one request and has a tappable `inputmode="numeric"` restock field.

- [ ] **Step 1: Failing tests** — `adds stock with one RECEIPT movement attributed to the member`; `refuses to go below reserved plus committed`; `a stale version is refused`; `vendor A cannot change vendor B's variant (404)`; `the lot is vendor-managed, OWNED and has no supplier`.
- [ ] **Step 2: Run, expect FAIL** — `npm run test:integration -- tests/integration/phase2-m2c-vendor-stock.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** — `git commit -m "feat(phase2-m2c): let sellers manage their own stock with a reservation floor"`.

---

### Task 6: Vendor offers and same-shop bundles

**Files:** Create `src/modules/vendors/promotions.ts`, `src/app/api/v1/vendor/promotions/offers/route.ts`, `offers/[offerId]/end/route.ts`, `bundles/route.ts`, `bundles/[bundleId]/end/route.ts`, `src/app/vendor/(workspace)/promotions/page.tsx`, `src/components/vendor/PromotionForm.tsx`, `tests/integration/phase2-m2c-promotions.test.ts`. Modify `src/modules/catalog/offers.ts` (`createOffers` line 235, `buildReviewFlags` line 619), `src/modules/catalog/bundles.ts` (`lockBundleProducts` line 189, `createBundle` line 230), `src/modules/vendors/step-up.ts` (new action), `labels.ts`.

**Interfaces:**
- Consumes: offer rules (percent 1–90, price rounded to RWF 100, never at or above regular), `applyBundles`/`bundleSetPrice` (`src/lib/bundle-price.ts`), Step-Up issue/verify bound to action and payload hash (M1), `liveBundles`.
- Produces:
  ```ts
  export const STEEP_DISCOUNT_ACTION = "VENDOR_STEEP_DISCOUNT";
  export function discountPreview(regularRwf: bigint, percentOff: number): { beforeRwf: bigint; afterRwf: bigint; band: "NORMAL" | "WARN" | "STEP_UP" }; // WARN > 20, STEP_UP ≥ 50
  export async function createVendorOffer(ctx: VendorContext, input: { productId: string; percentOff: number; startsAt: string; endsAt: string; previewConfirmed?: boolean; stepUp?: { challengeId: string; code: string } }, key: string, requestId: string | null): Promise<VendorOfferView>;
  export async function endVendorOffer(ctx: VendorContext, offerId: string, key: string, requestId: string | null): Promise<void>;
  export async function createVendorBundle(ctx: VendorContext, input: { name: string; productIds: string[]; percentOff: number; startsAt: string; endsAt?: string; previewConfirmed?: boolean; stepUp?: { challengeId: string; code: string } }, key: string, requestId: string | null): Promise<VendorBundleView>;
  export async function endVendorBundle(ctx: VendorContext, bundleId: string, key: string, requestId: string | null): Promise<void>;
  export async function listVendorPromotions(ctx: VendorContext): Promise<VendorPromotions>;
  ```
  Products must be the seller's own and `APPROVED`; bundles take 2–6 of them (`sellerId = ctx.sellerId`, enforced again by the Task 1 FKs). Staff `createOffers` and `createBundle` refuse third-party products (DR-167; founder question 5) and `lockBundleProducts` refuses mixed sellers before the database does. The page shows the before/after RWF preview inside the > 20% and ≥ 50% prompts and opens the M1 `StepUpDialog` at ≥ 50%.

- [ ] **Step 1: Failing tests** — `21% without previewConfirmed is 422 PREVIEW_REQUIRED`; `50% needs a step-up code`; `a code issued for 50% does not authorise 60%`; `a bundle of another seller's product is 404`; `a bundle of an unapproved product is refused`; `staff cannot put a third-party product in a staff bundle or offer`; `discountPreview matches the shopper price rounding` (unit, table of prices).
- [ ] **Step 2: Run, expect FAIL** — `npm run test:integration -- tests/integration/phase2-m2c-promotions.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS**, plus `tests/integration/offers.test.ts tests/integration/bundles.test.ts`.
- [ ] **Step 5: Commit** — `git commit -m "feat(phase2-m2c): add seller offers and same-shop bundles with server-side discount guard rails"`.

---

### Task 7: Paginated `MEDIA_PUBLIC_SYNC_BATCH`

**Files:** Modify `src/modules/media/publication.ts`, `src/modules/settings/admin.ts` (loop at line 554, `SYNC_NOW_LIMIT` line 290), `src/modules/staff/vendors.ts` (loop at line 239, `SYNC_NOW_LIMIT` line 34), `src/modules/jobs/worker.ts`, `src/modules/jobs/deferred.ts`; create `tests/integration/phase2-m2c-media-batch.test.ts`.

**Interfaces:**
- Consumes: `reconcilePublicCopy(storageKey)`, `syncPublicCopiesNow(keys)`, `enqueueJob`, `backoffSeconds`, M2a's `MEDIA_PUBLIC_SYNC_BATCH` value and deferring handler.
- Produces:
  ```ts
  export type MediaSyncScope = { kind: "MARKETPLACE" } | { kind: "SELLER"; sellerId: string } | { kind: "PRODUCT"; productId: string };
  export const MEDIA_BATCH_SIZE = 100;
  export async function enqueuePublicSyncBatch(tx: Tx, scope: MediaSyncScope, reason: string): Promise<void>; // key media-batch:<scope>:<uuid>, payload { scope, afterMediaId: null }
  export async function handleMediaPublicSyncBatch(job: ClaimedJob): Promise<JobOutcome>;
  ```
  The handler reads up to 100 third-party `product_media` rows in the scope ordered by `id` after `afterMediaId`, reconciles each, then enqueues the next page (deterministic key `media-batch:<rootJobId>:<lastId>`) and returns `DONE`; a storage error returns `RETRY` for the same page. `updateSettings` (marketplace flip), seller status/pause decisions and moderation decisions enqueue one batch job plus `syncPublicCopiesNow` for the first 50 keys, instead of one job per photo. The old per-key `MEDIA_PUBLIC_SYNC` stays for single-photo changes. `MEDIA_PUBLIC_SYNC_BATCH` leaves `DEFERRED_JOB_TYPES`.

- [ ] **Step 1: Failing tests** — `suspending a seller with 1,000 approved photos enqueues one batch job, not 1,000`; `the batch removes every public copy in at most 10 job runs`; `a storage outage retries the same page and loses nothing`; `pages never skip or repeat a photo when photos are added during the run`; `first-party photos are never touched by a SELLER batch for a third-party seller`.
- [ ] **Step 2: Run, expect FAIL** — `npm run test:integration -- tests/integration/phase2-m2c-media-batch.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS**, plus `tests/integration/media-publication.test.ts tests/integration/phase2-m1-workflows.test.ts` and `tests/unit/job-handlers-exhaustive.test.ts`.
- [ ] **Step 5: Commit** — `git commit -m "feat(phase2-m2c): page public photo sync in batches of 100 instead of one job per photo"`.

---

### Task 8: Marketplace isolation suite and staff pickers

**Files:** Create `tests/integration/phase2-m2c-isolation.test.ts`. Modify `src/modules/staff/overview.ts` (`shelfLevels` line 202), `src/app/staff/(workspace)/orders/page.tsx` (variant options at lines 127–133); extend `src/modules/inventory/eligibility.ts` if a Prisma `where` helper is needed.

**Interfaces:**
- Consumes: `listProducts`/`listCategories` (`src/modules/catalog/catalog.ts`, also Neza's source), `catalog/storefront.ts`, `cart/basket.ts`, `offers.ts` live lists, `bundles.ts` `liveBundles`, `productPhotoAccess(storageKey)`, `/media/[...key]` GET, fake storage adapter call log, `isSellerSellable`, `productVisibilitySelect`.
- Produces: `export function staffSellableVariantWhere(settings: MarketplaceVisibilitySettings): Prisma.VariantWhereInput;` used by both pickers (today they filter only `isActive` and `publishState = PUBLISHED`).

- [ ] **Step 1: Failing tests** — one `describe` per surface in Review Focus 1, each with the flag `false` assertion and the positive-control assertion with the flag set `true` by `ownerQuery`. Picker tests: `shelf levels exclude third-party variants while the marketplace is off`; `the staff new-order picker excludes them`.
- [ ] **Step 2: Run, expect FAIL** (pickers fail; other surfaces may already pass — keep them as regression tests and note which passed first time in the evidence).
- [ ] **Step 3: Implement** the picker filter.
- [ ] **Step 4: Run, expect PASS**, plus `tests/integration/phase2-m0-visibility-isolation.test.ts tests/integration/staff-overview.test.ts`.
- [ ] **Step 5: Commit** — `git commit -m "test(phase2-m2c): prove third-party goods stay hidden while the marketplace is off"`.

---

### Task 9: Two-tenant IDOR suite, browser tests and deferred M1 minors

**Files:** Create `tests/integration/phase2-m2c-idor.test.ts`; extend `tests/e2e/phase2-m2c-catalogue.spec.ts`, `tests/e2e/csp.spec.ts`. Modify `src/modules/staff/vendors.ts` (N4 at line 187; N3 at line 204), `src/app/staff/(workspace)/vendors/**` (N3 label, static warning without `role="status"`), `src/modules/media/uploads.ts` (lines 318–320: `receiveVendorBrandingContent` gets the non-LOCAL 404 guard the staff path has), `src/modules/shared/sensitive-text.ts` (line 39 CLOCK lookbehind), `tests/unit/staff-vendor-schemas.test.ts`.

**Interfaces:** Consumes the M1 IDOR helpers in `tests/integration/phase2-m1-idor.test.ts` (`call`, `signUp`, `readyVendor`, `issueStepUp`, `mailboxCode`) — move them to `tests/integration/vendor-helpers.ts` and import from both files. Produces: `kycHolderName` returned only with `vendors.readKyc` or `payouts.read` (`holderNameMismatch` stays for every role); the KYC size label reads "N pages, about X MB" from page sizes recorded at promotion, or the fallback "pages may be larger"; the content route returns 404 outside LOCAL storage; the CLOCK fix with a regression case.

- [ ] **Step 1: Failing tests** — IDOR: every new vendor route × {path, query, body} × {read, write} with vendor B against vendor A (Review Focus 3), plus `staff session on vendor routes is 401/403` and `vendor session on /api/v1/staff/moderation is 401/403`; minors: `SUPPORT does not receive kycHolderName`, `branding content upload is 404 outside local storage`, the sensitive-text case; e2e: `moderation queue shows cards at 360px and a table at 1280px`, `promotions step-up dialog returns focus to its opener`, CSP sweep adds `/vendor/products/new`, `/vendor/promotions`, `/staff/moderation`.
- [ ] **Step 2: Run, expect FAIL** — `npm run test:integration -- tests/integration/phase2-m2c-idor.test.ts; npm run test:unit -- tests/unit/staff-vendor-schemas.test.ts; npm run test:e2e -- tests/e2e/phase2-m2c-catalogue.spec.ts tests/e2e/csp.spec.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** — `git commit -m "test(phase2-m2c): add the two-tenant catalogue IDOR suite and close deferred M1 findings"`.

---

### Task 10: Contract, verification and documentation

**Files:** `scripts/contract/build-contract.mjs`, `docs/api/API-Contract-v1.2.openapi.json`, `docs/CONTRACT-CHANGES.md`, `docs/DECISION-LOG.md`, `docs/PROGRESS.md`, `docs/DEPLOYMENT.md`, `docs/RELEASE-CHECKLIST.md`, `docs/TEST-EVIDENCE.md`, `docs/CONTENT-REVIEW.md`, `AGENTS.md`.

- [ ] **Step 1: Contract CC-52** — vendor products, drafts, stock, product photo purpose, promotions, and `/api/v1/staff/moderation/**`; version `1.2.16`; `node scripts/contract/build-contract.mjs; npm run contract:check`; "## CC-52 — Seller catalogue, promotions and moderation (Phase 2 Milestone 2c)".
- [ ] **Step 2: DR-037 run** — the M2b build against a local database migrated to M2c (`npm run test:integration`, `purchase.spec.ts`, `bundles.spec.ts`, `offers.spec.ts`, `shopper-pwa.spec.ts`).
- [ ] **Step 3: Full verification** — `npm run verify; npm run build; npm run test:integration; npm run audit:optional; npm run test:e2e`.
- [ ] **Step 4: Decisions** — **DR-164** composer (automatic link and product code, 1200px WebP, photo limit, drafts table, `dataOrigin` and lot review rule for seller records); **DR-165** moderation (checklist constant and version, states, trusted auto-publish, text-edit re-review, DB guard, `catalog.moderate`); **DR-166** vendor stock (vendor-managed lots, floor, tenant trigger, publication stock at the seller's own location); **DR-167** promotions (guard rails server-side, step-up at ≥ 50%, same-shop bundle keys, staff promotions refuse third-party products); **DR-168** paginated media sync (batch size, scopes, rollback behaviour).
- [ ] **Step 5: Documents** — DEPLOYMENT: M2c runbook (read-only plan lists only `20261216200000_phase2_m2c_vendor_catalogue`; post-apply checks `SELECT count(*) FROM commerce.bundles WHERE seller_id IS NULL` = 0 and the same for `bundle_items`; rollback: the M2b build ignores the new columns, its staff bundle inserts are filled by the triggers, and `MEDIA_PUBLIC_SYNC_BATCH` jobs wait under its deferring handler); CONTENT-REVIEW: the FDA checklist and product-decision e-mails awaiting founder review; RELEASE-CHECKLIST: migration item, P2-G2 row with the M2 exit-gate evidence (§9.3) and what remains (physical Android 360px/3G five-photo upload with camera and gallery picker, physical iPhone installed `/vendor`); TEST-EVIDENCE: dated entry with commit, commands, counts and **not run** (physical devices, real CDN purge timing, hosted apply, Google with real keys); PROGRESS; `AGENTS.md` numbering (next DR-169, next CC-53).
- [ ] **Step 6: Final check and commit** — `npm run verify; git diff --check`; `git commit -m "docs(phase2-m2c): record CC-52, DR-164 to DR-168 and the M2c runbook and evidence"`.

---

## Self-Review Checklist (Author Verified Before Handoff)

- [x] **Spec coverage:** composer, resizer and drafts (Tasks 2–3); FDA moderation, trusted auto-publish and re-review (Task 4); stock floor and `supplier_id IS NULL` (Tasks 1, 5); offers guard rails and same-shop bundles (Tasks 1, 6); paginated sync (Task 7); `publication.ts`, `/media/[...key]` and storefront isolation (Task 8); IDOR (Task 9); §7.3 mobile cards (Task 4); M0 handoff pickers (Task 8); §9.3 exit-gate items "Cross-tenant IDOR suite; same-seller bundle DB constraints; `/media/[...key]` + `publication.ts` isolation test" (Tasks 1, 8, 9) — "Vendor Push works with Shopper PWA switches `false`" is M2b; "mobile 360px 3G pass" needs the physical device check recorded as not run.
- [x] **Step scan:** every task has failing test, FAIL run, implement, PASS run, commit.
- [x] **Type consistency:** `submitVendorProduct`, `updateVendorProduct`, `textFieldsChanged`, `decideModeration`, `autoApproveTrusted`, `changeVendorStock`, `ensureVendorLot`, `discountPreview`, `enqueuePublicSyncBatch`, `handleMediaPublicSyncBatch`, `staffSellableVariantWhere` are named identically in Interfaces, steps and tests; `MEDIA_PUBLIC_SYNC_BATCH` and `DEFERRED_JOB_TYPES` from M2a; `useDebouncedSave`, `VendorBackBar`, `VENDOR_PUSH_EVENTS` from M2b.
- [x] **Review Focus:** items 1–5 map to tests in Tasks 8, 1, 9, 4/3 and 6/5/7.
- [x] **Proportion:** signatures, test names and assertions; constants only where the spec gives the text.
- [x] **Verified facts (origin `52be72f`):** `Bundle` and `Offer` have no seller column; `Offer.createdBy`/`Bundle.createdBy` exist; `catalog.moderate` is granted to ADMIN and OPERATIONS and used nowhere; `buildStaffProductView` never checks `moderationState`; `sellableVerifiedStock` and `sellableLotCondition` count only `settings.activeLocationId`; both staff pickers filter only `isActive` and `PUBLISHED`; the resizer's `MAX_EDGE` is 1600 with no size option; `MEDIA_PUBLIC_SYNC` is one job per photo with a random key, and `settings/admin.ts:554` and `staff/vendors.ts:239` loop over every photo in one transaction.
