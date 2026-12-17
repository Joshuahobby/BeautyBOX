# BeautyBOX Phase 2 Multi-Vendor Marketplace — Official Design Specification

**Date:** 15 December 2026  
**Status:** Founder-approved (`15 December 2026`); Milestone 0 implementation planning active (`DR-145`–`DR-153`, `CC-49+`)  
**Companion Visual Explainer:** [2026-12-14-phase2-marketplace-explainer.html](./2026-12-14-phase2-marketplace-explainer.html)  
**Repository Baseline:** Local worktree `dfaeb5d`; upstream `origin/main` @ `5f3437b` (includes PR #94 Shopper PWA `71a468e`, `DR-115`–`DR-144`, `CC-48`; Prisma schema and core modules unchanged between `71a468e` and `5f3437b`). Milestone 0 starts by fast-forwarding/rebasing onto latest `origin/main`.  
**Live Shop Protection:** `beautyboxmarket.com` opened for public Phase 1 sales on 10 December 2026 (`DR-105`). No product code, live database schema, or hosted configuration changes are authorized by this document alone.

**Superseded in part (note added 17 December 2026):** later founder decisions DR-154 to DR-158 and the split of Milestone 2 into M2a, M2b and M2c (DR-155) override this document where they differ. Notes in §3.2, §4.2, §6.1, §7.1 and §9.3 mark the affected sections. M2b's own decisions are DR-160 to DR-163 in [DECISION-LOG.md](../../DECISION-LOG.md).

---

## 1. Executive Intent, Goals, Non-Goals & Anti-Goals

### 1.1 Intent
Evolve BeautyBOX from a single-shop Kigali beauty store (`DR-105`) into Rwanda’s trusted **multi-vendor beauty marketplace**. Kigali beauty shops and verified independent beauty sellers go online from their phone, register their shop, list products in under 60 seconds, and run offers and same-shop routine bundles—while shoppers browse one cohesive BeautyBOX mall, pay once via MTN MoMo or Airtel Money, and receive one consolidated BeautyBOX bag via same-day Kigali delivery.

### 1.2 Goals (Founder-Approved Scope)
1. **Self-Serve Online Vendor Onboarding + Trust Gate:** Any Kigali beauty business (`RDB` / `TIN`) or individual seller (`National ID` / `Passport`) registers online at `/sell`, saves/resumes their draft across phone reloads, signs in via **Google SSO** or **Email + Password**, submits KYC into immutable quarantined storage, accepts the versioned **BeautyBOX Seller Agreement**, and drafts products immediately—going live publicly only after BeautyBOX Staff approves their shop.
2. **Coexistence of 1P (`FIRST_PARTY`) and 3P Vendors:** BeautyBOX Official remains `Seller` #1 (`FIRST_PARTY`), preserving all Phase 1 inventory, Silverback Mall dispatch, and `SupplierObligation` consignment workflows ([suppliers.ts](../../../src/modules/suppliers/suppliers.ts)) without disruption.
3. **Addictive, Phone-First UX for Non-Tech-Savvy Users:** Installable mobile-first `/vendor` PWA (`Home`, `Orders`, `Products`, `Money`, `Shop`) with its own isolated `/vendor/sw.js` service worker, 60-second "post like Instagram" listing (auto-link, auto-product-code, auto-managed stock floor, sequential 3G photo compression), 1-tap stock `+ / −` plus fast numeric restock, 1-tap `Pause shop` + Kigali hour presets, and 1-tap `Accept & Pack` → `Ready for Rider` → Vendor enters the rider's 4-digit **Rider Pickup Code**.
4. **Vendor Offers & Same-Shop Bundles from Day 1:** Vendors run percentage discounts (`commerce.offers`) and 2–6 product routine/gift sets (`commerce.bundles`, `DR-075`) restricted to their own approved products, guarded against accidental extreme markdowns (`> 20%` warning with RWF math preview, `≥ 50%` confirmation + Step-Up OTP).
5. **Single Unified Checkout & Consolidated Single-Bag Same-Day Delivery:** Shoppers combine items from `1..4` shops (within moto parcel volume caps), pay **one** unified pawaPay Mobile Money prompt (`Order`), and receive **one** consolidated BeautyBOX bag delivered same-day in Kigali (respecting configurable daily cutoff `16:30` Kigali time + `60 min` shop-closing buffer). Delivery prices each leg as `primary (farthest) vendor distance band + extraStopDeliveryRwf × (vendorCount − 1)` (default `RWF 1,000` extra stop, configurable down to `RWF 0`, with inter-vendor distance guardrails).
6. **Marketplace Commission, Hold Window, Ledger & Payouts:** Free signup & listing; configurable all-in commission (default **10%**, per-vendor override supported, MoMo collection fee absorbed by BeautyBOX), exact `bigint` largest-remainder commission snapshot per `VendorOrder` / `OrderLine` / unit, server-timestamped **tiered post-delivery hold** (**7-day / `168h`** hold for newly onboarded non-trusted vendors; **`48h`** hold for `Trusted Vendor`s, configurable in Staff → Settings via `deliveredConfirmedAt + payoutHoldHoursSnapshot`) in an append-only `VendorLedgerEntry` ledger, atomic `reservePayout()` batch queue (`Tue / Fri`, `≥ RWF 5,000` default) behind a pluggable `PayoutAdapter` (`MANUAL_FINANCE` at launch, `PAWAPAY_PAYOUT` seam ready), post-delivery customer return clawbacks (`M3a`), and downloadable **Monthly Commission & Payout Statements** (`M4`).
7. **Stronger Auth, Step-Up Security & Privacy:** Google SSO for Vendors and Shoppers; strict `amr` session-method checks blocking Shopper Email OTP sessions from entering Vendor authority on dual-role accounts; mandatory **Step-Up OTP** (session- and credential-epoch-bound 6-digit code via Resend Email) on critical vendor actions + 24h payout cooldown + independent Finance verification of changed payout destinations; app-owned **Optional Vendor TOTP MFA** (`OPTIONAL` / `VERIFIED_REQUIRED` / `RECOVERY_PENDING`); Cloudflare Turnstile bound to hostname & action; strict customer PII masking (`NCSA Law No 058/2021`).
8. **Optional Shopper Accounts + Verified-Order Ratings:** Shoppers keep guest checkout (`DR-090`) and can sign in at `/login` via **Google SSO** or 6-digit **Email OTP** for `/account` (saved Kigali pins, Favorites, serialized NCSA anonymization) and `/orders` (clean zero-PII URLs, paginated history, explicit verified guest-order claiming, server-revalidated 1-tap Reorder, and verified split Product + Shop ratings).
9. **Neza 2.0 Mall Concierge:** Public-only storefront assistant knowing approved shops, offers/bundles, consolidated delivery rules, and `/sell` onboarding—isolated via an audited public-only data projection, screening both `user` and `assistant` client history turns, rendering price/fee/cutoff/support answers via deterministic server templates & cards, and growing safely via per-locale Staff-curated `NezaKnowledgeEntry` + finite-enum zero-PII `NezaDailyCounter`.
10. **Isolated Environments & 7 Safe Shippable Releases (`M0, M1, M2, M3a, M3b, M3c, M4`):** Separate `.env.prod.local` vs `.env.staging.local`, dedicated Staging Supabase/Vercel (`M0`), strict `DR-037` pre-compatibility releases before every `CONTRACT` drop, and explicit external regulatory/provider pre-flight gates before M1 and M3b.

### 1.3 Non-Goals (Out of Scope for Phase 2 Launch)
- **Nationwide / outside-Kigali courier delivery** (`DR-050`/`DR-076` Kigali boundary remains).
- **Direct RRA VSDC / EBM fiscal API integration** (addressed cleanly by pre-M1 legal/tax review of the Seller Agreement + downloadable monthly statements).
- **Live automated pawaPay Payouts API disbursements** (`PayoutAdapter` seam ready once merchant disbursement is approved).
- **Multi-user vendor team invitation UI** (`SellerMembership` schema is team-ready; M1 exposes single `OWNER` UI only).
- **Vendor-to-shopper direct calling/chat** (Ops bridges customer inquiries to protect NCSA privacy and prevent disintermediation).
- **Shared multi-vendor "Buy Box" product merging** (each vendor owns their own listings and `/products/[slug]`).
- **Live Africa’s Talking SMS delivery** (`DR-057` remains off until provider verification completes).

### 1.4 Anti-Goals
- Disrupting live Phase 1 storefront sales, carts, payments, Shopper PWA state, or supplier obligations on `beautyboxmarket.com` (and zero accidental pushes from Staging scripts to Production!).
- Cross-tenant data exposure (IDOR across vendors, unmasked customer PII, or public `/media/[...key]` leaks before launch or after suspension).
- Unvetted/Rwanda-FDA-prohibited cosmetics, wash reviews, double withdrawals, or rollback-breaking schema drops (`42P10`).
- Violating strict production CSP (`DR-039`, zero `'unsafe-inline'`), leaking secrets/OTPs/codes in logs or client storage, losing form/OTP drafts on low-RAM Android tab eviction, or forcing Kigali phone vendors through technical jargon.

---

## 2. Canonical Domain Glossary

In **M0**, create root `GLOSSARY.md` (and synchronize [docs/agents/domain.md](../../../docs/agents/domain.md)) using exact business terminology across product, schema, code, and copy:

| Canonical Term | Exact Business Meaning (*Avoided Synonyms*) |
| --- | --- |
| **Seller** | Any legal selling entity on BeautyBOX: `FIRST_PARTY` (BeautyBOX Official, Seller #1 at Silverback Mall) or `THIRD_PARTY` (external Kigali business or individual seller). |
| **Vendor** | Strictly a `THIRD_PARTY` **Seller** (`status`: `DRAFT` → `PENDING_APPROVAL` → `APPROVED` / `REJECTED` / `SUSPENDED` / `CLOSED`) owning one active `DispatchLocation`, catalogue, `VendorOrder`s, and payout ledger. (*Avoid: merchant, partner, 3P supplier.*) |
| **Shop** | The customer-facing storefront (`/shops/[slug]`) of an active, approved **Seller**. |
| **Supplier** | Strictly a Phase 1 wholesale/consignment provider supplying `FIRST_PARTY` BeautyBOX Official stock (`commerce.suppliers` / `SupplierObligation`). Never merged with **Vendor**. |
| **Customer Order (`Order`)** | Unified shopper order (`BB-XXXX-XXXX`), holding one checkout, one pawaPay collection, one consolidated delivery quote, and unified shopper tracking. |
| **Vendor Order (`VendorOrder`)** | Per-seller fulfillment and financial slice (`BB-XXXX-XXXX-R{rev}-{sliceIndex}`) created for **both** `FIRST_PARTY` (managed seamlessly inside `/staff/orders`) and `THIRD_PARTY` sellers. |
| **Consolidated Fulfillment & Stop** | One rider trip (`Fulfillment`, `sequence = 1` default single BeautyBOX bag; `sequence = 2+` only on audited Ops `SPLIT_OVERRIDE`) consisting of one `FulfillmentStop` per active `VendorOrder`. |
| **Rider Pickup Code** | Per-stop 4-digit custody code carried by the BeautyBOX rider (from Ops's WhatsApp dispatch brief) and entered by the **Vendor** into `/vendor/orders/[id]` at physical counter handover. |
| **Undelivered Parcel Return** | Pre-delivery failure (`DeliveryState.RETURNED`) where custody returns to the BeautyBOX hub: zero 3P vendor earnings are credited, and 3P shelf stock is **never** auto-restocked until physically returned to the vendor. |
| **Customer Return (`ReturnRecord`)** | Post-delivery accepted return (7-day policy) recorded via `ReturnRecord` + `ReturnLine`: opens a `RETURN` `RefundObligation`, posts a bounded vendor `Return Adjustment`, and records explicit physical-return restock or write-off disposition. |
| **Refund Obligation & Allocation** | Immutable record of money owed to a shopper (`RefundObligation`), satisfied and proven strictly by `RefundAllocation` join rows linked to settled `Refund` payments. |
| **Vendor Ledger Entry (`VendorLedgerEntry`)** | Append-only signed RWF earning or adjustment on **3P Vendors only** (never created for `FIRST_PARTY` Seller #1), maturing after the post-delivery hold. |
| **Vendor Payout (`VendorPayout`)** | Disbursed settlement batch paying matured 3P vendor earnings through a pluggable payout method. |
| **Customer Profile (`CustomerProfile`)** | Optional shopper account (`authUserId`) holding saved Kigali delivery pins, Favorites, and self-service deletion status while preserving guest checkout (`DR-090`). |
| **Product Review & Shop Review** | Verified-delivery feedback separated into `ProductReview` (1 per delivered order item) and `VendorShopReview` (1 per delivered vendor slice). |

---

## 3. Architectural Approaches, Build-vs-Buy & Deep Module Interfaces

### 3.1 Approaches Considered

| Approach | Description | Trade-offs | Verdict |
| --- | --- | --- | --- |
| **Approach 1: Unified Modular Monolith + `Order`/`VendorOrder` Split + Deep Server Tenant Guard** | Keep one Next.js 16 app & one `commerce` Postgres schema. Keep `commerce.orders` (`Order`) as unified Customer Order and add `commerce.vendor_orders` (`VendorOrder`) beneath it. Enforce tenant isolation via server-created `VendorContext` + composite DB constraints + IDOR tests. | Fastest, safest path across M0–M4; preserves Phase 1 payment, refund, reservation, CSP, and CI pipelines via `DR-037` expand/contract migrations. | **Chosen** |
| **Approach 2: Same Monolith + PostgreSQL RLS on Every Table** | Transaction-local Postgres RLS policies across `transaction()`. | High friction with Supavisor transaction pooling (`DR-044`), existing raw SQL (`catalog.ts`, `basket.ts`, `stock.ts`), and background workers. | Rejected (optional later) |
| **Approach 3: Multi-App Monorepo (`shop` + separate `vendor` apps)** | Split codebase into shared workspace packages + multiple Next.js deployments. | Heavy upfront CI, CSP, Playwright, auth-cookie, and deploy overhead before shipping business value. | Rejected |

### 3.2 Build-vs-Buy, PWA Isolation & Supply-Chain Decisions

> **Superseded in part (17 December 2026).** The isolated seller app and its push ship in M2b, not in one M2 release (DR-155). The rules as built are DR-160 (worker, scope, caches, offline screen) and DR-161 (seller push).

| Capability | Decision | Critical Implementation Rules |
| --- | --- | --- |
| **Auth, Google SSO, Email OTP, Optional TOTP MFA** | **Pre-built:** `@supabase/supabase-js` + `@supabase/ssr` + Resend SMTP + Supabase Google OAuth. | Zero custom password/TOTP crypto. Enforce strict signed `amr` verification per persona (§6.1), PKCE, exact callback allowlists, and disabled provider-side automatic identity linking. |
| **Bot Protection** | **Pre-built:** **Cloudflare Turnstile**. | One verifier per protected endpoint (no double-redemption when Supabase Auth CAPTCHA validates natively). App-owned `siteverify` calls MUST assert expected `hostname` + `action`, consume single-use app intents on consequential actions, **fail closed**, keep independent rate limits, use env-specific keys, load script nonce + `frame-src https://challenges.cloudflare.com` ONLY on Turnstile routes, and verify `/staff/sign-in` + recovery in Staging before changing Production Auth. |
| **UI Primitives, Validation, Phones** | **Pre-built:** `radix-ui`, `zod`, `libphonenumber-js`, `lucide-react` (already installed). | Accessible WCAG 2.2 AA dialogs/drawers/sheets + strict Rwanda `+2507...` formatting. |
| **3G Client Photo & KYC Upload Pipeline** | **CSP-safe sequential Canvas/OffscreenCanvas resizer** + `sharp` server derivative finalization (`DR-041`). | **Never force `capture="environment"` on the sole `<input type="file">`** (blocks Phone Gallery & WhatsApp-downloaded RDB PDFs!). Offer `accept="image/*"` (products) / `accept="image/*,application/pdf"` (KYC), or two separate `>= 44px` buttons (`Take photo` + `Choose from phone`). Resize photos **sequentially 1-by-1**, releasing each bitmap (`bitmap.close()` / `canvas.width = 0`) to prevent low-RAM Android OOM: max `1200px` WebP/JPEG for products (~150 KB) AND max `2000px` JPEG for KYC images (~500 KB). |
| **Vendor PWA & Push Isolation (`71a468e` Collision Fix)** | **Dedicated `/vendor/sw.js` (`scope: "/vendor"`)** + `/pwa/vendor.webmanifest` (M2), completely decoupled from Shopper `src/pwa/worker.ts`. | Upstream `71a468e:src/pwa/worker.ts` calls `self.registration.unregister()` whenever all 5 shopper PWA switches (`pwa_install..pwa_push`) are `false` (`71a468e:docs/PROGRESS.md`), which would silently destroy Vendor Web Push! Therefore M2 registers an isolated `/vendor/sw.js` (`scope: "/vendor"`), never caches `/vendor/**` HTML/API/RSC data, returns only a static zero-PII `vendor-offline` reconnect shell when offline, and binds Web Push to dedicated `commerce.vendor_push_enrollments` + `commerce.vendor_push_deliveries` (`UNIQUE(enrollment_id, notification_intent_id)`). For Shopper PWA (`src/pwa/policy.ts`, `src/pwa/catalog.ts`), add `/shops` and `/shops/[slug]` in M3b using **credential-free fetches (`credentials: "omit"`) + strict public-only response schemas** (`isSellerSellable()`), `Cache-Control: private, no-store` on all private HTML/API/RSC/download/error responses, and clear private client state on sign-out/persona switch. |
| **Supply-Chain & Native Parser Gate** | Strict dependency & build hygiene (`supply-chain-risk-auditor`). | Audit lockfile & install scripts before merging any new package (noting 5 existing install-script deps in `package-lock.json` incl. Prisma, esbuild, `unrs-resolver`), check resolved-version advisories & publisher provenance, build without production secrets, and **never introduce an unvetted in-process native PDF parser into Next.js request handlers** (use an isolated worker/service per §4.3.A). |
| **Charts, Money & Order Splitting** | **Custom CSP-safe SVG/CSS visuals** (`DR-039`); **custom PostgreSQL ACID ledger & state machine**. | Zero inline `style` attributes; exact `bigint` integer math. |

### 3.3 Deep Command Module Interfaces (`codebase-design`)

Rather than leaking multi-table locking, arithmetic, and ledger orchestration across API route handlers, implement deep vertical command modules (`src/modules/`) where callers pass a server-verified actor/tenant context and validated command input, and each module internally owns **authorization + canonical lock acquisition (`DR-011`) + idempotency + exact `bigint` arithmetic + ledger/audit writes + outbox notification intents**:
- `cancelVendorOrder(ctx, cmd)` — atomic pre-pickup vendor/ops slice cancellation, exclusive stock `RELEASE`/`UNCOMMIT`, monotonic delivery-fee drop calculation, incremental `RefundObligation` creation, `PARTIAL_CANCEL` >50% check, and `PARTIAL_ORDER_CANCELLED` notification intent.
- `resolveStockHold(ctx, cmd)` — late-payment shortage resolution locking affected records canonically across all sellers, cancelling unavailable slice(s), committing surviving allocations, creating exact refund obligations, and clearing `ON_HOLD` iff 100% of surviving lines allocate.
- `acceptReturn(ctx, cmd)` — post-delivery unit-level `ReturnRecord`/`ReturnLine` creation, broken-set pro-rata net refund + largest-remainder commission clawback math, explicit physical restock/write-off handling, `RETURN` `RefundObligation`, and bounded 3P `RETURN_CLAWBACK` ledger entry (shipped financially in **M3a**, shopper UI in **M4**).
- `reservePayout(ctx, cmd)` — single serialized seller-locked transaction verifying payout eligibility & 24h cooldown, enforcing `<= 1` outstanding payout per seller, computing matured ledger balance (`bigint` signed helper), and atomically creating `VendorPayout` + `PAYOUT_DEBIT` before external transfer executes post-commit.
- `resolvePayout(ctx, cmd)` — Finance transition from `PROCESSING` / `NEEDS_REVIEW` / debited `DRAFT` to `PAID` (with required reference) or `FAILED` / `CANCELLED` + exact single `PAYOUT_REVERSAL`.
- **Internal Seams Only Until Needed:** Keep future `PAWAPAY_PAYOUT` and `SMS`/`WHATSAPP` OTP adapters as narrow internal module strategies rather than premature public abstraction layers.

### 3.4 Route & Module Surface
- **Storefront & Shopper:** `/sell`, `/shops`, `/shops/[slug]`, `/login`, `/account`, `/orders`.
- **Vendor PWA:** `/vendor` (`Home`), `/vendor/orders` & `/vendor/orders/[vendorOrderId]`, `/vendor/products` & `/vendor/products/new` & `/vendor/products/[productId]`, `/vendor/promotions`, `/vendor/money`, `/vendor/shop`, `/vendor/(auth)/{sign-in,forgot-password,reset-password,mfa}`.
- **Staff:** `/staff/vendors`, `/staff/moderation`, upgraded `/staff/orders`, `/staff/finance`, `/staff/settings`.
- **APIs (`/api/v1/`):** `/vendor/**`, `/vendors/register/**`, `/shops/**`, `/orders/[orderId]/reviews`, `/account/**`, `/staff/vendors/**`, `/staff/moderation/**`, `/staff/payouts/**`, `/staff/returns/**`, `/staff/neza-knowledge/**`.

---

## 4. Data Model, Schema Evolution & Database Invariants (`DR-037`)

### 4.1 Multi-Vendor Order, Fulfillment & Money Flow
```mermaid
flowchart TD
  Cart["Cart (1..4 Shops + Bag Cap)"] --> Quote["DeliveryQuote (Primary Leg + Extra-Stop Fee)"]
  Quote --> Order["Customer Order BB-XXXX-XXXX (1 Checkout, 1 pawaPay Prompt, 1 Receipt)"]
  Order --> VO1["VendorOrder BB-XXXX-XXXX-R1-1 (Shop A + Exact BigInt Commission)"]
  Order --> VO2["VendorOrder BB-XXXX-XXXX-R1-2 (Shop B + Exact BigInt Commission)"]
  VO1 --> Stop1["FulfillmentStop 1 (Vendor Enters Rider Pickup Code)"]
  VO2 --> Stop2["FulfillmentStop 2 (Vendor Enters Rider Pickup Code)"]
  Stop1 --> Bag1["Fulfillment seq=1 (Consolidated BeautyBOX Bag -> SHIPPED Together)"]
  Stop2 --> Bag1
  Bag1 -->|Delivered Confirmed At + Tiered Hold| Earn["3P VendorLedgerEntry Credits -> reservePayout() -> VendorPayout"]
  VO2 -->|Pre-Pickup OOS / Cancel| Obl["Incremental RefundObligation -> Verified RefundAllocation"]
```

### 4.2 Zero-Downtime `DR-037` Rollback-Safe Expand/Contract Sequence & Unified Media Gate

> **Superseded in part (17 December 2026).** The M2 dual-write of first-party Vendor Orders and `primary_seller_id` shipped in M2a: DR-156 (slices on every order revision) and DR-157 (the `orders_fill_primary_seller` trigger instead of a repeat backfill). DR-158 adds the rule that a job type ships with a deferring handler one release before it is first enqueued.

1. **Rollback-Safe Compatibility Before Every `CONTRACT` Migration (`DR-037`):**
   - `AGENTS.md` requires applying migrations to `PRODUCTION` via `hosted-migrate.ts` *before* merging to `main`, and `RELEASE-CHECKLIST.md` requires Instant Rollback compatibility with the live build.
   - **Collision Prevented:** `src/modules/fulfillment/commands.ts:151` executes `tx.fulfillment.upsert({ where: { orderId: order.id } })` (`ON CONFLICT (order_id)`). Dropping `Fulfillment.orderId @unique` in the same deploy that rewrites `commands.ts` crashes live `START_PREPARATION` with Postgres **`42P10`** and breaks rollback! Similarly, dropping `sellers_one_active` / `dispatch_locations_one_active` before live builds scope queries by seller/location exposes unscoped queries on rollback.
   - **Mandatory Phased Sequence:**
     - **M0 (Live Prep):** Ship `isSellerSellable()` query scoping on catalog/cart/products/delivery, switch fulfillment queries/upserts to composite `(orderId, sequence = 1)`, add nullable-safe readers (`Order.sellerId`, `MediaUpload`), AND expand only M0/M1 foundation tables. Confirm M0 live on `main`!
     - **M1 (`CONTRACT` #1):** Only *after* M0 compatibility code is live, drop `sellers_one_active` and `dispatch_locations_one_active` in favor of `dispatch_locations_one_active_per_seller`. Expand M1 vendor onboarding/KYC tables.
     - **M2 (`Dual-Write + Drain`):** Inside `upsertOrderSnapshot` ([start-payment.ts:278](../../../src/modules/payments/start-payment.ts#L278)), dual-write 1P `VendorOrder` on **every** `snapshotRevision` (new checkouts AND retried unpaid Phase 1 orders); deploy M3 background job handlers early (since `OutboxJob` marks unknown handlers `NEEDS_REVIEW`) while `marketplaceEnabled=false`; expand M2 product-moderation/push tables.
     - **M3a (Financial Core Behind Flag):** Run idempotent backfill + reconciliation check (`0` orders/revisions missing active `VendorOrder`); expand `ReturnRecord`/`ReturnLine`, `RefundObligation`/`RefundAllocation`, and `VendorLedgerEntry`/`VendorPayout` tables; validate financial engine on `FIRST_PARTY` + synthetic 3P test orders while `marketplaceEnabled=false`.
     - **M3b (`CONTRACT` #2 + Public Launch):** Drain any M2 workers, apply `CONTRACT` drop of `fulfillments_order_id_key` (`Fulfillment.orderId @unique` replaced by `(orderId, sequence)` — compatible with live M0+ composite fulfillment writers!), and enable multi-vendor UI/checkout (`marketplaceEnabled=true`).
     - **M4:** Expand customer profile/address/favorite/review tables cleanly in M4 (never cluttering M0 `PRODUCTION` schema prematurely).
   - **Non-Concurrent Index Discipline (`hosted-migrate.ts:90`):** [hosted-migrate.ts:90](../../../scripts/ops/hosted-migrate.ts#L90) runs each migration inside one transaction and forbids `CONCURRENTLY`. Separate index additions on **newly created tables** (instant) from indexes on **existing populated tables** (`products`, `order_lines`, `fulfillments`, `refund_cases`); benchmark index lock duration on Staging with representative row counts (`>10k` synthetic rows) and prepare a reviewed resumable concurrent-index runbook if any populated-table index exceeds the lock timeout budget.

2. **Unified Eligibility Gate & Second Media Path Fix (`isSellerSellable()` + `/media/[...key]`):**
   - Enforce **one canonical server predicate `isSellerSellable(seller, settings)`** everywhere: `catalog.ts` (`JOIN commerce.sellers`), `/products/[slug]`, `basket.ts`, Buy Now, `offers.ts`, `bundles.ts`, checkout, `start-payment.ts`, Neza search, `src/modules/media/publication.ts` (`wantsPublic()`), **AND direct media reads at `/media/[...key]` (`src/app/media/[...key]/route.ts:14` + `src/modules/media/uploads.ts:227`)**!
   - When `settings.marketplaceEnabled === false`, only `FIRST_PARTY` products/photos/offers/bundles are publicly readable via `/products`, `/media/[...key]`, or CDN (`product-photos`). Keep vendor/staff media previews behind separate authenticated `private, no-store` routes.
   - **Durable Media Sync Reconciliation:** Whenever `marketplaceEnabled`, `seller.status`, `seller.isPaused`, or `product.moderationState` changes, enqueue durable paginated **`MEDIA_PUBLIC_SYNC`** outbox batches publishing approved objects or removing suspended/hidden objects from `product-photos` + CDN cache-bust (SLA: `≤ 15 minutes` from vendor suspension to CDN/direct removal).

3. **Five Existing Schema Constraints Preserved Cleanly:**
   - `ActorType`: add `VENDOR`.
   - `MediaUpload`: nullable `createdByStaffId`, nullable `createdByAuthUserId` and `sellerId`, exclusive attribution constraint (`CHECK`), plus `MediaPurpose.VENDOR_KYC` & `MediaPurpose.SHOP_BRANDING`.
   - `Order.originLocationId/Version/Label/Lat/Lng`: remain `NOT NULL` (snapshotting the primary farthest seller origin), `Order.sellerId` becomes nullable, additive `Order.primarySellerId` preserves Phase 1 attribution, historical `OrderLine` rows stay 100% immutable (`order_lines_immutable`).
   - `Product.dataOrigin` & `InventoryLot.dataOrigin`: real 3P data writes `VERIFIED` (protected by `products_production_publication`).
   - `Notification`: keep `commerce.notifications` order-scoped (`PARTIAL_ORDER_CANCELLED` with per-slice `intentKey`) + add `commerce.vendor_notifications` + `commerce.vendor_push_enrollments` / `commerce.vendor_push_deliveries`.

### 4.3 Detailed Schema & Money Invariants

#### A. Sellers, Quarantined KYC, Memberships & Pickup Schedule
- **`Seller` (expanded):** `type` (`FIRST_PARTY`, `THIRD_PARTY`), `slug @unique`, `status` (`DRAFT`, `PENDING_APPROVAL`, `APPROVED`, `REJECTED`, `SUSPENDED`, `CLOSED`), `entityType` (`REGISTERED_BUSINESS`, `INDIVIDUAL`), `name` (`2..60` chars), `bio` (`0..240` chars), `neighborhood`, `logoStorageKey`, `bannerStorageKey`, `isPaused`, `pauseReason`, `trustedAutoPublish Boolean @default(false)` (editable ONLY by `ADMIN`), `commissionBpsOverride` (`0..5000`), `payoutHoldActive Boolean @default(false)`, `payoutMethod`, `payoutDestinationEncrypted`, `payoutDestinationMasked`, `payoutAccountHolderName`, `payoutDestinationVersion Int @default(1)`, `payoutAccountUpdatedAt`, `payoutDestinationVerifiedAt` (Staff Finance check timestamp), `businessTinEncrypted`, `contactPhoneEncrypted`, `contactPhoneMasked`, `contactEmail`, `agreementVersion`, `agreementAcceptedAt`, `agreementAcceptedByAuthUserId`, `reviewedByStaffId`, `reviewedAt`, `reviewNote`, `shopRatingSum Int @default(0)`, `shopRatingCount Int @default(0)`, `version`, `updatedAt`.
- **`SellerMembership` (`commerce.seller_memberships`):** `id`, `sellerId`, `authUserId @unique` (1 shop per vendor login in M1), `email`, `displayName`, `role` (`OWNER`), `isActive`, `mfaState` (`OPTIONAL | VERIFIED_REQUIRED | RECOVERY_PENDING`), `credentialEpoch Int @default(1)`, `roleVersion`, `version`, timestamps.
- **`SellerKycDocument` (`commerce.seller_kyc_documents` — Quarantined + Immutable Storage):**
  - Separate private **`kyc-quarantine`** staging bucket from immutable server-minted **`kyc-reviewed`** storage (`adapters/storage/supabase.ts:40` pre-signed URLs remain overwrite-enabled for 2 hours, so approved documents must NEVER stay at user-writable keys!).
  - Validate magic bytes + size (`≤ 10 MB`); decode & re-encode KYC images with strict pixel/memory caps (`≤ 2000px` JPEG); process `%PDF-` uploads inside a **resource-bounded, network-isolated worker** producing flattened static PNG/JPEG page review artifacts by default (avoiding active PDF script/object risk in Staff browsers); store the immutable artifact **SHA-256 digest** on `SellerKycDocument` (`artifactDigestSha256`) and bind Staff `APPROVE` to exact matching digests!
  - Authorize metadata before reading storage bytes, audit every access (`VENDOR_KYC_VIEWED`), serve strictly with `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`, `Content-Disposition: attachment`, and purge abandoned `DRAFT`, superseded, and `REJECTED` (`90 days`) artifacts with failure reconciliation.
- **`DispatchLocation`:** Required `addressText` (`5..200` chars: building, floor, shop #, landmark), GPS `lat`/`lng`, weekly Kigali schedule `hours` (`timezone: "Africa/Kigali"`); Seller #1 retains 24/7 (`DR-058`).
- **Vendor Lifecycle Matrix:**
  - *Paused (`isPaused`):* hidden from public mall, Neza, and CDN (`MEDIA_PUBLIC_SYNC`); open carts show `"Unavailable"`; paid in-flight `VendorOrder`s proceed to delivery & payout.
  - *Suspended (`SUSPENDED`):* hidden immediately + CDN purge within 15 min; open unpaid checkouts invalidated; un-collected 3P `VendorOrder`s set `ON_HOLD` and auto-raise an urgent Ops multi-vendor queue item with 1-click **"Cancel suspended slice & dispatch rest"** (never stranding Shop A's items!); payout/profile edits blocked + `payoutHoldActive` checked.
  - *Rejected (`REJECTED`):* displays Staff `reviewNote` + affected section + remaining resubmits (rate-limited).
  - *Relocated (pickup pin edit):* Step-Up OTP + increments `DispatchLocation.version` (invalidating stale `DeliveryQuote`s at `startPayment`); paid orders retain original origin snapshot & notify Ops.
  - *Closed (`CLOSED`):* blocked if active `VendorOrder`s remain, **OR if net vendor balance `< 0` (`F3`)**, OR while post-delivery return window of latest delivered order hasn't settled; retains read-only ledger/statements permanently.

#### B. Session-Bound Step-Up OTP & Inverted Rider Pickup Code
- **`StepUpChallenge` (`commerce.step_up_challenges`):** `id`, `actorAuthUserId`, `sessionId` (live Supabase session ID), `credentialEpoch` (from `SellerMembership`), `sellerId`, `action`, `resourceId`, `expectedVersion`, `channel` (`EMAIL`), `codeMac` (HMAC-SHA256 keyed secret — never plaintext/unsalted hash), `boundPayloadHash` (normalized mutation payload incl. masked payout destination), `attempts` (`0..5`), `expiresAt` (`10 min`), `consumedAt`, `createdAt`.
  - **Atomic & Pool-Safe Guarantees:**
    1. Issuance expires prior superseded open challenges for the same `(sellerId, action)` and enforces cross-challenge rate caps (`≤ 5` sends / 30 min, `≤ 15` failures / hour).
    2. Failed verification increments `attempts` cleanly **outside** outer multi-table locks (protecting the 3-connection Supavisor pool and never rolling back attempt counts!).
    3. Valid verification atomically claims `StepUpChallenge` (`consumedAt = now() WHERE consumed_at IS NULL AND attempts < 5 AND expires_at > now() AND session_id = ... AND credential_epoch = ...`), applies the DB mutation + optimistic version increment, and logs an audit event inside **one ACID transaction**.
    4. Payout edits immediately notify the **previously verified** email/phone contact, invalidate any existing `DRAFT` `VendorPayout`, start the **24h payout cooldown**, and require **Finance `payoutDestinationVerifiedAt`** confirmation (checking KYC holder-name match) before `reservePayout()` / payout release can execute!
    5. Expose `GET /api/v1/vendor/step-up/active?action=...` so low-RAM Android tab reloads during Gmail switching resume the active OTP entry smoothly.
- **Inverted 4-Digit Rider Pickup Code on `FulfillmentStop` (Zero Ops Phone-Relay Bottleneck):**
  - Store `pickupCodeHash` + `pickupCodeEncrypted` (`encryptField`, AES-256-GCM, cleared when stop hits `COLLECTED`) on **`FulfillmentStop`** (enabling automatic clean code regeneration if Ops reassigns a rider).
  - **Field flow:** Ops clicks 1-tap `Copy WhatsApp Dispatch Brief`, which includes each stop's 4-digit Rider Pickup Code → Moto rider visits Shop A, speaks the 4 digits at the counter → **Vendor types the 4 digits into `/vendor/orders/[vendorOrderId]`** (locked after 5 wrong guesses, escalating to Ops) to confirm physical custody (`FulfillmentStop` → `COLLECTED`). `/staff/orders` keeps audited `OPS_PICKUP_OVERRIDE` for rare phone-offline handovers.

#### C. Catalog, Rwanda FDA Moderation, Stock Floor & Relational DB Tenant Integrity
- **`Product` (expanded):** `moderationState` (`NOT_REQUIRED`, `PENDING_REVIEW`, `APPROVED`, `REJECTED`, `SUSPENDED`), `moderationNote`, `moderatedByStaffId`, `moderatedAt`, `title` (`3..120` chars), `productRatingSum`, `productRatingCount`.
  - **Rwanda FDA Moderation Criteria:** Require clear ingredient/expiry/batch label photo on skincare/cosmetics; prohibit hydroquinone, mercury, unregistered steroids, and medical claims. `trustedAutoPublish` defaults to `false` and only `ADMIN` (`vendors.configureCommercial`) may toggle it.
  - `[Architect/PM call]` Non-trusted 3P edits to `title`/`description`/`brand`/`categoryId` immediately return `moderationState` to `PENDING_REVIEW`, gated behind an upfront confirmation banner warning the vendor their item will pause until Staff re-approves (typically `< 2 hours`); stock/price edits apply live immediately.
- **`InventoryLot.isVendorManaged` & Exclusivity:** Quick vendor `+ / −` and direct restock post `InventoryMovement` (`ActorType.VENDOR`), floored at `reservedQty + committedQty`. **Hard Rule:** 3P `InventoryLot`s MUST enforce **`supplier_id IS NULL`** (`reservations.ts` creates 1P `SupplierObligation`s whenever `supplierId` is non-null!).
- **`Bundle.sellerId`:** Non-null after backfill to Seller #1; 3P bundles (`2..6` approved products) enforce same `sellerId`.
- **DB-Level Relational Tenant Ownership (Since Postgres `CHECK` Cannot Span Tables):** Enforce matching `seller_id`, `order_id`, and `snapshot_revision` via **composite foreign keys or protected `BEFORE INSERT/UPDATE` triggers** on:
  1. `order_lines` → `vendor_orders (order_id, snapshot_revision, seller_id)`
  2. `fulfillment_stops` → `fulfillments (order_id, id)` & `vendor_orders (order_id, id)`
  3. `inventory_lots` → `variants` / `products (seller_id)` & `dispatch_locations (seller_id)` (plus `supplier_id IS NULL` when 3P)
  4. `bundle_items` → `bundles (seller_id)` & `products (seller_id)`
  5. `vendor_ledger_entries` → matching `(seller_id)` against linked `vendor_order_id`, `return_record_id`, `vendor_payout_id`.
  Block parent ownership updates that would orphan children.

#### D. Multi-Origin Delivery, State Machines, Kigali Cutoff/Capacity, Exact `bigint` Math & Split Fulfillment
- **Multi-Origin `BandsRoutingAdapter` Refactor:** Refactor `src/adapters/routing/bands.ts` (currently hardcodes Silverback Mall!) and unify exact `>= 20 km` boundary handling with `src/modules/delivery/bands.ts`.
- **Kigali Same-Day Cutoff & Inter-Vendor / Bag Capacity Guardrails:**
  - Default `sameDayCutoffKigali = "16:30"` + `shopClosingBufferMinutes = 60` (`vendorAcceptSlaMinutes = 30` + rider dispatch margin). Same-day promise applies **only when `now <= sameDayCutoffKigali` AND every cart shop has `>= 60 min` remaining before today's close in `Africa/Kigali`**; otherwise storefront, `/cart`, and `/checkout` clearly promise **"Next morning in Kigali"**.
  - Add configurable **bag-wide moto parcel limit** (`maxBagTotalUnits`, `maxBagBulkyItems`) summed across all shops in `/cart` & `quoteDelivery()`.
  - Add configurable **inter-vendor spread guardrail** (`maxInterVendorSpreadKm`, default `12 km`, or automatic multi-stop route surcharge alert in Ops) + operational policy that riders carry folded BeautyBOX-branded seal bags from shift start so multi-shop pickup stays strictly point-to-point without returning to Silverback Mall unless a 1P item is in the order.
  - **15-Minute Early Ops Nudge:** With SMS off (`DR-057`), if a paid 3P `VendorOrder` remains unacknowledged at `15 open minutes` (halfway to the 30-min SLA), alert Ops so staff can WhatsApp/call the vendor proactively.
- **`DeliveryQuote` & `DeliveryQuoteLeg`:** Snapshot immutable `legBandFeeRwf` and `distanceMetres` per seller leg on `DeliveryQuoteLeg`, plus `primaryBandFeeRwf`, `extraStopFeeRwf`, `extraStopRateRwf` on `DeliveryQuote`. Revalidate every leg's `originVersion` and `DispatchLocation.isActive` at `startPayment`.
- **`Order` & `VendorOrder` State Machines (Exact Enums):**
  - `Order`: nullable `sellerId`, non-null `primarySellerId`, `customerProfileId`, `primaryDeliveryRwf`, `extraStopDeliveryRwf`, `effectiveDeliveryRwf`, `extraStopRateRwfSnapshot`, `isDeliveryOverridden`, `estimatedDeliveryWindow`. Keep `products_rwf / delivery_rwf / total_rwf` immutable (`orders_amounts` check).
  - **`VendorOrderState`:** `AWAITING_PAYMENT` (created inside `upsertOrderSnapshot` at `startPayment`, hidden from `/vendor`) → `PAID_PENDING_ACCEPT` (on `applyVerifiedSuccess` for 3P; `FIRST_PARTY` transitions immediately to `ACCEPTED` managed in `/staff/orders` with no Vendor PIN ceremony) → `ACCEPTED` → `READY_FOR_PICKUP` → `PICKED_UP` → `IN_TRANSIT` → `DELIVERED` | `CANCELLED_BEFORE_PICKUP` | `ON_HOLD`.
  - **`FulfillmentStopState`:** `PENDING_PACK` → `READY_FOR_PICKUP` → `COLLECTED` → `CANCELLED`.
  - **Allocation & `reconciliation.ts:106` Custody Rule:** Marking an individual `FulfillmentStop` `COLLECTED` records `pickedUpAt` on that stop while allocations stay `COMMITTED`; dispatching the consolidated `Fulfillment` (`HAND_OVER` → `DISPATCHED`) atomically transitions all active stops' allocations `COMMITTED -> SHIPPED` together (`SHIPPED_WITHOUT_DISPATCH` in `reconciliation.ts:106` never misfires!).
- **Exact `bigint` & Deterministic Largest-Remainder Math (`money.ts`):**
  - Compute `VendorOrder` commission via exact `bigint` `(subtotalRwf * commissionBps + 5000n) / 10000n` (zero float rounding error!).
  - Distribute that exact integer `commissionRwf` across `OrderLine`s and units using **deterministic largest remainders** (ordered by `orderLine.id ASC`), persisting or pinning the versioned deterministic rule so full/partial unit returns never diverge by ±1 RWF across lines or units. Add a checked signed-RWF helper (`SignedRwf`) for ledger balances without weakening existing `assertRwf` (`money.ts:6`).

#### E. Hardened Ledger, Atomic `reservePayout()`, Server-Timestamped Hold, `DR-043`-Safe Refunds & M3a Returns
- **`VendorLedgerEntry` (`forbid_mutation` + `REVOKE UPDATE, DELETE`):**
  - Strictly `THIRD_PARTY` vendors only (`FIRST_PARTY` excluded via DB trigger + service check).
  - Strict `dedupeKey`: `earning:{vendorOrderId}`, `clawback:{returnRecordId}:{vendorOrderId}`, `payout-debit:{payoutId}`, `payout-reversal:{payoutId}` (at most 1 reversal per debited payout).
  - **Server-Timestamped Tiered Hold Maturity (`168h` New Vendors / `48h` Trusted Vendors, Hold-Bypass Fix):** Store both operational `occurredAt` and **immutable server confirmation timestamp `deliveredConfirmedAt`** + `payoutHoldHoursSnapshot` (`168` for non-trusted vendors matching the 7-day customer return policy; `48` for `Trusted Vendor`s, configurable via `newVendorPayoutHoldHours` / `trustedPayoutHoldHours` in `SettingsVersion`) on `Fulfillment`/`VendorOrder`; set `VendorLedgerEntry.availableAt = deliveredConfirmedAt + payoutHoldHoursSnapshot` exclusively from server confirmation time. Require chronological bounds on delivery confirmation + audited exception flow.
  - `clawbackOffsetRwf` is display-only metadata; available balance sums matured credits + all debits.
- **`VendorPayout` (`DRAFT` → `PROCESSING` → `PAID` | `NEEDS_REVIEW` | `FAILED` | `CANCELLED`):**
  - **Atomic `reservePayout()` + Partial Unique Index:** Lock `Seller` row (serializing all ledger mutations for that seller), recompute matured available balance (`>= minPayoutRwf`), verify `!payoutHoldActive`, `payoutDestinationVersion` match, `payoutAccountUpdatedAt <= now - 24h`, AND `payoutDestinationVerifiedAt >= payoutAccountUpdatedAt`, then atomically insert `VendorPayout` + `PAYOUT_DEBIT` under `CREATE UNIQUE INDEX vendor_payouts_one_outstanding_per_seller ON "commerce"."vendor_payouts" (seller_id) WHERE state IN ('DRAFT', 'PROCESSING', 'NEEDS_REVIEW');`. Execute external transfer ONLY *after commit* using the immutable destination snapshot. Reverse once via `PAYOUT_REVERSAL` only on confirmed failure or cancelled debited draft. Uncertain transfers enter `NEEDS_REVIEW` preserving the debit until Finance resolves with proof reference (`PAID`) or reversal (`FAILED`).
  - Dual-staff creator vs approver separation enforced when `≥ 2` Finance/Admin staff exist (audited `ADMIN` solo override note during early launch).
- **Post-Delivery Customer Returns (`ReturnRecord` / `ReturnLine` — Financial Engine in `M3a`, Shopper UX in `M4`):**
  - Unit-level partial returns (`1..line.quantity`), handling broken bundle returns using [bundle-price.ts](../../../src/lib/bundle-price.ts#L55-L60) pro-rata net line amounts (or forfeited-bundle-discount rule computed from cumulative returned units vs ordered bundle set under locked `VendorOrder`), exact largest-remainder commission clawback bounded `<= vendorOrder.vendorNetRwf`, and explicit physical-return disposition (`RETURNED_RESTOCK` vs `DAMAGED_WRITEOFF`, never implicitly mutating stock until physically inspected/returned).
- **`RefundObligation` & `RefundAllocation` (`DR-043` Safe!):**
  - **`DR-043` Preservation Fix:** **Do NOT alter SQL `enforce_refund_budget` to count `FAILED + NEEDS_REVIEW`!** Keeping `DR-043`'s trigger intact ensures contradictory late provider callbacks always commit cleanly instead of rolling back evidence. Enforce the stricter reservation in application approval logic (`holdsRefundBudget()`), automatically freeze further approvals on that receipt, and alert Finance on any excess exposure.
  - `commerce.refund_obligations`: `id`, **`caseId`**, `orderId`, `receiptId`, `vendorOrderId?`, `returnRecordId?`, `source` (`PARTIAL_CANCEL`, `FULL_CANCEL`, `RETURN`, `OVERPAYMENT`, `MISMATCH`, `GOODWILL`, `SHORTFALL_PLATFORM`), **`vendorClawbackRwf Int @default(0)`**, **`platformFundedRwf Int @default(0)`** (exact integer split replacing fuzzy `'SHARED'`), `amountRwf`, `dedupeKey @unique`, `createdAt`.
  - **Incremental Residual Cancel & Shortfall Path:** Final slice cancel never mutates an earlier immutable `PARTIAL_CANCEL` obligation; it computes remaining unallocated receipt liability and inserts ONLY the **incremental residual `FULL_CANCEL` obligation**. If an earlier discretionary goodwill refund already consumed receipt headroom needed by a mandatory cancel/return, record an explicit `SHORTFALL_PLATFORM` reconciliation path so shoppers are made whole without corrupting budget triggers.
  - **Intended vs Verified Settlement Allocations:** `commerce.refund_allocations` records intended `(refundId, obligationId, intendedAmountRwf)` and verified actual settlement `verifiedAmountRwf` (aligned with [refunds.ts:294](../../../src/modules/refunds/refunds.ts#L294) actual-amount reconciliation and `MISMATCH` blocks). `closeCaseIfDone()` requires zero unresolved `MISMATCH` / `FAILED + NEEDS_REVIEW` refunds AND 100% of open case obligations satisfied by `verifiedAmountRwf`.
  - **One Open Case Constraint:** `CREATE UNIQUE INDEX refund_cases_one_open_per_receipt ON "commerce"."refund_cases" (receipt_id) WHERE state = 'OPEN';`.

#### F. Canonical Lock Order (`DR-011`), Runtime Grants (`DR-009`) & Mandatory Indexes

- **Canonical Lock Order (`DR-011`):**
  `checkout` → `cart` → `guest_session` → `order` → `order_access_links (ASC id)` → `order_sessions (ASC id)` → `vendor_orders (ASC id)` → `fulfillments (ASC id)` → `fulfillment_stops (ASC id)` → `payment_attempt` → `reservation` → `allocations` → `inventory_lots (ASC id across ALL sellers globally)` → `payment_receipt` → `refund_cases` → `refund_obligations` → `refunds (ASC id)` → `operations` → `sellers (ASC id)` → `vendor_payouts (ASC id)`.
  *(Centralize aggregate locking, refactor existing inversions in `outcomes.ts:290`, `private-links.ts:71`, `staff-payment`, `reconcile.ts`, and `refunds.ts`, and set transaction-local `lock_timeout` + `statement_timeout` with bounded `55P03` retry.)*
- **Runtime Grants (`DR-009` + Row-Lock Compatibility):**
  `forbid_mutation` trigger + `REVOKE UPDATE, DELETE` on `vendor_ledger_entries`, `refund_allocations`, `return_records`, `return_lines`. On `refund_obligations`, either serialize locking exclusively through mutable parent `refund_cases` / `payment_receipts` OR retain `UPDATE(id)` grant alongside `forbid_mutation` trigger ([0001_invariants.sql:169](../../../prisma/sql/0001_invariants.sql#L169) pattern, verified as `beautybox_runtime`). `DELETE` remains granted ONLY on `cart_lines`, `rate_limit_buckets`, `launch_signups` (`DR-045`), `customer_favorites`, `customer_addresses`.
- **11 Required Composite & Partial Indexes (Validate with `EXPLAIN (ANALYZE, BUFFERS)` on Staging):**
  1. `vendor_orders`: `(seller_id, state, created_at DESC, id)`
  2. `vendor_orders`: `(sla_deadline_at, id) WHERE state IN ('PAID_PENDING_ACCEPT', 'ACCEPTED')`
  3. `vendor_ledger_entries`: `(seller_id, available_at, id)` and `(vendor_order_id, type)`
  4. `vendor_payouts`: `(state, created_at, id)` + unique partial `(seller_id) WHERE state IN ('DRAFT', 'PROCESSING', 'NEEDS_REVIEW')`
  5. `refund_allocations`: unique `(refund_id, obligation_id)` and `(obligation_id, refund_id)`
  6. `refund_obligations`: `(case_id, id)` and `(receipt_id, id)`
  7. `return_lines`: `(order_line_id, return_record_id)`
  8. `fulfillment_stops`: `(fulfillment_id, sequence)` and unique partial `(vendor_order_id) WHERE state <> 'CANCELLED'`
  9. `delivery_quote_legs`: unique `(quote_id, seller_id)`
  10. `products`: `(seller_id, publish_state, moderation_state, updated_at DESC, id)`
  11. `step_up_challenges`: `(actor_auth_user_id, action, expires_at) WHERE consumed_at IS NULL`

---

## 5. Multi-Vendor Cancellation & Stock Recovery Math

1. **Pre-Pickup Cancel of Slice (`1-of-N` `VendorOrder`):**
   - **Mutually Exclusive Stock Transition (Double-Release Fix):** If order inventory is still in active `Reservation`, execute **`RELEASE`**; if already `COMMITTED` allocation, execute **`UNCOMMIT` ONLY** (NEVER `UNCOMMIT + RELEASE`!), transition allocation to `RELEASED`, and void any 1P `SupplierObligation`s. If `FulfillmentStop` is already `COLLECTED`, block self-service cancellation ([operations.ts:109](../../../src/modules/operations/operations.ts#L109)) and route to Ops custody recovery.
   - **Monotonic Remaining Delivery Fee Guard:**
     - If `isDeliveryOverridden === false`: `newDeliveryRwf = active.length > 0 ? Math.max(...active.map(v => v.legBandFeeRwf)) + extraStopRateRwfSnapshot * (active.length - 1) : 0`.
     - If `isDeliveryOverridden === true` (`>= 20 km` manual Staff fee): `[Architect/PM call]` keep agreed override fee until `0` active slices remain.
     - `deliveryDropRwf = Math.max(0, order.effectiveDeliveryRwf - newDeliveryRwf)`; update `order.effectiveDeliveryRwf = newDeliveryRwf` (`orders.products_rwf / delivery_rwf / total_rwf` stay untouched).
   - **Incremental Obligation:** Create `RefundObligation` for `vendorOrder.subtotalRwf + deliveryDropRwf` (using `dedupeKey = partial-cancel:${vendorOrder.id}:${order.snapshotRevision}`). If `active.length === 0`, mark `Order.state = CANCELLED` and record ONLY the remaining unallocated receipt balance via incremental `FULL_CANCEL` obligation (or `SHORTFALL_PLATFORM` if discretionary goodwill consumed headroom).
2. **Post-Delivery Return (`acceptReturn` in `M3a`):** Unit net total + pro-rata bundle rule + bounded `RETURN_CLAWBACK` debit.

---

## 6. Security, Identity, MFA, Privacy & Supply-Chain Architecture

### 6.1 Three Strictly Enforced Identity Boundaries & Supabase Auth Pre-Flight

> **Superseded in part (17 December 2026).** The Marketplace Vendor row below is narrowed. In M1 sellers sign in with e-mail and password only, and an `oauth` session is refused (DR-154). Google sign-in arrives in M2b behind `VENDOR_GOOGLE_SIGN_IN`, with no account linking in either direction: a seller signs in the way they signed up (DR-162). The `amr` value for Google is `oauth` with `google` in the signed provider list, not `google`.

| Persona | Allowed Auth Methods | Server Authority Table | Session & Method Guard |
| --- | --- | --- | --- |
| **BeautyBOX Staff** (`/staff`) | Invite-only Email + Password | `commerce.staff_members` | `SupabaseStaffVerifier` verifies `aal === 'aal2'` **AND `amr` includes both `password` and `totp`**. Strictly zero email/identity overlap with Vendors/Shoppers (`staff/members.ts` rejects any shared email; see `F4` on separate Staff Auth issuer vs strict `amr`). |
| **Marketplace Vendor** (`/vendor`, `/sell`) | **Google SSO** OR Email + Password | `commerce.seller_memberships` | **MUST enforce signed `amr` containing `password` or `google`** (plus `totp` if `mfaState !== 'OPTIONAL'`)! **Shopper Email OTP (`otp`) sessions are strictly DENIED access to `/vendor` even if the same user holds both personas.** PKCE + exact callback allowlists + server-bound intended persona. |
| **Shopper** (`/login`, `/account`, `/orders`) | **Google SSO** OR 6-digit **Email OTP** (guest checkout intact) | `commerce.customer_profiles` (`deletedAt IS NULL`) | `otp`, `google`, or `password` verified email; zero access to `/vendor` or `/staff`. |

- **Hosted Supabase Auth Migration Gate (Pre-M1):** Currently Production Supabase sets `disable_signup: true` (`Confirm email: off`). Before M1 opens `/sell`, configure on Staging first (then Production): `disable_signup: false` + **`Confirm email: true`** + disable unsafe provider auto-linking + leaked-password protection + exact redirect allowlists for `/sell/**`, `/vendor/**`, `/login` — **OR** keep `disable_signup: true` with server-proxied Turnstile-verified Auth Admin signup endpoints (tested in Staging against `/staff` sign-in & recovery).
- **`proxy.ts` Boundary & Caching Privacy:** Refresh Supabase cookies on `/staff/*`, `/vendor/*`, `/sell/*`, `/login`, `/account/*`, `/orders/*`, keeping `/` / `/shop` / `/shops` / `/products` edge-cacheable. Emit `Cache-Control: private, no-store` on **every** private HTML, API, RSC, download, and error response, and wipe private client memory/storage caches on sign-out or persona switch.
- **Explicit-Only Guest Order Claiming:** Never auto-link guest orders by email match (`Order.recipientEmail`). Claim into `/orders` ONLY via authenticated user clicking `"Save to my account"` backed by live unrevoked `OrderSession` / `GuestSession` proof or fresh `POST /api/v1/order-access/lookup` phone+order verification.
- **Serialized Non-Destructive NCSA Shopper Deletion:** Block if open orders/refunds exist; write a durable **`IdentityDeletionReservation`** blocking new `SellerMembership`/`StaffMember` provisioning while deletion runs; prefer retaining the Auth identity cleanly when a `SellerMembership` exists (`Vendor shop stays active`); anonymize `CustomerProfile` & purge saved addresses/favorites; enqueue `AUTH_USER_DELETE` (with idempotent retries) ONLY after rechecking under lock that zero Staff and zero Vendor memberships exist.

### 6.2 Deep Tenant Isolation, App-Owned Vendor MFA & KYC Security
- **Server-Created `VendorContext` & Projections:** `requireVendor(req)` returns a server-minted, seller-scoped context consumed by vendor repositories (never accepting arbitrary `sellerId` parameters from callers); all vendor serializers return **vendor-only projections** omitting parent `Order` totals, competing slices, customer phone, email, and home GPS coordinates. **Two-tenant IDOR denial suite is a mandatory M1 gate** (extended through M4).
- **App-Owned Vendor MFA State (`mfaState`):** Store `OPTIONAL | VERIFIED_REQUIRED | RECOVERY_PENDING` + `credentialEpoch` in Postgres. Direct provider-side factor unenrollment or transient provider errors NEVER silently downgrade an opted-in account back to `aal1`; interrupted setup never locks out a vendor. `ADMIN` `VENDOR_MFA_RESET` revokes all active Supabase sessions & Step-Up challenges, increments `credentialEpoch`, sets `RECOVERY_PENDING` + temporary `payoutHoldActive`, notifies the verified owner, and clears hold only after verified re-enrollment.

---

## 7. End-to-End Mobile-Native UX, Accessibility & Break-UI Contract

### 7.0 Mandatory Platform & Copy Baseline (Fixes `globals.css` / `tokens.json` / WCAG 2.2)
All UI honors `tokens.json` v1.2 (`DR-070`), production CSP (`DR-039`: zero inline `style=""`, zero `next/image`), `>= 44px` interactive targets, `0px` horizontal overflow (`320–1920px`), `prefers-reduced-motion` (`DR-091`), plus:
1. **Unconditional Safe Areas & Focus Scroll Padding (`globals.css`):** Apply `env(safe-area-inset-top/bottom/left/right, 0px)` **unconditionally** (NOT gated behind `@media (display-mode: standalone)`, so normal iOS Safari browser users on `/sell`, `/cart`, `/login`, `/vendor` never collide with the Home Indicator or notch). Add globally: `html { -webkit-tap-highlight-color: transparent; scroll-padding-block-start: calc(var(--header-height) + env(safe-area-inset-top, 0px)); }` (plus bottom padding for `/vendor` fixed bars).
2. **Pull-to-Refresh Loss Prevention:** Apply `overscroll-behavior-y: contain` on the `/vendor` app shell and multi-step forms (`/sell`, product composer) so scrolling top on Android Chrome never triggers accidental refresh; apply `overscroll-behavior: contain` on all modal/drawer/sheet containers; provide an explicit `Refresh` button on `/vendor/orders`.
3. **Bottom-Chrome Exclusion:** Never render `<NezaLauncher />` on `/vendor/*`, `/sell/*`, `/login`, or `/checkout`; offset cleanly above sticky bottom CTAs on `/cart` and `/products/[slug]`; hide floating launchers while any dialog or sheet is open.
4. **Timezone, `Intl`, Color & Live-Region Rules:** Format all cutoffs/hours/payout unlocks using `Intl.DateTimeFormat(..., { timeZone: "Africa/Kigali" })`, all money with `formatRwf` + `tabular-nums`, and all counts with `Intl.PluralRules`. Always pair status pills with **icon + text** (never color alone); use `#24121A` on coral `#E2614E` (never white on coral); never tick `aria-live` every second for SLA timers (render closed-shop queues as `"Opens tomorrow 08:00 — pack by 08:30"`).
5. **Plain-English Kigali Copy Hygiene (Zero Jargon, Zero `→`):** Ban `slug`, `SKU`, `bps`, `clawback`, `VendorLedgerEntry`, `VendorOrder`, `FulfillmentStop`, raw `→`, `OK`/`Yes`/`No`/`Oops`, using plain terms (`"Shop web link"`, `"Product code (automatic)"`, `"10% fee"`, `"Return adjustment"`, `"Ready for next payout (Tue & Fri)"`, `"Order"`, `lucide-react` arrows).

### 7.1 Vendor Onboarding (`/sell`) & Phone-First Vendor PWA (`/vendor`)

> **Superseded in part (17 December 2026).** M2 is split (DR-155): M2b ships the 5-tab `/vendor` shell, the seller app worker and the `/sell` autosave (DR-160, DR-163), and M2c ships the seller catalogue, offers, bundles and moderation. Seller Google sign-in follows DR-154 and DR-162.
- **`/sell` Progressive Wizard (`Step 1 of 4`..`Step 4 of 4`):**
  - Replace raw "auto-slug" with live link preview (`beautyboxmarket.com/shops/kigali-glow`) + optional `"Edit shop link"` toggle (transliterating French accents `é → e`, reserving system paths).
  - Replace 14-input raw hours wall with 1-tap Kigali presets (`Mon–Sat 08:00–19:00`, `Every day 08:00–20:00`, `Custom hours`), keyboard `<select>` Kigali neighborhood + concrete CHIC Building `addressText` placeholder, and helper copy before payout holder name (*"Must match the name on your National ID or RDB certificate so payouts are not delayed"*).
  - Step 4: 4-bullet plain-English Seller Agreement summary + accessible `"Read full Seller Agreement"` modal (never losing wizard state) + `>= 44x44px` checkbox. `REJECTED` state renders `reviewNote` calmly with `"Update and resubmit"`.
  - **Android Tab-Eviction Resilience:** Debounce-save non-secret `/sell` and product composer form drafts to server + non-secret `localStorage`, commit each uploaded photo as it finishes (`role="status"` per-file progress + `Cancel` + `Retry`), and restore open OTP modals via `GET /api/v1/vendor/step-up/active`.
- **`/vendor` Isolated 5-Tab Shell:**
  - `Home`, `Orders` (with accessible numeric pill `99+`, `"Orders, 3 waiting"`), `Products`, `Money`, `Shop` via `grid-template-columns: repeat(5, minmax(0, 1fr))`, `min-height: 56px`, tested at `320px`, `200%` zoom, and French (`Accueil`, `Commandes`, `Produits`, `Revenus`, `Boutique`).
  - **Hide 5-tab bar on focused sub-screens** (`/vendor/products/new`, `/vendor/products/[id]`, `/vendor/orders/[id]`, Step-Up dialogs), replacing it with a top back bar (`Back to orders` / `Back to products`) so sticky action bars never crush the viewport under Android's `resizes-content` keyboard.
  - Serve static zero-PII `vendor-offline` screen from `/vendor/sw.js` (*"No internet connection. Check mobile data and tap Try again."* + urgent Ops WhatsApp/phone link).
- **Products, Stock & Promotions UX:**
  - `"Single item"` default + `"Add shades or sizes"`, single-pointer `Move left / Move right / Set as cover / Remove` photo buttons (WCAG 2.5.7), live net-earnings preview beneath price (`"You keep RWF 13,500 after 10% BeautyBOX fee"`), debounced `+ / −` stock stepper + tappable `inputmode="numeric"` restock field + inline reservation note (`"2 reserved for active orders"`), upfront re-moderation warning when changing title/description/brand/category, and live before/after RWF preview inside `/vendor/promotions` `> 20%` and `≥ 50%` discount prompts.
- **Vendor Order Execution & Rider Handover:**
  - Dedicated high-contrast **Rider Pickup Code** entry (`4` digits `inputmode="numeric"`, `>= 36px` `tabular-nums`, explicit anti-fraud text: *"Ask the BeautyBOX rider for their 4-digit pickup code before handing over the sealed bag"*).
  - Place **`Item Out of Stock`** `>= 24px` below the primary CTA opening an AlertDialog naming the exact order & RWF refund (`"Cancel order BB-XXXX-R1-1? The shopper will be refunded RWF 18,000 for your items. This cannot be undone."`, buttons `Cancel my items` / `Keep order`).

### 7.2 Storefront Marketplace, Cart, Shopper Accounts & Reviews
- **Break-UI & Shareable Shops:** Enforce `min-width: 0`, `overflow-wrap: anywhere` on order refs/emails, `white-space: nowrap; flex-shrink: 0` on status pills, `3/1` banners and `1/1` `1px solid var(--color-rule)` logos with `Intl.Segmenter` grapheme-safe initials fallback, `"New shop"` when `shopRatingCount === 0`, warm recovery state on paused/closed `/shops/[slug]`, and 1-tap WhatsApp `Share shop` + OpenGraph logo metadata.
- **Mixed-Hours Cart & Cutoffs:** Beyond `maxVendorsPerOrder` (`4`), open a recovery dialog listing current bag shops with 1-tap `Review your cart`. Show post-`16:30` Kigali cutoff bag banner (`"After 16:30 Kigali cutoff — arrives tomorrow morning"`) distinctly from open-hour warnings; pre-cutoff closed shops offer 1-tap `Save shop for later` (using existing `SavedForLater` + Undo toast + live `role="status"` update). Add prominent `Choose Kigali location` button when fee is unquoted, and show a structured Reorder reconciliation banner on `/cart` when items changed or skipped.
- **Shopper Accounts (`/login`, `/account`, `/orders`):** Google SSO primary (`>= 48px`) + `"or sign in with email"` + **single** `inputmode="numeric" autocomplete="one-time-code"` OTP input (never 6 boxes, never `disabled={!isValid}`, Turnstile 3G `Retry`, `"Check Spam or Promotions"`, visible `"Continue as guest"` link). Paginate `/orders` (`20` + `Load more`), require typing **`"DELETE"`** inside `/account` deletion modal (noting Vendor shop stays active on dual-role), confirm cart-preserving sign-out, and provide a step-by-step review drawer (`role="radiogroup"` stars + `"Report review"` dialog).

### 7.3 Staff Operations Console (`/staff`)
- Fix inherited [Staff.module.css](../../../src/components/staff/Staff.module.css) defects in **M1** (`100dvh`, `>= 44px` tabs/links/checklists, keyboard-safe top-anchored/sheet dialogs with `overscroll-behavior: contain`, remove untranslatable CSS `::before` table hint).
- Provide **mobile card views (`< 768px`)** on `/staff/vendors`, `/staff/moderation`, `/staff/orders`, and `/staff/finance`. Render spaced tabular **Rider Pickup Codes** (`4  8  2  9`, `aria-label="Rider pickup code: 4, 8, 2, 9"`) in Ops WhatsApp dispatch briefs, KYC PDF file sizes before download, prominent side-by-side KYC vs payout holder-name mismatch alerts, and explicit AlertDialogs naming exact RWF/order before confirming `SPLIT_OVERRIDE` or `NEEDS_REVIEW` payout resolution.

---

## 8. Neza 2.0 — Shopping Mall Concierge & Injection Hardening

1. **Public-Only Projection:** Strictly `isSellerSellable()` approved/unpaused items, approved per-locale `NezaKnowledgeEntry` rows, distance bands, and public policies. Zero vendor financials, KYC, exact stock, orders, or customer PII ever enter context.
2. **Typed Entity Attribution & Full-History Screening (`chat.ts` & `checks.ts` Fixes):**
   - Treat **both `user` AND browser-supplied `assistant` history turns** as untrusted input in `src/modules/neza/chat.ts:162` (apply privacy & injection screening across every role!).
   - Wrap vendor text in `<catalog_item>` delimiters; construct `checkReply()`'s `allowed` set strictly from typed numeric DB fields + BeautyBOX policy strings (zero raw vendor strings).
   - **Prevent Cross-Entity Attribution & Text-Only Steering:** Render product prices, multi-shop delivery fees, cutoff times (`16:30` / tomorrow morning), and support contacts via deterministic server-hydrated UI cards/templates keyed to exact entity IDs rather than trusting prose assembly across two shops. Keep raw vendor prose out of prompts where structured fields suffice.
3. **Tools & Cheap Knowledge Growth:** Bilingual EN/FR catalog search (`discover_shops`, `search_products`, `search_bundles_and_deals`, `estimate_delivery`, `show_order_check`, `contact_support`, `decline`), plus finite SQL `CHECK` counters on `NezaDailyCounter` (`ZERO_MATCH_CATEGORY`, `NOT_SURE`, `HANDOVER`, `VENDOR_ONBOARDING`).

---

## 9. Environment Isolation, Pre-Flight Gates & Hardened Milestone Plan

### 9.1 Separate Staging vs Production Env Split (Prevents Clobbering Live Shop!)
- Currently `AGENTS.md`, `DEPLOYMENT.md`, and `hosted-migrate.ts:48-50` default `.env.staging.local` / `STAGING_OWNER_DATABASE_URL` to the LIVE `PRODUCTION` database (`71a468e:docs/PROGRESS.md`: *"The existing staging hostname shares the live database"*).
- **M0 Hard Requirement:** Split `.env.prod.local` (`PRODUCTION_OWNER_DATABASE_URL`, `--confirm PRODUCTION` for live `beautyboxmarket.com` / `main`) from `.env.staging.local` (`STAGING_OWNER_DATABASE_URL`, `--confirm STAGING` for dedicated Staging Supabase + `staging` Vercel `staging.beautyboxmarket.com` + `PAWAPAY_MODE=sandbox`), add `staging` to `.github/workflows/quality.yml`, and synchronize stale `AGENTS.md` IDs (`DR-145+`, `CC-49+`) + `GLOSSARY.md` + Phase 2 `RELEASE-CHECKLIST.md` gates.
- Use `.env.prod.local` for explicit production operations. Next.js automatically loads `.env.production.local` before `.env.local` during `next build` and `next start`, which could expose live database and provider credentials to local builds and Playwright tests.

### 9.2 External Business & Operator Gates
- **Before M1 External Vendor Pilot:** Split `.env.prod.local` / `.env.staging.local` + provision Staging Supabase/Vercel; configure Resend Custom SMTP + upgrade Resend to Pro; configure Google OAuth + Turnstile + Staging-verified Supabase Auth (`disable_signup: false`, `Confirm email: true`, leaked-password check, redirect allowlists); publish **NCSA privacy notice** covering overseas KYC + Google OAuth + Turnstile + shopper accounts; complete **RRA tax / EBM Seller Agreement legal review** (before external vendors sign).
- **Before M3b Public Marketplace Open:** Confirm pawaPay production merchant approval + **marketplace third-party aggregation / BNR commercial-agent terms (`G3`)** + `DR-083` refund float + Vercel Pro (`G5`).

### 9.3 Seven Independently Shippable Milestones

> **Superseded in part (17 December 2026).** The M2 row below ships as three pull requests, M2a (order slices, primary seller and forward job types), M2b (seller app, push and Google sign-in) and M2c (seller catalogue, offers, bundles and moderation), merged to `main` in that order, each with its own additive migration and every marketplace switch off (DR-155 to DR-158).

| Milestone | Scope & User Value | Flag / Compatibility Rule | Exit Gate |
| --- | --- | --- | --- |
| **M0: Upstream Sync, Staging Isolation & `DR-037` Live Prep** | Rebase onto `origin/main` (`5f3437b+`); split `.env` + provision isolated Staging Supabase/Vercel; sync `AGENTS.md` + `GLOSSARY.md`; ship `isSellerSellable()` scoping + composite `(orderId, sequence=1)` fulfillment readers/writers (`commands.ts:151` `upsert` fix!) + nullable-safe readers live on `main`; expand ONLY M0/M1 base tables (`Seller` cols, `SellerMembership`, `SellerKycDocument`); align `"3 hours"` static copy + `deliveryPromise`. | All Phase 2 UI/APIs off (`marketplaceEnabled=false`, `vendorSignupEnabled=false`). Live Phase 1 build receives safe compat first. | `hosted:migrate` dry-run & Staging apply; Staging & Prod Phase 1 + PWA regression green; `DR-037` rollback verified. |
| **M1: Vendor Onboarding, Dual-Role Auth Guard, Quarantined KYC & Staff Queue** | `CONTRACT` #1 drop of `sellers_one_active`/`dispatch_locations_one_active` (safe after M0); fix shared `Staff.module.css` mobile baseline; `/sell` progressive 4-step wizard + `StepUpChallenge` + `amr` vendor-vs-shopper enforcement + Optional TOTP state machine + quarantined immutable KYC + flattened PDF review + **Staff → Vendors** + `VendorNotification`. | `vendorSignupEnabled` controls signup (2–3 pilot Kigali vendors). Zero `THIRD_PARTY` goods visible publicly yet. | **Mandatory M1 two-tenant IDOR suite** (incl. onboarding/KYC); real-Postgres `amr`, Step-Up, MFA recovery & `hosted-migrate` tests; zero CSP/axe errors; real Android/iPhone pass. |
| **M2: Isolated Vendor PWA (`/vendor/sw.js`), 60-Sec Listings, Bundles & Moderation** | Deploy isolated `/vendor/sw.js` (`scope: "/vendor"`) + `vendor_push_enrollments` + `vendor-offline` screen; dual-write 1P `VendorOrder` on every `snapshotRevision` in `upsertOrderSnapshot`; ship M3 background job handlers early; 60-sec product composer + 3G sequential resize + stock floor (`supplierId IS NULL`) + Offers & Same-Shop Bundles + **Staff → Moderation** (Rwanda FDA checks, `Trusted Vendor`) + paginated `MEDIA_PUBLIC_SYNC`. | Pilot vendors populate & moderate catalogues while `marketplaceEnabled=false` locks both CDN (`publication.ts`) AND `/media/[...key]`. | Cross-tenant IDOR suite; same-seller bundle DB constraints; `/media/[...key]` + `publication.ts` isolation test (`marketplaceEnabled=false`); Vendor Push works with Shopper PWA switches `false`; mobile 360px 3G pass. |
| **M3a: Financial Ledger, `ReturnRecord` Clawbacks & `RefundObligation` Engine** | Expand `ReturnRecord`/`ReturnLine`, `RefundObligation`/`RefundAllocation`, `VendorLedgerEntry`/`VendorPayout`; reconcile `0` un-sliced 1P orders/revisions; deploy `cancelVendorOrder`, `resolveStockHold`, `acceptReturn` (financial clawback & restock rules), `reservePayout()` + outstanding-payout index, `resolvePayout`, exact `bigint` commission math, `DR-043`-safe refund triggers. | `marketplaceEnabled=false` still; exercises engine on `FIRST_PARTY` + synthetic 3P test fixtures in Staging & Prod dark mode. | Concurrency races (`reservePayout` double-withdraw, `DR-011` lock order, `resolveStockHold`, `UNCOMMIT` only, backdated delivery hold rejection, `DR-043` contradictory callback test, `EXPLAIN (ANALYZE, BUFFERS)` on all 11 indexes). |
| **M3b: Multi-Vendor Storefront, Unified Checkout, Single-Bag Delivery & Payouts** | Drain M2 workers; `CONTRACT` #2 drop of `fulfillments_order_id_key` (`Fulfillment.orderId @unique`); `/shops`, `/shops/[slug]`, `"Sold by"`, `16:30` Kigali cutoff + mixed-hours `/cart` + bag capacity cap; refactored `BandsRoutingAdapter`; unified checkout + inverted Rider Pickup Code (`Vendor` entry in `/vendor/orders`); **Staff → Orders** consolidated dispatch (`SPLIT_OVERRIDE`), 15-min Ops nudge & **Staff → Finance** payout queue (`MANUAL_FINANCE`). | `marketplaceEnabled=true` after pilot catalogues, external **G3 pawaPay/BNR**, and Staging multi-shop E2E pass. | Multi-shop E2E (`Cart -> MoMo -> Rider Pickup Code -> Bag -> Delivered -> Tiered Hold -> Payout`); suspension 15-min CDN/`/media/[...key]` takedown test; 320px French bottom-nav & real device pass. |
| **M3c: Neza 2.0 Mall Concierge & Safe Knowledge Growth** | Deploy Neza 2.0 (`NezaKnowledgeEntry`, finite `NezaDailyCounter`, both-role history screening, entity-bound deterministic price/fee/cutoff templates, EN/FR bilingual search) + Shopper PWA `/shops` cache (`credentials: "omit"`). | Independent additive toggle (`nezaMarketplaceEnabled` optional). | Adversarial indirect-injection, cross-shop price attribution, and `assistant`-history privacy suite in EN & FR. |
| **M4: Shopper Accounts, Self-Service Returns UX, Monthly Statements & Verified Reviews** | Expand `CustomerProfile`/`Address`/`Favorite`/`ProductReview`/`VendorShopReview`; `/login`, `/account`, `/orders`, Reorder reconciliation, shopper self-service Return request flow, Monthly CSV/printable Seller Statements, split verified reviews + anti-wash guards + `"Report review"`. | Independent additive release. | Explicit claim & `DR-034` revocation, serialized `IdentityDeletionReservation`, Shopper OTP denied on `/vendor`, partial broken-bundle return math, anti-self-buy review tests, final device pass. |

---

## 10. Verification, Supply-Chain & Physical Device Governance Plan

Every milestone must satisfy before merging to `staging` and promoting to `main`:
1. **`npm run verify` & Supply-Chain Gate:** Design tokens (`DR-070`), OpenAPI contract (`CC-49+`), image hashes, `next typegen` + `tsc --noEmit`, ESLint (`DR-039`), Vitest unit suites (`bigint` commission remainders, `BandsRoutingAdapter`, `StepUpChallenge` MAC), plus lockfile/install-script & resolved-advisory audit before adding any dependency.
2. **Real PostgreSQL Integration Suite (`npm run test:integration`):**
   - Canonical `DR-011` lock hierarchy (no deadlocks/`55P03` leaks under `pool: 3`), `resolveStockHold`, `UNCOMMIT`-only stock cancellation.
   - `reservePayout()` concurrent double-withdrawal & partial unique index enforcement; server-timestamped `deliveredConfirmedAt + holdHours`; `DR-043` contradictory callback persistence + `closeCaseIfDone()` settlement check.
   - All 11 new composite/partial indexes validated with `EXPLAIN (ANALYZE, BUFFERS)` on realistic Staging data.
   - Cross-tenant DB & API IDOR denial suite (**mandatory from M1+**), `amr` cross-persona block (Shopper OTP denied on `/vendor`), `/media/[...key]` + `publication.ts` isolation before launch & after suspension, isolated `/vendor/sw.js` while Shopper PWA flags remain `false`, explicit claiming & serialized `IdentityDeletionReservation`.
3. **Headless Chromium E2E (`npm run test:e2e`, `.filter({ visible: true })`):** `320–1440px` zero horizontal overflow, French expansion, zero CSP errors, zero `axe-core` WCAG 2.2 AA violations.
4. **Physical Device Acceptance Gate (`mobile-native` Hard Rule 5 + `SHOPPER-PWA.md`):** Before closing M1, M2, M3b, and M4, verify flows manually on **≥ 1 lower-powered Android phone** (Chrome, `360px`, throttled 3G, 5-photo upload, camera/Gallery picker, Gmail app-switch tab eviction on Step-Up/Login OTP) and **≥ 1 physical iPhone** (iOS Safari browser + installed `/vendor` PWA standalone, portrait + landscape safe areas, keyboard open on sub-screens, VoiceOver/TalkBack digit-by-digit code announcements, `200%` zoom).
5. **Documentation Sync in Same PR (`AGENTS.md`):** `PROGRESS.md`, `DECISION-LOG.md` (`DR-145+`), `CONTRACT-CHANGES.md` (`CC-49+`), `TEST-EVIDENCE.md`, `DEPLOYMENT.md`, `RELEASE-CHECKLIST.md`.

---

## 11. Cross-Agent Review Log, Settled Decisions & Founder Sign-Off (`DR-145`–`DR-153`)

### 11.1 Multi-Model Audits Executed
1. **Pass 1 (Product, UX, Ops & Codebase Cross-Check — Antigravity fresh reviewer):** Phase 2 Spec — Claude Product, UX & Ops Review (Completed).
2. **Pass 2 (Technical & Security Review — Codex `gpt-6.3-astra`):** Phase 2 Spec — Codex Technical & Security Review (v2) (Completed).
3. **Aggressive Audit 1 — Postgres Best Practices & Deep Modules (`codex / gpt-6.3-astra`):** Phase 2 Aggressive Audit — Codex (Postgres & Deep Modules) (Completed — 3 Critical, 9 High, 6 Medium integrated: preserved `DR-043` trigger, `reservePayout()` concurrency + unique index, incremental `RefundObligation` + shortfall path, largest-remainder `bigint` commission math, moved financial clawbacks into M3a, server-timestamped 48h hold, `UNCOMMIT`-only cancellation, composite DB tenant FKs, 11 composite/partial indexes, deep module commands).
4. **Aggressive Audit 2 — Adversarial Security, Sharp Edges & Supply Chain (`codex_fa9a... / gpt-6.2-sol`):** Phase 2 Aggressive Audit — Codex GPT-6.2 Sol (Security & Sharp Edges) (Completed — 7 High, 4 Medium integrated: `amr` blocking Shopper OTP on `/vendor`, M1 two-tenant IDOR gate + vendor-only projections, atomic session/epoch Step-Up + Finance payout destination check, app-owned `mfaState`, quarantined immutable KYC + flattened PDF review + SHA-256 digest binding, `/media/[...key]` `isSellerSellable()` gate, credential-free Shopper PWA cache, Turnstile binding, Neza dual-role history screen + server templates, supply-chain gates).
5. **Aggressive Audit 3 — Mobile-Native PWA, UX, Accessibility & Break-UI (`antigravity / gemini-4-neon`):** Phase 2 Aggressive Audit — Gemini 4 Neon (UX, Mobile PWA & Break-UI) (Completed — 5 Critical, 7 High, 4 Medium integrated: unconditional iOS safe areas, pull-to-refresh & `NezaLauncher` guards, non-forced `capture` + 1-by-1 3G resize + Android tab-eviction recovery, 320px/FR 5-tab bar hidden on sub-screens, mandatory AlertDialogs, sunlight PINs & fraud warnings, simplified `/sell`, single OTP box, cart cutoff & Reorder recovery, fixed `Staff.module.css` baseline + mobile card queues, break-UI bounds, Kigali plain-English copy, Physical Device Gate).
6. **Aggressive Audit 4 — Domain Modeling, Governance/ADRs, Kigali Ops & Builder Check (`antigravity / gemini-4-carbon`):** Phase 2 Aggressive Audit — Gemini 4 Carbon (Domain, Ops & Builder Check) (Completed — 4 P0, 6 P1, 7 Builder Check items integrated: M0 pre-compatibility for `commands.ts:151` `42P10`, `.env.prod.local` vs `.env.staging.local` split, isolated `/vendor/sw.js` avoiding `71a468e` `unregister()`, Supabase `disable_signup` pre-flight, crisp `Seller`/`Vendor`/`Shop`/`Supplier` glossary + exact `VendorOrderState` & `FIRST_PARTY` slice behavior, inverted Vendor-entered Rider Pickup Code, `16:30` Kigali cutoff + bag moto cap + 15-min Ops nudge, Rwanda FDA moderation criteria, `M3a/b/c` risk split + discrete `DR-145+` governance).
7. **Quota Transparency Note:** Both direct Claude Code (Pass 2 Claude v2) and Antigravity third-party Claude slots (Opus 5.5 Security and Sonnet 5.5 Domain/PM) hit external quota limits and were replaced with independent runs on `codex / gpt-6.2-sol` and `antigravity / gemini-4-carbon`.

### 11.2 `[Architect/PM Calls]` Locked In for Builder Clarity
1. **Inverted Rider Pickup Code:** Riders receive per-stop 4-digit codes in Ops's WhatsApp brief and share them at shop pickup; **Vendors type the 4 digits into `/vendor/orders/[id]`** (`FulfillmentStop` custody), with `/staff/orders` override fallback.
2. **Isolated Vendor Service Worker (`/vendor/sw.js`):** Keeps Vendor PWA + Web Push completely independent of Shopper PWA toggles (`71a468e`).
3. **1P `VendorOrder` Handling:** `FIRST_PARTY` slices auto-transition `AWAITING_PAYMENT -> ACCEPTED` upon payment and fulfill through existing `/staff/orders` + Silverback Mall flows without requiring BeautyBOX Staff to play Vendor PIN theater.
4. **M1 Single-Shop Vendor Login:** `SellerMembership.authUserId @unique` until multi-user teams land later.
5. **Pre-Existing Unpaid Phase 1 Retries & Dual-Write:** Dual-write 1P `VendorOrder` inside `upsertOrderSnapshot` for every `snapshotRevision` starting M2; retried unpaid Phase 1 orders stay `FIRST_PARTY`.
6. **Pre-Stocked Rider Sealed Bags & Inter-Vendor Spread:** Riders carry folded BeautyBOX bags from shift start so multi-shop pickup stays point-to-point without returning to Silverback Mall unless a 1P item is present; bag-wide moto unit caps + cross-district spread thresholds protect rider unit economics.
7. **Post-Approval 3P Text Edits:** Non-trusted edits to `title`/`description`/`brand`/`categoryId` immediately enter `PENDING_REVIEW` **with an explicit upfront warning modal**; price/stock edits apply immediately.
8. **Suspended Multi-Vendor Orders & Override Partial Cancels:** Suspended vendor slices raise an urgent Ops 1-click **"Cancel suspended slice & dispatch rest"** action; manually overridden (`>= 20 km`) orders hold their agreed fee on partial cancel until 0 active slices remain.
9. **Broken-Bundle Return Math:** Returned items inside an open bundle calculate net refund pro-rata/forfeiture deterministically under a locked `VendorOrder`.
10. **M0 Re-Alignment Before Execution:** Rebase onto latest `origin/main`, split `.env.prod.local` / `.env.staging.local`, create root `GLOSSARY.md`, sync `AGENTS.md`, and record approved `F1–F4` choices as discrete `DR-145..DR-15x` decisions before M0 implementation begins.

### 11.3 Founder Decisions Approved on 15 December 2026 (`F1–F4` Locked In)

1. **F1 — High-Value Partial Out-of-Stock (`> 50%` Cancelled or Leftover `<` Delivery Fee) — APPROVED:**  
   Refund the cancelled OOS slice **immediately** (never delay owed refunds); when `cancelled > 50%` of product value OR `remainingSubtotal < effectiveDeliveryRwf`, pause *dispatch* of surviving slice(s), send a 1-tap **"Deliver remaining / Cancel rest for full refund"** choice on `/orders/[orderId]` + email, and auto-cancel for a full refund if Ops receives no reply before cutoff.
2. **F2 — Live "Same-Day Kigali" Promise (`M0`) + `16:30` Cutoff (`M3b`) — APPROVED:**  
   Align static `"3 hours"` safeguards and hosted `SettingsVersion.deliveryPromise` to **"Same-day delivery in Kigali"** in **M0** (and dev/staging seeds), and lock **`16:30` Kigali cutoff + `60 min` shop-closing buffer** for M3b multi-vendor same-day delivery (next morning afterward).
3. **F3 — Tiered Hold Window (`168h` / `48h`) & Negative Vendor Closure — APPROVED:**  
   Use a **tiered post-delivery payout hold**: **`7-day (168h)`** hold for newly onboarded non-trusted vendors (covering the 7-day customer return policy) and **`48h`** hold for **`Trusted Vendor`s** (`newVendorPayoutHoldHours` / `trustedPayoutHoldHours` configurable in Staff → Settings, snapshotted per `VendorOrder`). Block voluntary `CLOSED` whenever net balance `< 0` OR within 7 days of last delivery (off-platform recovery via `MANUAL_ADJUSTMENT`).
4. **F4 — Auth Isolation & External Pre-Flight Tracks — APPROVED:**  
   - **Identity Isolation:** Keep **Staff on strictly separate emails** inside **one hardened Supabase Auth project per environment (`Staging` & `Production`)** enforced via strict signed `amr` checks (`password + totp` for Staff; `password` or `google` for Vendor, blocking Shopper Email OTP), `Confirm email: true`, and disabled unsafe auto-linking.
   - **External Operator Tracks (Starting in `M0`):** Founder owns parallel completion of **(a)** **RRA tax / EBM Seller Agreement legal review + NCSA privacy notice update + Staging Supabase/Vercel, Resend Pro, Google OAuth, and Turnstile before M1 external pilot**, and **(b)** **pawaPay marketplace third-party aggregation / BNR commercial-agent confirmation (`G3`) + Vercel Pro (`G5`) before M3b public launch**.
