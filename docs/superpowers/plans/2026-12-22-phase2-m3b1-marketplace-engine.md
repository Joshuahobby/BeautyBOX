# BeautyBOX Phase 2 — Milestone 3b-1 (Multi-Vendor Marketplace Engine) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. This plan runs its tasks in **parallel waves** (see "Execution and orchestration").

**Goal:** Build the complete multi-vendor marketplace backend engine behind off switches (`marketplaceEnabled = false`, `sellers.visible_to_shoppers = false`): pilot shop visibility and multi-location stock, multi-origin delivery quotes with cutoff and parcel caps, `FulfillmentStop` with inverted 4-digit Rider Pickup Codes and `SPLIT_OVERRIDE` (`CONTRACT` #2 drop of `fulfillments_order_id_key`), real `VENDOR_ORDER_SLA_CHECK` and `ORDER_CHOICE_DEADLINE` handlers, M3a finance carry-list closures, all M3b-1 HTTP API routes (`CC-54` v1.2.18), and race/IDOR/index gates.

**Architecture:** One additive-plus-`CONTRACT` #2 migration (`20261222000000_phase2_m3b1_marketplace_engine`) drops `commerce.fulfillments_order_id_key` (already proven safe against live single-fulfillment code via `tests/integration/phase2-m0-fulfillment-compat.test.ts`), adds `DeliveryQuoteLeg` and `FulfillmentStop`, adds nullable/defaulted columns on `sellers`, `settings_versions`, `delivery_quotes`, `orders`, `vendor_orders`, and `fulfillments`, and enforces `DR-009` runtime grants. Deep command modules own canonical `DR-011` locks, `5s`/`15s` timeouts, idempotency, exact `bigint` math, and audit records. All marketplace switches remain `false` and `marketplaceEnabled` stays locked off in Staff → Settings until the founder records `DR-170` confirmations (pawaPay/BNR and lawyer/accountant). Marketplace UI screens ship in **M3b-2**.

**Tech Stack:** Next.js 16.4.6, React 19.3.1, TypeScript 6.0.3, Prisma 7.10.1, PostgreSQL 16, Vitest 4.1.12, Zod 4.6.7, Node `crypto`.

**Spec:** [2026-12-14-phase2-marketplace-design.md](../specs/2026-12-14-phase2-marketplace-design.md):
- §3.3: `cancelVendorOrder`, `resolveStockHold`, `acceptReturn`, `reservePayout`, `resolvePayout`.
- §4.2: `CONTRACT` #2 drop of `fulfillments_order_id_key`, `isSellerSellable()`.
- §4.3.A–F: `DispatchLocation` hours, `FulfillmentStop` & inverted Rider Pickup Code, multi-origin `BandsRoutingAdapter`, `16:30` Kigali cutoff + `60 min` closing buffer, `maxInterVendorSpreadKm` (`12 km`), bag parcel caps, canonical lock order, runtime grants, indexes 2, 8, 9.
- §5: multi-vendor cancellation & monotonic delivery fee math.
- §9.3 M3b exit gate; §10.

**Plan family:** [M2a](2026-12-16-phase2-m2a-order-slices-and-jobs.md) → [M2b](2026-12-16-phase2-m2b-vendor-app-pwa-identity.md) → [M2c](2026-12-16-phase2-m2c-vendor-catalogue-moderation.md) → [M3a](2026-12-21-phase2-m3a-financial-core.md) → **M3b-1 (this plan)** → M3b-2 (marketplace storefront, cart/checkout UI, vendor orders/money UI, staff dispatch & finance payout UI).

---

## Decisions introduced by this plan (record in Task 10)

The next free decision number is **DR-182** (`DR-048`/`DR-049` reserved for PR #3). The next contract change is **CC-54** (version `1.2.18`; `CC-23` reserved for PR #3).

- **DR-182 — Split M3b into M3b-1 and M3b-2.** M3b-1 delivers the backend multi-vendor engine, `CONTRACT` #2 migration, API routes (`CC-54`), and race/IDOR/index gates. M3b-2 delivers the shopper, vendor, and staff UI screens. Both keep `marketplaceEnabled = false` and locked off in Staff → Settings until the founder records the `DR-170` confirmations (pawaPay/BNR and lawyer/accountant).
- **DR-183 — Pilot visibility gate (`sellers.visible_to_shoppers`) and multi-location stock.** Adds `sellers.visible_to_shoppers boolean NOT NULL DEFAULT false` (`DR-174` item 2; `FIRST_PARTY` sellers ignore it so BeautyBOX Official stays live). Canonical `isSellerSellable()` (TS, SQL, and Prisma twins), catalog, cart, checkout, offers, bundles, `/media/[...key]`, and `publication.ts` all require `visible_to_shoppers = true` for `THIRD_PARTY` sellers even when `marketplaceEnabled = true`. Stock eligibility becomes multi-location: `FIRST_PARTY` draws from `settings.activeLocationId`; `THIRD_PARTY` draws from the seller's own active, approved `DispatchLocation` (closing the M2c carry limit from `DR-166`).
- **DR-184 — Multi-origin delivery, `12 km` spread absorption, bag parcel caps, cutoff & email.** `BandsRoutingAdapter` routes from the actual `origin` passed in (not hardcoded `DISPATCH_POINT`). `DeliveryQuoteLeg` snapshots every seller leg's origin version, distance, and band fee. Per `DR-174` item 3, `FIRST_PARTY` BeautyBOX Official does **not** count toward the 4-shop limit (`maxVendorsPerOrder = 4` counts `THIRD_PARTY` sellers only), the shopper pays **one normal delivery fee** (`primaryBandFeeRwf`, farthest leg) and BeautyBOX absorbs extra pickups (`extraStopFeeRwf = 0` when absorbed, `extraStopRateRwf = 0` default or recorded in settings snapshot) up to `maxInterVendorSpreadKm = 12 km` between any two sellers' pickup pins; spreads `> 12 km` are refused at quote. Bag parcel caps sum across all sellers (`maxBagTotalUnits = 20`, `maxBagBulkyItems = 2`). Kigali `16:30` cutoff + `60 min` closing buffer applies **only** when the bag includes at least one `THIRD_PARTY` shop (`DR-175`), and a recipient e-mail address is required for marketplace orders (`DR-175`).
- **DR-185 — Fulfillment stops, Rider Pickup Code, `SPLIT_OVERRIDE`, `heldAtHub`, complaint hold & multi-shop return delivery split.** Drops `commerce.fulfillments_order_id_key` (`CONTRACT` #2, keeping `fulfillments_order_id_sequence_key`). Adds `commerce.fulfillment_stops` with inverted 4-digit Rider Pickup Code (CSPRNG `0000`–`9999`, keyed HMAC-SHA256 hash + AES-256-GCM encrypted copy cleared on `COLLECTED`, 5-attempt lockout escalating to Ops without rolling back attempt counts, plus audited `OPS_PICKUP_OVERRIDE`). `HAND_OVER` refuses dispatch until every active `THIRD_PARTY` stop on that fulfillment is `COLLECTED`. Supports `SPLIT_OVERRIDE` (`sequence = 2+`), `heldAtHub` paused trips (`DR-174` item 1), order complaint payout pause (`DR-175`), and multi-shop return delivery-refund split: only slices with returned units share the delivery refund via `LR1` (unreturned shops are never charged for another shop's faulty item).
- **DR-186 — Real `VENDOR_ORDER_SLA_CHECK` and `ORDER_CHOICE_DEADLINE` handlers.** Replaces the deferred handlers from `DR-158` / `DR-179`. `VENDOR_ORDER_SLA_CHECK` nudges Ops at 15 open minutes, raises a call alert at 30 open minutes, and auto-cancels/refunds the unaccepted `THIRD_PARTY` slice at 60 open minutes (`DR-175`). `ORDER_CHOICE_DEADLINE` handles F1 (`DR-149`) shopper choice expiry when `> 50%` of product value is cancelled or remaining subtotal `< effectiveDeliveryRwf`, cancelling remaining slices if no response arrives before deadline.
- **DR-187 — M3a finance carry-list closures.** Adds Finance payout destination verification (`verifyPayoutDestination`), wires `invalidateDraftPayouts` into vendor destination edits, adds Finance refund `MISMATCH` resolution (`resolveRefundMismatch`) and keeps under-payment `MISMATCH` cases open on obligation-free cases until resolved, adds `VENDOR_EARNINGS_SKIPPED` to `opsSummary()` alerts, and upgrades `resolveStockHold` to wake surviving `THIRD_PARTY` slices across their own dispatch locations.

## Global Constraints

- **DR-037 (single transactional migration):** `prisma/migrations/20261222000000_phase2_m3b1_marketplace_engine/migration.sql` must run in one transaction under `hosted:migrate` (no `CONCURRENTLY`, no `VACUUM`). Every new column on an existing table is nullable or has a constant default. Dropping `commerce.fulfillments_order_id_key` is safe because M0+ live code already addresses `(orderId, sequence = 1)` (`src/modules/fulfillment/primary.ts`). Validate with a full DR-037 run of live `88eaf6e` against the M3b-1 schema before hosted apply.
- **DR-011 lock order:** `checkout -> cart -> guest_session -> order -> vendor_orders (ASC id) -> fulfillments (ASC id) -> fulfillment_stops (ASC id) -> payment_attempt -> reservation -> allocations -> inventory_lots (ASC id across all sellers) -> payment_receipt -> refund_cases -> refund_obligations -> refunds (ASC id) -> operations -> sellers (ASC id) -> vendor_payouts (ASC id)`. Every new command calls `setCommandTimeouts(tx)` (`5s` lock timeout, `15s` statement timeout).
- **DR-009 runtime grants:** New mutable tables (`delivery_quote_legs`, `fulfillment_stops`) grant `SELECT, INSERT, UPDATE` to `beautybox_runtime` and revoke `DELETE, TRUNCATE`.
- **Exact money:** All RWF arithmetic uses `bigint` (`money-split.ts`, `settingRwf()`, `SignedRwf`). No floating-point fee calculations.
- **Marketplace lock:** `marketplaceEnabled` stays `false` (and refused when toggled on via Staff → Settings) throughout M3b-1. No third-party product can appear publicly unless both `marketplaceEnabled = true` AND `seller.visibleToShoppers = true`.
- **Security & validation:** Every new HTTP route validates bodies with `z.strictObject` (`422` on unknown fields), checks capabilities/tenant context server-side (`VendorContext` never trusts caller-supplied `sellerId`), emits `Cache-Control: private, no-store` on private responses, and never logs pickup codes, OTPs, payout destinations, or secrets.
- **Testing & hygiene:** TDD per task (write failing test first, watch it fail, implement minimal code, watch it pass). Synthetic data only. Never touch `.env.staging.local` or any hosted database. Commits authored by `Joshuahobby` only, with no attribution trailers.

## Review Focus

1. **Pilot gate isolation:** When `marketplaceEnabled = true` and `seller.visibleToShoppers = false`, the seller's products, photos, offers, and bundles must remain completely hidden from catalog, cart, checkout, and `/media/[...key]`, while `FIRST_PARTY` BeautyBOX Official stays visible regardless of `visibleToShoppers`.
2. **Shop cap & 12 km spread:** A bag containing `FIRST_PARTY` + 4 `THIRD_PARTY` shops (`5` total sellers) must be allowed (`FIRST_PARTY` excluded from the 4-shop cap); a bag with 5 `THIRD_PARTY` shops must be refused; any two sellers' pickup pins `> 12 km` apart must be refused at quote.
3. **Rider Pickup Code & handover gate:** 5 wrong guesses permanently lock the stop's pickup code and escalate to Ops without rolling back the attempt count on failure; `HAND_OVER` must refuse dispatch until every active `THIRD_PARTY` stop on that fulfillment is `COLLECTED`.
4. **SLA & F1 choice races:** `VENDOR_ORDER_SLA_CHECK` racing `acceptVendorOrder` at minute 60, and `ORDER_CHOICE_DEADLINE` racing `respondToShopperChoice`, must each produce exactly one winner with `0` deadlocks and `0` lock/statement timeouts.
5. **Under-payment mismatch & destination edits:** An under-payment `MISMATCH` on an obligation-free refund case must stay `OPEN` until Finance resolves it via `resolveRefundMismatch`; changing a shop's payout destination must atomically cancel any `DRAFT` payout and clear `payoutDestinationVerifiedAt`.

## Execution and orchestration

| Wave | Tasks | Parallelism |
| --- | --- | --- |
| **A** | Task 1 (schema, migration, `Order.fulfillments`, `lockFulfillmentsAndStops`), Task 2 (pure multi-origin delivery, cutoff & pickup-code math) | Parallel in isolated worktrees |
| **B** | Task 3 (multi-location stock & `visibleToShoppers`), Task 4 (finance carry-list closures), Task 5 (fulfillment stops, Rider Pickup Code, `SPLIT_OVERRIDE`, `heldAtHub`, complaint pause, dispatch brief) | Parallel after Wave A merges |
| **C** | Task 6 (multi-origin quote, checkout, `startPayment`, `outcomes`), Task 7 (SLA & F1 choice handlers, `slice-commands`, returns delivery split, worker registration) | Parallel after Wave B merges |
| **D** | Task 8 (HTTP API routes, `CC-54` contract v1.2.18, API/IDOR suite), Task 9 (exit-gate races & index `EXPLAIN` plans) | Parallel after Wave C merges |
| **E** | Task 10 (docs: `AGENTS.md`, `DECISION-LOG.md` `DR-182`–`DR-187`, `CONTRACT-CHANGES.md` `CC-54`, `DEPLOYMENT.md`, `RELEASE-CHECKLIST.md`, `PROGRESS.md`, `TEST-EVIDENCE.md`) | Single task after Wave D merges |

Each task branch is reviewed by a fresh reviewer before merging into `t3/phase2-m3b1`. Each wave merges cleanly before the next wave branches.

---

## File Structure

| File | Responsibility | Task |
| --- | --- | --- |
| `prisma/schema.prisma`, `prisma/migrations/20261222000000_phase2_m3b1_marketplace_engine/migration.sql`, `src/modules/shared/locks.ts`, `src/modules/orders/customer-views.ts`, `src/modules/orders/staff-views.ts`, `src/modules/staff/overview.ts`, `tests/integration/vendor-helpers.ts`, `tests/integration/phase2-m0-schema.test.ts`, `tests/integration/phase2-m0-fulfillment-compat.test.ts`, `tests/integration/phase2-m3b1-schema.test.ts` | Schema, `CONTRACT` #2 drop, `Order.fulfillments` list readers, `lockFulfillmentsAndStops` | 1 |
| `src/adapters/routing/bands.ts`, `src/modules/delivery/marketplace-delivery.ts`, `src/lib/kigali-cutoff.ts`, `src/modules/fulfillment/pickup-code.ts`, `tests/unit/phase2-m3b1-delivery-math.test.ts` | Origin-aware band routing, multi-origin fee/spread/parcel math, Kigali cutoff, HMAC/encrypted pickup codes | 2 |
| `src/modules/inventory/eligibility.ts`, `src/modules/inventory/stock.ts`, `src/modules/inventory/reservations.ts`, `src/modules/catalog/catalog.ts`, `src/modules/catalog/offers.ts`, `src/modules/cart/cart.ts`, `src/modules/cart/basket.ts`, `src/modules/media/publication.ts`, `tests/unit/seller-eligibility.test.ts`, `tests/integration/phase2-m3b1-stock-visibility.test.ts` | `visibleToShoppers` gate and multi-location stock eligibility | 3 |
| `src/modules/payouts/destination.ts`, `src/modules/vendors/onboarding.ts`, `src/modules/refunds/mismatch.ts`, `src/modules/refunds/refunds.ts`, `src/modules/refunds/cases.ts`, `src/modules/ops/summary.ts`, `src/modules/staff/vendors.ts`, `tests/integration/phase2-m3b1-finance-carry.test.ts` | Destination verify/invalidate, mismatch resolution, `VENDOR_EARNINGS_SKIPPED`, `setSellerVisibleToShoppers` | 4 |
| `src/modules/fulfillment/stops.ts`, `src/modules/fulfillment/commands.ts`, `tests/integration/phase2-m3b1-fulfillment-stops.test.ts` | Stop lifecycle, pickup-code verification, `OPS_PICKUP_OVERRIDE`, `SPLIT_OVERRIDE`, `heldAtHub`, complaint pause, dispatch brief | 5 |
| `src/modules/delivery/quote.ts`, `src/modules/checkout/checkout.ts`, `src/modules/payments/start-payment.ts`, `src/modules/orders/vendor-orders.ts`, `src/modules/payments/outcomes.ts`, `tests/integration/phase2-m3b1-multi-checkout.test.ts` | Multi-origin quotes, email & cutoff checks, multi-seller slices & stops on payment success | 6 |
| `src/modules/orders/sla.ts`, `src/modules/orders/choice.ts`, `src/modules/orders/slice-commands.ts`, `src/modules/returns/returns.ts`, `src/modules/jobs/deferred.ts`, `src/modules/jobs/worker.ts`, `tests/integration/phase2-m3b1-sla-choice.test.ts` | SLA escalation/auto-cancel, F1 choice deadline, multi-location `resolveStockHold`, suspended-slice cancel, return delivery split | 7 |
| `src/app/api/v1/vendor/orders/**`, `src/app/api/v1/orders/[orderId]/choice/route.ts`, `src/app/api/v1/staff/payouts/**`, `src/app/api/v1/staff/refunds/[refundId]/mismatch/route.ts`, `src/app/api/v1/staff/vendors/[sellerId]/payout-destination/verify/route.ts`, `src/app/api/v1/staff/vendors/[sellerId]/visibility/route.ts`, `src/app/api/v1/staff/orders/[orderId]/stops/**`, `src/app/api/v1/staff/orders/[orderId]/dispatch-brief/route.ts`, `src/app/api/v1/staff/orders/[orderId]/split/route.ts`, `src/app/api/v1/staff/orders/[orderId]/complaint-hold/route.ts`, `src/app/api/v1/staff/orders/[orderId]/cancel-suspended-slice/route.ts`, `scripts/contract/build-contract.mjs`, `docs/api/API-Contract-v1.2.openapi.json`, `tests/integration/phase2-m3b1-api-idor.test.ts` | HTTP routes (`z.strictObject`), `CC-54` v1.2.18 contract, IDOR denial suite | 8 |
| `tests/integration/phase2-m3b1-races.test.ts`, `tests/integration/phase2-m3b1-indexes.test.ts` | Concurrency/deadlock gates & `EXPLAIN (ANALYZE, BUFFERS)` index checks | 9 |
| `AGENTS.md`, `docs/DECISION-LOG.md`, `docs/CONTRACT-CHANGES.md`, `docs/DEPLOYMENT.md`, `docs/RELEASE-CHECKLIST.md`, `docs/PROGRESS.md`, `docs/TEST-EVIDENCE.md` | Documentation & release runbook | 10 |

---

### Task 1: Schema, migration `20261222000000_phase2_m3b1_marketplace_engine`, `Order.fulfillments` & `lockFulfillmentsAndStops`

**Files:**
- Modify: `prisma/schema.prisma`
- Create: `prisma/migrations/20261222000000_phase2_m3b1_marketplace_engine/migration.sql`
- Modify: `src/modules/shared/locks.ts`
- Modify: `src/modules/orders/customer-views.ts`
- Modify: `src/modules/orders/staff-views.ts`
- Modify: `src/modules/staff/overview.ts`
- Modify: `tests/integration/vendor-helpers.ts`
- Modify: `tests/integration/phase2-m0-schema.test.ts`
- Modify: `tests/integration/phase2-m0-fulfillment-compat.test.ts`
- Test: `tests/integration/phase2-m3b1-schema.test.ts`

**Interfaces:**
- **Consumes:** Existing M3a schema (`vendor_orders`, `fulfillments`, `delivery_quotes`, `orders`, `sellers`, `settings_versions`, `dispatch_locations`, `forbid_mutation()` pattern).
- **Produces (exact names; later tasks depend on them):**
  - Enum `FulfillmentStopState { PENDING_PACK READY_FOR_PICKUP COLLECTED CANCELLED }`.
  - Enum `ShopperChoiceState { PENDING DELIVER_REMAINING CANCEL_REST AUTO_CANCELLED }`.
  - `Seller.visibleToShoppers Boolean @default(false) @map("visible_to_shoppers")`.
  - `SettingsVersion` additions:
    - `maxInterVendorSpreadKm Int @default(12) @map("max_inter_vendor_spread_km")` (CHECK `BETWEEN 1 AND 50`)
    - `maxBagTotalUnits Int @default(20) @map("max_bag_total_units")` (CHECK `BETWEEN 1 AND 200`)
    - `maxBagBulkyItems Int @default(2) @map("max_bag_bulky_items")` (CHECK `BETWEEN 0 AND 20`)
  - `DeliveryQuote` additions (nullable for M3a compat):
    - `primaryBandFeeRwf BigInt? @map("primary_band_fee_rwf")`
    - `extraStopFeeRwf BigInt? @map("extra_stop_fee_rwf")`
    - `extraStopRateRwf BigInt? @map("extra_stop_rate_rwf")`
    - relation `legs DeliveryQuoteLeg[]`
  - New model `DeliveryQuoteLeg` (`commerce.delivery_quote_legs`):
    - `id`, `quoteId`, `sellerId`, `originLocationId`, `originVersion`, `originLat`, `originLng`, `distanceMetres Int?`, `legBandFeeRwf BigInt`, `createdAt`
    - `@@unique([quoteId, sellerId])`
    - runtime grants: `SELECT, INSERT, UPDATE`, no `DELETE`/`TRUNCATE`.
  - `Order` additions (nullable/defaulted):
    - `primaryDeliveryRwf BigInt? @map("primary_delivery_rwf")`
    - `extraStopDeliveryRwf BigInt? @map("extra_stop_delivery_rwf")`
    - `extraStopRateRwfSnapshot BigInt? @map("extra_stop_rate_rwf_snapshot")`
    - `isDeliveryOverridden Boolean @default(false) @map("is_delivery_overridden")`
    - `estimatedDeliveryWindow String? @map("estimated_delivery_window")`
    - `complaintPayoutHoldActive Boolean @default(false) @map("complaint_payout_hold_active")`
    - `shopperChoiceState ShopperChoiceState? @map("shopper_choice_state")`
    - `shopperChoiceDeadlineAt DateTime? @map("shopper_choice_deadline_at") @db.Timestamptz(3)`
    - `shopperChoiceRespondedAt DateTime? @map("shopper_choice_responded_at") @db.Timestamptz(3)`
    - replace `fulfillment Fulfillment?` with `fulfillments Fulfillment[]`
  - `VendorOrder` additions (nullable):
    - `slaNudgeSentAt DateTime? @map("sla_nudge_sent_at") @db.Timestamptz(3)`
    - `slaAlertSentAt DateTime? @map("sla_alert_sent_at") @db.Timestamptz(3)`
    - `readyForPickupAt DateTime? @map("ready_for_pickup_at") @db.Timestamptz(3)`
    - `pickedUpAt DateTime? @map("picked_up_at") @db.Timestamptz(3)`
    - `earningsSkippedAt DateTime? @map("earnings_skipped_at") @db.Timestamptz(3)`
    - existing M2a partial index `vendor_orders_sla_open_idx` on `(sla_deadline_at, id) WHERE state IN ('PAID_PENDING_ACCEPT', 'ACCEPTED')` is reused (no duplicate index added)
  - `Fulfillment` changes (`CONTRACT` #2):
    - drop `@unique` on `orderId` (keep `@@unique([orderId, sequence])` and SQL `DROP INDEX IF EXISTS commerce.fulfillments_order_id_key;`)
    - add `heldAtHub Boolean @default(false) @map("held_at_hub")`
    - add `splitReason String? @map("split_reason")`
    - add relation `stops FulfillmentStop[]`
  - New model `FulfillmentStop` (`commerce.fulfillment_stops`):
    - `id`, `orderId`, `fulfillmentId`, `vendorOrderId`, `sequence Int`, `state FulfillmentStopState @default(PENDING_PACK)`, `pickupCodeHash String? @map("pickup_code_hash")`, `pickupCodeEncrypted String? @map("pickup_code_encrypted")`, `pickupCodeAttempts Int @default(0) @map("pickup_code_attempts")`, `pickupCodeLockedAt DateTime? @map("pickup_code_locked_at") @db.Timestamptz(3)`, `readyAt DateTime? @map("ready_at") @db.Timestamptz(3)`, `collectedAt DateTime? @map("collected_at") @db.Timestamptz(3)`, `collectedByActorType ActorType? @map("collected_by_actor_type")`, `collectedByActorId String? @map("collected_by_actor_id")`, `overrideReason String? @map("override_reason")`, `version Int @default(1)`, `createdAt`, `updatedAt`
    - `@@unique([fulfillmentId, sequence])`
    - partial unique index `fulfillment_stops_one_active_per_vendor_order` on `(vendor_order_id) WHERE state <> 'CANCELLED'`
    - tenant trigger `fulfillment_stops_tenant_guard`: verifies `fulfillments.order_id = NEW.order_id` and `vendor_orders.order_id = NEW.order_id`
    - CHECK `pickup_code_attempts BETWEEN 0 AND 5`
    - runtime grants: `SELECT, INSERT, UPDATE`, no `DELETE`/`TRUNCATE`.
  - **Do NOT drop** `bundle_items_bundle_id_fkey` or `bundle_items_product_id_fkey` (per M2c note in `prisma/schema.prisma`).
  - `src/modules/shared/locks.ts`: export `lockFulfillmentsAndStops(tx: Tx, orderId: string): Promise<void>` locking `commerce.fulfillments` (`ORDER BY id FOR UPDATE`) then `commerce.fulfillment_stops` (`ORDER BY id FOR UPDATE`).
  - `customer-views.ts`, `staff-views.ts`, `overview.ts`: switch all singular `order.fulfillment` reads/includes/filters to `order.fulfillments` (selecting primary `sequence = 1` where a single summary is kept, preserving existing API shapes and sorting `overview.ts` deliveredToday cleanly without `orderBy: { fulfillment: ... }`).

- [ ] **Step 1: Write failing tests in `tests/integration/phase2-m3b1-schema.test.ts`**
  Assert: `fulfillments_order_id_key` is absent while `fulfillments_order_id_sequence_key` exists; two fulfillments (`sequence = 1` and `2`) insert on one order; `fulfillment_stops_tenant_guard` rejects cross-order `fulfillmentId`/`vendorOrderId`; `fulfillment_stops_one_active_per_vendor_order` rejects two active stops for one slice and allows a new stop after `CANCELLED`; `pickup_code_attempts` rejects `6`; `delivery_quote_legs` rejects duplicate `(quote_id, seller_id)` and rejects `DELETE` as `beautybox_runtime`; `sellers.visible_to_shoppers` defaults `false`; `lockFulfillmentsAndStops` runs cleanly.
- [ ] **Step 2: Run the failing test** (`LOCAL_PG_PORT=54361` after setup) to confirm red.
- [ ] **Step 3: Update `prisma/schema.prisma`, write `prisma/migrations/20261222000000_phase2_m3b1_marketplace_engine/migration.sql` (additive-first, single transaction, no `CONCURRENTLY`), regenerate Prisma client, update `locks.ts`, `customer-views.ts`, `staff-views.ts`, `overview.ts`, `vendor-helpers.ts`, `phase2-m0-schema.test.ts`, and `phase2-m0-fulfillment-compat.test.ts` (update the old assertions expecting `fulfillments_order_id_key` to exist).**
- [ ] **Step 4: Rebuild local dev/test DBs (`LOCAL_PG_PORT=54361 npm run setup:local -- --reset`), run `npm run db:generate`, `npm run verify`, and targeted integration tests:** `phase2-m3b1-schema.test.ts`, `phase2-m0-schema.test.ts`, `phase2-m0-fulfillment-compat.test.ts`, `phase2-m3a-schema.test.ts`, `phase2-m3a-backfill.test.ts`, `review-fixes.test.ts`. Confirm all pass, then stop `LOCAL_PG_PORT=54361 npm run db:local -- stop`.
- [ ] **Step 5: Commit** (`feat(phase2-m3b1): schema, CONTRACT #2 fulfillment drop, fulfillment-list readers and stop locks`).

---

### Task 2: Pure multi-origin delivery math, Kigali `16:30` cutoff & Rider Pickup Code

**Files:**
- Modify: `src/adapters/routing/bands.ts`
- Create: `src/modules/delivery/marketplace-delivery.ts`
- Create: `src/lib/kigali-cutoff.ts`
- Create: `src/modules/fulfillment/pickup-code.ts`
- Test: `tests/unit/phase2-m3b1-delivery-math.test.ts`

**Interfaces:**
- **Consumes:** `src/modules/delivery/bands.ts` (`haversineMetres`, `bandForDistanceKm`), `src/server/crypto.ts` (check existing helpers; use `encryptField`/`decryptField` and HMAC-SHA256 with a keyed secret from server config / env without logging secrets).
- **Produces:**
  - `BandsRoutingAdapter.route(origin, destination)`: computes distance from the actual `origin` argument (never hardcoded `DISPATCH_POINT`).
  - `src/modules/delivery/marketplace-delivery.ts`:
    - `countThirdPartySellers(sellers: { sellerId: string; sellerType: "FIRST_PARTY" | "THIRD_PARTY" }[]): number`
    - `assertVendorCap(sellers, maxThirdPartyVendors: number): void` (`FIRST_PARTY` excluded from cap per `DR-174` item 3)
    - `maxInterVendorSpreadKm(origins: GeoPoint[]): number`
    - `assertInterVendorSpread(origins: GeoPoint[], maxSpreadKm: number): void` (throws `DomainError("VALIDATION_ERROR", ...)` when `> maxSpreadKm`)
    - `assertBagParcelCapacity(lines: { quantity: number; parcelClass: "STANDARD" | "BULKY" | "SPECIAL_HANDLING" }[], limits: { maxBagTotalUnits: number; maxBagBulkyItems: number }): void`
    - `planMultiOriginDelivery(legs: { sellerId: string; sellerType: "FIRST_PARTY" | "THIRD_PARTY"; legBandFeeRwf: bigint; distanceMetres: number }[], extraStopRateRwf: bigint): { primarySellerId: string; primaryBandFeeRwf: bigint; extraStopFeeRwf: bigint; totalDeliveryRwf: bigint }` (farthest leg determines `primarySellerId` & `primaryBandFeeRwf`; under `DR-174` item 3 caller passes `0n` for absorbed extra-stop fee, or configured rate if set)
  - `src/lib/kigali-cutoff.ts`:
    - `type WeeklyHours` (compatible with existing `src/lib/weekly-hours.ts` format)
    - `evaluateKigaliDeliveryWindow(input: { now: Date; hasThirdPartyShop: boolean; cutoffKigali: string; closingBufferMinutes: number; shopHours: (WeeklyHours | null)[] }): { window: "SAME_DAY" | "NEXT_MORNING"; label: string; reason: "BEFORE_CUTOFF" | "FIRST_PARTY_ONLY" | "AFTER_CUTOFF" | "SHOP_CLOSING_SOON" | "SHOP_CLOSED" }`
    - `DR-175`: when `hasThirdPartyShop` is `false`, returns `SAME_DAY` / `"FIRST_PARTY_ONLY"`. When `true`, uses `Intl.DateTimeFormat` in `Africa/Kigali`; returns `NEXT_MORNING` if `now` is after `cutoffKigali` OR any third-party shop is closed today or has `< closingBufferMinutes` remaining before closing.
  - `src/modules/fulfillment/pickup-code.ts`:
    - `MAX_PICKUP_CODE_ATTEMPTS = 5`
    - `generatePickupCode(): string` (CSPRNG `crypto.randomInt(0, 10000)` zero-padded to 4 digits)
    - `hashPickupCode(stopId: string, code: string): string` (HMAC-SHA256 keyed with server key, bound to `stopId`)
    - `verifyPickupCodeHash(stopId: string, code: string, expectedHash: string): boolean` (`timingSafeEqual`, validates `/^\d{4}$/`)
    - `encryptPickupCode(code: string): string` / `decryptPickupCode(ciphertext: string): string` (via `encryptField` / `decryptField`)
    - `formatSpacedPickupCode(code: string): string` (e.g. `"4  8  2  9"`) and `pickupCodeAriaLabel(code: string): string` (`"Rider pickup code: 4, 8, 2, 9"`).

- [ ] **Step 1: Write failing tests** in `tests/unit/phase2-m3b1-delivery-math.test.ts` covering: `BandsRoutingAdapter` using non-Silverback `origin`; `FIRST_PARTY` + 4 `THIRD_PARTY` allowed vs 5 `THIRD_PARTY` rejected; spread `12.0 km` allowed vs `12.01 km` rejected; bag caps (`20` units ok / `21` refused, `2` bulky ok / `3` refused, `SPECIAL_HANDLING` refused); `planMultiOriginDelivery` farthest leg wins with `0n` absorbed extra-stop fee and with non-zero rate; Kigali `16:30` cutoff (1P-only exempt, `16:29` ok, `16:31` next morning, shop closing at `17:15` at `16:20` = 55 min left → next morning, closed day → next morning); pickup-code CSPRNG format, HMAC verification, wrong `stopId` rejected, timing-safe mismatch, encrypt/decrypt round-trip, spaced formatting & aria label.
- [ ] **Step 2: Run unit test to confirm failure.**
- [ ] **Step 3: Implement the four files cleanly.**
- [ ] **Step 4: Run `npm run verify` and confirm exit `0`** (including existing `bands.test.ts`, `kigali-delivery.test.ts`, `delivery-estimate.test.ts`, `phase2-m3a-money-split.test.ts`).
- [ ] **Step 5: Commit** (`feat(phase2-m3b1): origin-aware band routing, multi-origin delivery, Kigali cutoff and pickup-code math`).

---

### Task 3: Pilot `visibleToShoppers` visibility gate & multi-location stock eligibility

**Files:**
- Modify: `src/modules/inventory/eligibility.ts`, `src/modules/inventory/stock.ts`, `src/modules/inventory/reservations.ts`
- Modify: `src/modules/catalog/catalog.ts`, `src/modules/catalog/offers.ts`
- Modify: `src/modules/cart/cart.ts`, `src/modules/cart/basket.ts`
- Modify: `src/modules/media/publication.ts`
- Modify: `tests/unit/seller-eligibility.test.ts`
- Test: `tests/integration/phase2-m3b1-stock-visibility.test.ts`

**Interfaces:**
- **Consumes:** `Seller.visibleToShoppers` from Task 1.
- **Produces:**
  - `SellerVisibilitySubject` gains `visibleToShoppers: boolean`; `isSellerSellable`, `sellableSellerCondition`, `sellableSellerWhere`, `productVisibilitySelect` require `visibleToShoppers = true` for `THIRD_PARTY` (ignored for `FIRST_PARTY`).
  - `sellableLotConditionForSeller(alias: string, scope: StockScope, settings: MarketplaceVisibilitySettings)` (or upgraded `sellableLotCondition` joining `products` + `sellers` + `dispatch_locations` when multi-location): `FIRST_PARTY` lots must sit at `scope.locationId` (`settings.activeLocationId`); `THIRD_PARTY` lots must sit at an active, approved `DispatchLocation` owned by that lot's product's seller (`d.seller_id = p.seller_id AND d.is_active = true AND d.approval_state = 'APPROVED'`), closing the M2c carry limit (`DR-166`).
  - `lockAndPlanTakes` and `evaluateBasket` and `catalog.ts` and `offers.ts` use the seller-aware lot condition so 3P stock at the shop's own dispatch location is sellable once `marketplaceEnabled && seller.visibleToShoppers`, while 1P stays bound to `activeLocationId`.
  - `/media/[...key]` and `publication.ts` (`accessOf`) inherit `isSellerSellable` so `visibleToShoppers = false` keeps photos private even when `marketplaceEnabled = true`.

- [ ] Write failing unit + integration tests (including the positive control: `marketplaceEnabled=true && visibleToShoppers=true` shows product, stock, offer, bundle, and `/media`; flipping `visibleToShoppers=false` hides all 5 immediately). Run red, implement, run `npm run verify` + targeted integration suites (`phase2-m3b1-stock-visibility.test.ts`, `phase2-m0-visibility-isolation.test.ts`, `phase2-m2c-isolation.test.ts`), stop DB, commit.

---

### Task 4: Finance carry-list closures (`DR-187`)

**Files:**
- Create: `src/modules/payouts/destination.ts`
- Modify: `src/modules/vendors/onboarding.ts` (call `invalidateDraftPayouts(tx, sellerId)` whenever payout destination changes)
- Create: `src/modules/refunds/mismatch.ts`
- Modify: `src/modules/refunds/refunds.ts`, `src/modules/refunds/cases.ts` (keep under-payment `MISMATCH` cases open on obligation-free cases too, until Finance resolves via `resolveRefundMismatch`)
- Modify: `src/modules/ops/summary.ts` (add `VENDOR_EARNINGS_SKIPPED` count & alert for `vendor_orders.earnings_skipped_at IS NOT NULL`)
- Modify: `src/modules/staff/vendors.ts` (add `setSellerVisibleToShoppers`, queuing `MEDIA_PUBLIC_SYNC_BATCH` when visibility flips)
- Test: `tests/integration/phase2-m3b1-finance-carry.test.ts`

**Interfaces:**
- `verifyPayoutDestination(staff: StaffIdentity, sellerId: string, input: { expectedVersion: number; expectedDestinationVersion: number; reason: string }, idempotencyKey: string, requestId: string | null): Promise<{ verifiedAt: string; destinationVersion: number }>` (`payouts.execute` / `FINANCE` or `ADMIN`, requires active seller & destination present, sets `payoutDestinationVerifiedAt = now()`).
- `resolveRefundMismatch(staff: StaffIdentity, refundId: string, input: { expectedVersion: number; resolution: "ACCEPT_PROVIDER_AMOUNT" | "RECORD_EXTRA_SHORTFALL" | "MARK_UNDER_REVIEW_COMPLETE"; resolvedAmountRwf?: number; reference: string; reason: string }, idempotencyKey: string, requestId: string | null)` (`refunds.approve` / `FINANCE` or `ADMIN`, atomic under `lockRefundAggregate`, clears `MISMATCH` flag, records audit, updates allocations or opens `SHORTFALL_PLATFORM`, closes case if done).
- `setSellerVisibleToShoppers(staff: StaffIdentity, sellerId: string, input: { expectedVersion: number; visible: boolean; reason: string }, idempotencyKey: string, requestId: string | null)` (`ADMIN`, audits `SELLER_VISIBILITY_CHANGED`, enqueues `MEDIA_PUBLIC_SYNC_BATCH` for `SELLER` scope).
- Note: `src/modules/settings/admin.ts` keeps `marketplaceEnabled = true` locked off until M3b-2 / DR-170 sign-off.

- [ ] Write failing integration tests proving: destination edit cancels `DRAFT` payout & resets `payoutDestinationVerifiedAt`; `verifyPayoutDestination` enables `reservePayout` after 24h cooldown; under-payment `MISMATCH` on an obligation-free case stays `OPEN` until `resolveRefundMismatch`; `opsSummary()` alerts `VENDOR_EARNINGS_SKIPPED`; `setSellerVisibleToShoppers` toggles visibility and queues media sync batch. Run red, implement, verify, commit.

---

### Task 5: Fulfillment stops, Rider Pickup Code, `SPLIT_OVERRIDE`, `heldAtHub` & complaint payout pause (`DR-185`)

**Files:**
- Create: `src/modules/fulfillment/stops.ts`
- Modify: `src/modules/fulfillment/commands.ts` (`HAND_OVER` refuses dispatch until all active `THIRD_PARTY` stops on that fulfillment are `COLLECTED`; `OVERRIDE_DELIVERY_FEE` sets `isDeliveryOverridden = true`; `CONFIRM_DELIVERY` marks `IN_TRANSIT` 3P slices `DELIVERED` and clears `heldAtHub`)
- Test: `tests/integration/phase2-m3b1-fulfillment-stops.test.ts`

**Interfaces:**
- `ensureStopsForOrder(tx: Tx, orderId: string, fulfillmentId: string): Promise<void>` (creates one `FulfillmentStop` per active non-cancelled slice on `fulfillmentId`, minting encrypted/hashed pickup codes for `THIRD_PARTY` slices).
- `acceptVendorOrder(actor: Actor, input: { orderId: string; vendorOrderId: string; expectedOrderVersion: number }, idempotencyKey: string, requestId: string | null)` (`PAID_PENDING_ACCEPT -> ACCEPTED`, checks active shop member, cancels SLA deadline).
- `markVendorOrderReady(actor: Actor, input: { orderId: string; vendorOrderId: string; expectedOrderVersion: number }, idempotencyKey: string, requestId: string | null)` (`ACCEPTED -> READY_FOR_PICKUP`, stop `PENDING_PACK -> READY_FOR_PICKUP`, sets `readyForPickupAt`).
- `confirmStopPickupByCode(actor: Actor, input: { orderId: string; vendorOrderId: string; code: string }, idempotencyKey: string, requestId: string | null)` (verifies 4-digit code; **failed attempt increments `pickupCodeAttempts` and commits outside throwing transaction** so lockout at `5` persists; valid code clears `pickupCodeEncrypted`, sets stop `COLLECTED`, slice `PICKED_UP`, `pickedUpAt`).
- `opsPickupOverride(staff: StaffIdentity, input: { orderId: string; vendorOrderId: string; expectedOrderVersion: number; reason: string }, idempotencyKey: string, requestId: string | null)` (`fulfillment.write`, audited `OPS_PICKUP_OVERRIDE`, clears code, marks `COLLECTED`/`PICKED_UP`).
- `splitOverrideFulfillment(staff: StaffIdentity, input: { orderId: string; expectedOrderVersion: number; vendorOrderIds: string[]; reason: string }, idempotencyKey: string, requestId: string | null)` (`fulfillment.write`, creates `sequence = max + 1` fulfillment, moves uncollected stops, audits `SPLIT_OVERRIDE`).
- `setFulfillmentHeldAtHub(staff: StaffIdentity, input: { orderId: string; fulfillmentId: string; held: boolean; reason: string }, idempotencyKey: string, requestId: string | null)` (`DR-174` item 1 paused trip flag).
- `setOrderComplaintPayoutPause(staff: StaffIdentity, input: { orderId: string; paused: boolean; reason: string }, idempotencyKey: string, requestId: string | null)` (`DR-175`: toggles `orders.complaintPayoutHoldActive` and syncs seller `payoutHoldActive` when pausing, audited).
- `getDispatchBrief(staff: StaffIdentity, orderId: string)` (returns WhatsApp-ready brief with spaced pickup codes and aria labels; never logs codes).

- [ ] Write failing integration tests for every command, lockout persistence across failed attempts, `HAND_OVER` refusing uncollected 3P stop, `SPLIT_OVERRIDE` sequence isolation, `heldAtHub`, complaint pause, and IDOR checks across vendors. Run red, implement, verify, commit.

---

### Task 6: Multi-origin quote, checkout, `startPayment`, `writeRevisionSlices` & `outcomes` (`DR-184`)

**Files:**
- Modify: `src/modules/delivery/quote.ts`
- Modify: `src/modules/checkout/checkout.ts`
- Modify: `src/modules/payments/start-payment.ts`
- Modify: `src/modules/orders/vendor-orders.ts`
- Modify: `src/modules/payments/outcomes.ts`
- Test: `tests/integration/phase2-m3b1-multi-checkout.test.ts`

**Requirements:**
- When `marketplaceEnabled = false`: existing single-seller Phase 1 path stays unchanged (`planSlices` still refuses 3P lines).
- When `marketplaceEnabled = true`:
  - `requestQuote` groups basket lines by seller, loads each seller's active approved `DispatchLocation`, enforces `assertVendorCap` (`THIRD_PARTY` only), `assertInterVendorSpread` (`<= maxInterVendorSpreadKm`), `assertBagParcelCapacity`, routes each seller leg from its own `origin`, computes `planMultiOriginDelivery` (absorbing extra-stop fees with `0n` when absorbed per `DR-174` item 3), evaluates `evaluateKigaliDeliveryWindow`, and writes `DeliveryQuote` + `DeliveryQuoteLeg` rows.
  - `startPayment` requires `recipientEmail` when the basket contains any `THIRD_PARTY` item (`DR-175`), revalidates every leg's `originVersion` and `isActive` location, writes `primaryDeliveryRwf`, `extraStopDeliveryRwf`, `extraStopRateRwfSnapshot`, `estimatedDeliveryWindow`, lifts the one-seller guard in `planSlices`, and stores `legDeliveryRwf` on each `VendorOrder`.
  - `applyVerifiedSuccess` (`outcomes.ts`): on `APPLIED`, transitions `FIRST_PARTY` slices to `ACCEPTED` and `THIRD_PARTY` slices to `PAID_PENDING_ACCEPT` with `slaDeadlineAt = paidAt + vendorAcceptSlaMinutes`, creates primary `Fulfillment` + `FulfillmentStop` rows for 3P orders, and enqueues `VENDOR_ORDER_SLA_CHECK` (due at 15 min) + `VENDOR_NOTIFICATION_SEND` (`ORDER_PAID`).

- [ ] Write failing tests covering: 1P + 4 3P allowed, 5 3P rejected, `> 12 km` spread rejected, bag cap rejected, missing email on 3P rejected, `16:31` Kigali next-morning promise, multi-origin `DeliveryQuoteLeg` persistence, `startPayment` origin-version staleness check, and `applyVerifiedSuccess` creating `PAID_PENDING_ACCEPT` + `FulfillmentStop` + SLA job while keeping 1P slices `ACCEPTED`. Run red, implement, verify, commit.

---

### Task 7: `VENDOR_ORDER_SLA_CHECK`, `ORDER_CHOICE_DEADLINE`, multi-location `resolveStockHold`, suspended-slice cancel & return delivery split (`DR-185`, `DR-186`)

**Files:**
- Create: `src/modules/orders/sla.ts`
- Create: `src/modules/orders/choice.ts`
- Modify: `src/modules/orders/slice-commands.ts`
- Modify: `src/modules/returns/returns.ts`
- Modify: `src/modules/ledger/earnings.ts` (set `vendor_orders.earnings_skipped_at` when skipping a slice so `opsSummary` alerts)
- Modify: `src/modules/jobs/deferred.ts`, `src/modules/jobs/worker.ts`
- Test: `tests/integration/phase2-m3b1-sla-choice.test.ts`

**Requirements:**
- `handleVendorOrderSlaCheck(job)`: at `15 min` open, sets `slaNudgeSentAt` & audits `VENDOR_SLA_NUDGE` (re-queues for `30 min`); at `30 min` open, sets `slaAlertSentAt` & audits `VENDOR_SLA_CALL_ALERT` (re-queues for `60 min`); at `60 min` open, cancels the still-`PAID_PENDING_ACCEPT` slice via `cancelVendorOrder` (`SYSTEM` actor) and refunds immediately (`DR-175`). Uses shop hours in `Africa/Kigali` so closed hours do not burn SLA time.
- `openShopperChoiceIfNeeded` / `respondToShopperChoice(session/staff, orderId, choice: "DELIVER_REMAINING" | "CANCEL_REST")` / `handleOrderChoiceDeadline(job)`: wires F1 (`DR-149`) cleanly, pausing dispatch of surviving slices while `shopperChoiceState === "PENDING"` and auto-cancelling surviving slices when deadline expires.
- `slice-commands.ts`: uses snapshotted `extraStopRateRwfSnapshot` and `order.isDeliveryOverridden` (closing M3a carry item); marks the slice's `FulfillmentStop` `CANCELLED`; upgrades `resolveStockHold` to reallocate surviving `THIRD_PARTY` slices at their own active approved `DispatchLocation` and wake them to `PAID_PENDING_ACCEPT`; adds `cancelSuspendedSliceAndDispatch(staff, input, key, reqId)` for suspended-seller orders (spec §4.3.A).
- `returns.ts`: splits `deliveryRefundRwf` only across the slices present in that return using `LR1` (never charging an unreturned shop for another shop's faulty item, closing M3a carry item).
- Remove `VENDOR_ORDER_SLA_CHECK` and `ORDER_CHOICE_DEADLINE` from `DEFERRED_JOB_TYPES` in `deferred.ts` and register both real handlers in `worker.ts` (`VENDOR_PAYOUT_BATCH` stays deferred until M3b-2 / automated batch scheduling).

- [ ] Write failing tests covering SLA 15/30/60 transitions (with closed-hour pause), F1 shopper choice `DELIVER_REMAINING`, `CANCEL_REST`, and `AUTO_CANCELLED`, multi-location `resolveStockHold` waking 3P slices, `cancelSuspendedSliceAndDispatch`, snapshotted `extraStopRateRwfSnapshot` / `isDeliveryOverridden`, and multi-shop return delivery-refund split. Run red, implement, verify, commit.

---

### Task 8: M3b-1 HTTP API routes, contract `CC-54` v1.2.18 & two-tenant IDOR suite

**Files:**
- Create routes (`z.strictObject`, `Cache-Control: private, no-store`, capability/tenant checks):
  - `src/app/api/v1/vendor/orders/route.ts` (`GET`)
  - `src/app/api/v1/vendor/orders/[vendorOrderId]/route.ts` (`GET`)
  - `src/app/api/v1/vendor/orders/[vendorOrderId]/accept/route.ts` (`POST`)
  - `src/app/api/v1/vendor/orders/[vendorOrderId]/ready/route.ts` (`POST`)
  - `src/app/api/v1/vendor/orders/[vendorOrderId]/pickup-code/route.ts` (`POST`)
  - `src/app/api/v1/vendor/orders/[vendorOrderId]/cancel/route.ts` (`POST`)
  - `src/app/api/v1/orders/[orderId]/choice/route.ts` (`POST`)
  - `src/app/api/v1/staff/payouts/route.ts` (`GET`, `POST`)
  - `src/app/api/v1/staff/payouts/[payoutId]/approve/route.ts` (`POST`)
  - `src/app/api/v1/staff/payouts/[payoutId]/resolve/route.ts` (`POST`)
  - `src/app/api/v1/staff/refunds/[refundId]/mismatch/route.ts` (`POST`)
  - `src/app/api/v1/staff/vendors/[sellerId]/payout-destination/verify/route.ts` (`POST`)
  - `src/app/api/v1/staff/vendors/[sellerId]/visibility/route.ts` (`POST`)
  - `src/app/api/v1/staff/orders/[orderId]/stops/override/route.ts` (`POST`)
  - `src/app/api/v1/staff/orders/[orderId]/dispatch-brief/route.ts` (`GET`)
  - `src/app/api/v1/staff/orders/[orderId]/split/route.ts` (`POST`)
  - `src/app/api/v1/staff/orders/[orderId]/complaint-hold/route.ts` (`POST`)
  - `src/app/api/v1/staff/orders/[orderId]/cancel-suspended-slice/route.ts` (`POST`)
- Modify: `scripts/contract/build-contract.mjs`, regenerate `docs/api/API-Contract-v1.2.openapi.json` (`CC-54`, version `1.2.18`).
- Test: `tests/integration/phase2-m3b1-api-idor.test.ts` (seller B tries every vendor route with seller A's IDs → 404; staff vs vendor cross-auth → 401/403; unknown body fields → 422; vendor responses omit parent order totals, competing slices, customer phone/email/GPS; `payoutCode` HTTP mapping documented & tested).

- [ ] Write failing contract & IDOR suite, implement routes + contract generator, run `node scripts/contract/build-contract.mjs`, `npm run contract:check`, `npm run verify`, and `phase2-m3b1-api-idor.test.ts`, commit.

---

### Task 9: Exit-gate concurrency races & `EXPLAIN (ANALYZE, BUFFERS)` index plans

**Files:**
- Test: `tests/integration/phase2-m3b1-races.test.ts`
- Test: `tests/integration/phase2-m3b1-indexes.test.ts`

**Checks:**
- Pool size `3` (`DR-011` stress):
  1. `VENDOR_ORDER_SLA_CHECK` at minute 60 racing `acceptVendorOrder` (10 rounds → 1 winner, 0 deadlocks, 0 lock/statement timeouts).
  2. `ORDER_CHOICE_DEADLINE` racing `respondToShopperChoice` (10 rounds → 1 winner, 0 deadlocks).
  3. Concurrent wrong `confirmStopPickupByCode` guesses hitting lockout at `5` (all serialized, never exceeds 5, never rolls back attempt count).
  4. Concurrent `reservePayout` racing `setOrderComplaintPayoutPause` & `resolveRefundMismatch` (0 deadlocks, exact balances).
  5. `HAND_OVER` racing `cancelVendorOrder` / `splitOverrideFulfillment` (0 deadlocks, stock moves once).
- `EXPLAIN (ANALYZE, BUFFERS)` on `10,000` synthetic rows with no forced planner settings:
  - `vendor_orders_sla_open_idx` (reused from M2a; no duplicate index)
  - `fulfillment_stops_fulfillment_id_sequence_key` & `fulfillment_stops_one_active_per_vendor_order`
  - `delivery_quote_legs_quote_id_seller_id_key`

- [ ] Write and run both suites, fix any index miss or lock ordering issue, commit.

---

### Task 10: Documentation & M3b-1 release record

**Files:**
- Modify: `AGENTS.md` (next decision → **DR-188**, next contract change → **CC-55**)
- Modify: `docs/DECISION-LOG.md` (`DR-182`–`DR-187`)
- Modify: `docs/CONTRACT-CHANGES.md` (`CC-54`, v1.2.18)
- Modify: `docs/DEPLOYMENT.md` (M3b-1 migration runbook including `CONTRACT` #2 pre/post SQL checks & rollback notes)
- Modify: `docs/RELEASE-CHECKLIST.md` (update `P2-G3` and G5 migration compatibility item)
- Modify: `docs/PROGRESS.md` (dated `22 December 2026` M3b-1 status + M3b-2 next steps)
- Modify: `docs/TEST-EVIDENCE.md` (exact results + **what was not run, and why**)

- [ ] Update all 7 docs cleanly, run `npm run verify`, `npm run contract:check`, confirm `git diff` has no secrets, commit.
