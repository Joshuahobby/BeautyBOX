# BeautyBOX Phase 2 — Milestone 3b-2 (Marketplace UI) Implementation Plan

> **For agentic workers:** This plan runs its tasks in **parallel waves** (see "Execution and orchestration"). Each task branch is reviewed by a fresh reviewer before merging into `t3/phase2-m3b2`.

**Goal:** Ship all Phase 2 M3b-2 shopper, seller, and staff marketplace UI screens on top of M3b-1's live engine (`CC-54`) and additive read projections (`CC-55`, contract version `1.2.19`) with **zero database migrations**, preserving 100% Phase 1 behavior while `marketplaceEnabled = false` and `sellers.visible_to_shoppers = false` remain locked off.

**Architecture:** Zero schema or migration changes. Wave A adds strictly additive read projections (`src/modules/shops/shops.ts`, `src/modules/vendors/money.ts`, `listPayoutEligibleSellers`, enriched `PublicProduct`, `CartView`, `CheckoutView`, `CustomerOrderView`, `StaffOrderView`, `StaffVendorDetail`), `POST /api/v1/cart/save-shop`, `GET /api/v1/shops`, `GET /api/v1/shops/[slug]`, `GET /api/v1/vendor/money`, and OpenAPI `CC-55` (`1.2.19`). Wave B implements the shopper, seller, and staff UI across three parallel worktrees. Wave C completes Spec §7.0 CSS/platform hardening and the full Playwright E2E marketplace suite. Wave D updates release documentation.

**Tech Stack:** Next.js 16.4.6, React 19.3.1, TypeScript 6.0.3, Prisma 7.10.1, PostgreSQL 16, Vitest 4.1.12, Playwright, Zod 4.6.7.

**Spec:** [2026-12-14-phase2-marketplace-design.md](../specs/2026-12-14-phase2-marketplace-design.md):
- §7.0: Unconditional safe areas, `overscroll-behavior-y: contain`, `<NezaLauncher />` exclusion, Kigali timezone, `tabular-nums`, icon+text pills, `#24121A` on coral `#E2614E`, plain-English Kigali copy (zero jargon, zero raw `→`).
- §7.1: `/vendor/orders`, focused `/vendor/orders/[vendorOrderId]` with 4-digit Rider Pickup Code entry and `Item Out of Stock` AlertDialog `>= 24px` below primary CTA, `/vendor/money`.
- §7.2: `/shops`, `/shops/[slug]`, `"Sold by"`, multi-shop `/cart` (`16:30` Kigali cutoff, closed-shop `Save shop for later`, 4-shop cap recovery dialog), multi-origin `/checkout`, multi-trip `/orders/[orderId]` and F1 shopper choice.
- §7.3: `/staff/orders/[orderId]` Dispatch Brief, `SPLIT_OVERRIDE`, `heldAtHub`, `OPS_PICKUP_OVERRIDE`, complaint hold, suspended-slice cancel, refund `MISMATCH` resolution; `/staff/finance` seller payout queue; `/staff/vendors/[sellerId]` `visibleToShoppers` toggle and payout-destination verification.
- §9.3 M3b exit gate; §10.

**Plan family:** [M3a](2026-12-21-phase2-m3a-financial-core.md) → [M3b-1](2026-12-22-phase2-m3b1-marketplace-engine.md) → **M3b-2 (this plan)** → M3c (Neza 2.0) → M4 (Shopper Accounts & Retention).

---

## Decisions introduced by this plan (record in Task 6)

The next free decision number is **DR-189** (`DR-048`/`DR-049` reserved for PR #3). The next contract change is **CC-55** (version `1.2.19`; `CC-23` reserved for PR #3). After Task 6, next free numbers are **DR-194** and **CC-56**.

- **DR-189 — Public shop discovery and `"Sold by"` attribution.** `/shops`, `/shops/[slug]`, `GET /api/v1/shops`, `GET /api/v1/shops/[slug]`, `Product.seller`, and `?shop=` filter strictly follow `isSellerSellable()`. Warm paused recovery (`status: "PAUSED"`, zero bio/contact/products) renders **only** when `marketplaceEnabled && visibleToShoppers && status === "APPROVED" && isPaused`. Every other hidden, unapproved, suspended, closed, or unknown shop returns `404`.
- **DR-190 — Multi-shop cart, checkout, and shopper-choice UI.** `/cart` groups lines by shop when `marketplace.hasThirdPartyItems` is true, displays the post-`16:30` Kigali cutoff banner distinctly from closed-shop hours, offers `Save shop for later` via `POST /api/v1/cart/save-shop` (reusing the session's `PARKED` cart), and surfaces a recovery dialog when exceeding `maxVendorsPerOrder` (`4`). `/checkout` requires recipient e-mail only when `requiresRecipientEmail` is true and shows single-fee delivery legs. `/orders/[orderId]` renders multi-trip progress and the F1 shopper choice action (`POST /api/v1/orders/{orderId}/choice`).
- **DR-191 — Seller `/vendor/orders`, focused order screen, and `/vendor/money`.** Replaces the empty M2b placeholder tabs for Orders and Money. `/vendor/orders/[vendorOrderId]` hides the 5-tab bar (focused back bar), provides a high-contrast 4-digit `inputmode="numeric"` Rider Pickup Code entry, and places `Item Out of Stock` at least `24px` below the primary action opening an AlertDialog naming the exact slice reference and RWF subtotal. `/vendor/money` calls `GET /api/v1/vendor/money` with zero shopper PII and zero encrypted destination exposure.
- **DR-192 — Staff marketplace operations, payout queue, and pilot visibility UI.** Upgrades `/staff/orders/[orderId]` with multi-slice/multi-trip cards, on-demand Dispatch Brief (digit-by-digit Rider Pickup Codes), `SPLIT_OVERRIDE`, `heldAtHub`, `OPS_PICKUP_OVERRIDE`, complaint payout hold, suspended-slice cancel, and refund `MISMATCH` resolution; upgrades `/staff/finance` with seller payout balances, Reserve/Approve/Resolve payout dialogs, and payout-code feedback; upgrades `/staff/vendors/[sellerId]` with the ADMIN-only `visibleToShoppers` toggle and Finance/ADMIN payout-destination verification dialog.
- **DR-193 — Spec §7.0 platform & WCAG 2.2 baseline and Playwright marketplace E2E gate.** Enforces unconditional `env(safe-area-inset-*)` padding, `scroll-padding-block-start`, `overscroll-behavior-y: contain` on `/vendor` and multi-step forms, `<NezaLauncher />` exclusion on `/vendor/*`, `/sell/*`, and `/checkout`, zero inline `style=""` (DR-039), `#24121A` on `#E2614E`, `tabular-nums`, icon+text status pills, plain-English Kigali copy (no `slug`, `SKU`, `bps`, `clawback`, `VendorLedgerEntry`, `VendorOrder`, `FulfillmentStop`, or raw `→` on customer/seller screens), and a full Playwright E2E suite covering multi-shop purchase, pickup codes, F1 choice, off-switch isolation, `320px`/`360px`/`1440px`, `200%` zoom, CSP, and axe.

## Global Constraints

- **Zero database migrations.** Do not edit `prisma/schema.prisma` or add migrations.
- **Switches stay off.** `marketplaceEnabled` remains `false` and locked in Staff → Settings; every shop's `visible_to_shoppers` stays `false`.
- **Zero data leaks.** Never select or return `pickupCodeHash`, `pickupCodeEncrypted`, `payoutDestinationEncrypted`, or `destinationSnapshotEncrypted` in any read model. Hidden cart lines keep `seller: null` and are excluded from `cart.marketplace.hasThirdPartyItems` and `thirdPartyShopCount`.
- **Strict API contract.** `tests/integration/contract.test.ts` checks `additionalProperties: false` and complete `/api/v1/**` route coverage. Keep `scripts/contract/build-contract.mjs`, `docs/api/API-Contract-v1.2.openapi.json`, `src/lib/types.ts`, and `contract.test.ts` synchronized.
- **CSP & accessibility (DR-039, WCAG 2.2 AA).** Zero inline `style=""` or `<style>` tags; zero `next/image`; `>= 44px` interactive targets; `0px` horizontal overflow (`320px–1920px`); `prefers-reduced-motion` respected; `#24121A` text on `#E2614E`.
- **Testing & hygiene.** Use `.filter({ visible: true })` in Playwright assertions. Synthetic data only locally; never touch hosted databases or `.env.staging.local`. Every commit uses exact author and committer `Joshuahobby <gashua02@gmail.com>` with zero AI or co-author attribution trailers.

## Execution and orchestration

| Wave | Tasks | Parallelism |
| --- | --- | --- |
| **A** | Task 1 (Public shops API, `Product.seller`, `?shop=`, Cart/Checkout marketplace fields, `POST /api/v1/cart/save-shop`, CustomerOrder/StaffOrder/StaffVendorDetail enrichments, `GET /api/v1/vendor/money`, `listPayoutEligibleSellers`, OpenAPI `CC-55` v1.2.19, `phase2-m3b2-reads.test.ts`) | Single task in isolated worktree |
| **B** | Task 2 (Storefront Marketplace UI), Task 3 (Seller App Orders & Money UI), Task 4 (Staff Marketplace Ops, Finance Payouts & Pilot Visibility UI) | 3 parallel worktrees after Wave A review + merge |
| **C** | Task 5 (Spec §7.0 `globals.css`/CSS hardening & `tests/e2e/phase2-m3b2-marketplace.spec.ts`) | Single task after Wave B merges |
| **D** | Task 6 (Docs: `AGENTS.md`, `DECISION-LOG.md`, `CONTRACT-CHANGES.md`, `RELEASE-CHECKLIST.md`, `PROGRESS.md`, `TEST-EVIDENCE.md`) | Single task after Wave C merges |

---

## File Structure

| Area | Files | Task |
| --- | --- | --- |
| Wave A reads, routes & contract | `src/modules/shops/shops.ts`, `src/app/api/v1/shops/route.ts`, `src/app/api/v1/shops/[slug]/route.ts`, `src/modules/catalog/catalog.ts`, `src/app/api/v1/catalog/products/route.ts`, `src/modules/cart/basket.ts`, `src/modules/cart/cart.ts`, `src/app/api/v1/cart/save-shop/route.ts`, `src/modules/checkout/checkout.ts`, `src/lib/types.ts`, `src/modules/orders/customer-views.ts`, `src/modules/orders/staff-views.ts`, `src/modules/staff/vendors.ts`, `src/modules/vendors/money.ts`, `src/app/api/v1/vendor/money/route.ts`, `src/modules/payouts/read.ts`, `scripts/contract/build-contract.mjs`, `docs/api/API-Contract-v1.2.openapi.json`, `tests/integration/contract.test.ts`, `tests/integration/phase2-m3b2-reads.test.ts`, `tests/integration/phase2-m2b-google-identity.test.ts` (if route table updated) | 1 |
| Storefront Marketplace UI | `src/app/(shop)/shops/page.tsx`, `src/app/(shop)/shops/[slug]/page.tsx`, `src/components/commerce/ProductCard.tsx`, `src/app/(shop)/products/[slug]/**`, `src/app/(shop)/cart/**`, `src/app/(shop)/checkout/**`, `src/app/(shop)/orders/[orderId]/**` | 2 |
| Seller App Orders & Money UI | `src/app/vendor/(workspace)/(tabs)/orders/page.tsx`, `src/app/vendor/(workspace)/(focused)/orders/[vendorOrderId]/page.tsx`, `src/app/vendor/(workspace)/(tabs)/money/page.tsx`, `src/app/vendor/(workspace)/(tabs)/page.tsx`, `src/components/vendor/**` | 3 |
| Staff Marketplace Ops & Finance UI | `src/app/staff/(workspace)/orders/[orderId]/page.tsx`, `src/app/staff/(workspace)/finance/page.tsx`, `src/app/staff/(workspace)/vendors/[sellerId]/page.tsx`, `src/components/staff/**` | 4 |
| Platform CSS & E2E | `src/app/globals.css`, `src/components/vendor/Vendor.module.css`, Neza launcher exclusion component, `tests/e2e/phase2-m3b2-marketplace.spec.ts` | 5 |
| Release docs | `AGENTS.md`, `docs/DECISION-LOG.md`, `docs/CONTRACT-CHANGES.md`, `docs/RELEASE-CHECKLIST.md`, `docs/PROGRESS.md`, `docs/TEST-EVIDENCE.md` | 6 |
