# BeautyBOX Phase 2 — Milestone 2a (First-Party Order Slices, Primary Seller Dual-Write & Forward-Compatible Jobs) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every order revision written by `upsertOrderSnapshot` gets a `FIRST_PARTY` Vendor Order slice, the slice follows the order through payment, preparation, hand-over, delivery, hold and cancellation, new orders always carry `primary_seller_id`, and the job worker already knows every job type that Milestone 3 will enqueue — all while `marketplaceEnabled = false` and with no change a shopper or staff member can see.

**Architecture:** A new `commerce.vendor_orders` table sits beneath `commerce.orders` (one row per seller per `snapshot_revision`). A new deep module `src/modules/orders/vendor-orders.ts` owns slice planning, the reference format `BB-XXXX-XXXX-R{rev}-{sliceIndex}`, the pure order-state-to-slice-state mapping, DR-011 locking (`vendor_orders` after `order`, before `payment_attempt`) and the single sync call. It is called from three existing choke points only: `upsertOrderSnapshot` (`src/modules/payments/start-payment.ts`), `applyVerifiedSuccess` (`src/modules/payments/outcomes.ts`) and the end of the `applyOrderCommand` transaction (`src/modules/fulfillment/commands.ts`, which also covers `cancelOrder`). A `BEFORE INSERT` trigger fills `orders.primary_seller_id` from `seller_id`, so the live M1 build stays correct in the window between migration and deploy. New `JobType` values get *deferring* handlers that never complete a job, so a later rollback from M3 to M2 parks nothing as `NO_HANDLER`.

**Tech Stack:** Next.js 16.4.6, React 19.3.1, TypeScript 6.0.3, Prisma 7.10.1 (`@prisma/adapter-pg`), PostgreSQL 16 (local/CI) / Supabase PostgreSQL 17 (hosted), Vitest 4.1.12, Playwright 1.64.1.

**Spec:** [docs/superpowers/specs/2026-12-14-phase2-marketplace-design.md](../specs/2026-12-14-phase2-marketplace-design.md) §4.2 item M2 ("Inside `upsertOrderSnapshot` … dual-write 1P `VendorOrder` on **every** `snapshotRevision` (new checkouts AND retried unpaid Phase 1 orders); deploy M3 background job handlers early (since `OutboxJob` marks unknown handlers `NEEDS_REVIEW`) while `marketplaceEnabled=false`"), §4.3.D `VendorOrderState`, DR-011 lock order, index list items 1–2, §11.2 items 3 and 5; [docs/PROGRESS.md](../../PROGRESS.md) M0 handoff ("**M2** — Dual-write `orders.primary_seller_id` on new orders, then backfill nulls again").

**Plan family:** M2 ships as three plans, merged to `main` in order, each with all marketplace flags off: **M2a (this plan)** → [M2b vendor app, PWA, push and Google sign-in](2026-12-16-phase2-m2b-vendor-app-pwa-identity.md) → [M2c vendor catalogue, offers, bundles and moderation](2026-12-16-phase2-m2c-vendor-catalogue-moderation.md). M2a ships first because it touches the payment path and must bed in before vendor features land.

---

## Global Constraints

- **Node & tooling:** Node `>=22.12.0 <23`; local Postgres on port `55346`; PowerShell syntax (`;`, never `&&`).
- **DR-037 migration safety:** `20261216000000_phase2_m2a_vendor_orders` is additive only. It runs in one transaction under `hosted-migrate.ts` (`lock_timeout 5s`, `statement_timeout 60s`, no `CONCURRENTLY`). It adds `JobType` values and MUST NOT use them in the same file (PostgreSQL `55P04`). The live build `52be72f` (M1) must pass its integration, checkout and shopper app checks against a database with this migration applied.
- **No foreign key from `order_lines` to `vendor_orders` yet.** The live M1 build writes order lines without slices; that FK and the historical backfill are M3a work (spec §4.2 M3a). Do not add them here.
- **Hosted databases and providers are out of bounds for the implementer.** Never run `hosted:*`, `staging:*` or `prod:*` scripts, never read `.env*.local`, pawaPay sandbox only, synthetic data only. The hosted apply is an operator step recorded in `docs/DEPLOYMENT.md`.
- **No visible change.** No new page, no API change, no copy change; `marketplaceEnabled` stays `false`. Therefore no contract change in M2a.
- **Numbering:** this plan takes **DR-155 to DR-158**. M2b starts at DR-159, M2c at DR-163. M2a takes no CC number (M2b takes CC-51, M2c CC-52). DR-048/049 and CC-23 stay reserved for PR #3.
- **Commits:** author Joshuahobby only; no attribution trailers.

---

## Review Focus

1. **Every revision has exactly one slice per seller, and old revisions are marked, not rewritten (`Task 2`):** a new checkout, a staff draft payment and a retried unpaid order (revision 1 → 2 → 3) each produce one `FIRST_PARTY` slice per revision with reference `<order>-R<rev>-1`; revision 2 makes revision 1's slice `superseded_at IS NOT NULL` with its state unchanged; a retry whose basket would include a product of another seller is refused with no order, line or slice written.
2. **Slice state never drifts from order state (`Task 3`):** for every reachable order state (`AWAITING_PAYMENT`, `PAID`, `PREPARING`, `ON_HOLD` with each hold reason, `DISPATCHED`, `DELIVERED`, `CANCELLED`) the current-revision slice equals `firstPartySliceState(order)`; payment success goes `AWAITING_PAYMENT → ACCEPTED` with `accepted_at` set and never passes through `PAID_PENDING_ACCEPT`.
3. **DR-011 lock order holds under contention (`Task 3`):** 25 concurrent pairs of payment success and staff `HOLD` on the same order finish with zero PostgreSQL `40P01` deadlocks, and a source-order test proves `vendor_orders` is locked after `orders` and before `payment_attempts` in both `lockPaymentAggregate` and `lockOrder`.
4. **Primary seller is never null on new rows, even from the old build (`Task 1`):** an insert that omits `primary_seller_id` (the M1 code path) gets `seller_id`; an explicit value is kept; the migration backfill leaves `COUNT(*) WHERE primary_seller_id IS NULL = 0`.
5. **Forward-compatible jobs never complete and never exhaust (`Task 4`):** every `JobType` value has a registered handler (exhaustive test over the Prisma enum); a `VENDOR_ORDER_SLA_CHECK` or `VENDOR_PAYOUT_EXECUTE` job claimed 60 times stays `RETRY_DUE` with `last_error_code = 'HANDLER_NOT_ENABLED'`, never `SUCCEEDED` and never `NEEDS_REVIEW`.

---

## File Structure

| File | Responsibility | Task |
| --- | --- | --- |
| `prisma/schema.prisma`, `prisma/migrations/20261216000000_phase2_m2a_vendor_orders/migration.sql` | `VendorOrderState` enum, `VendorOrder` model and table, indexes, CHECKs, grants, `primary_seller_id` trigger and backfill, four new `JobType` values | 1 |
| `tests/integration/phase2-m2a-schema.test.ts` | Table, constraint, grant, trigger and backfill assertions | 1 |
| `src/modules/orders/vendor-orders.ts` | Slice planning, reference, state mapping, transition table, lock, write-per-revision and sync | 2, 3 |
| `tests/unit/vendor-order-slices.test.ts` | Pure planning, reference and mapping tests | 2, 3 |
| `src/modules/payments/start-payment.ts` | `upsertOrderSnapshot` sets `primarySellerId` and writes the revision's slices | 2 |
| `scripts/seed-demo-orders.ts` | Demo orders get slices through the same module | 2 |
| `src/modules/payments/outcomes.ts`, `src/modules/fulfillment/commands.ts` | Lock slices in DR-011 position; sync after every order-state write | 3 |
| `tests/integration/phase2-m2a-vendor-orders.test.ts` | Revision, state-mirroring, retry and concurrency suite | 2, 3 |
| `src/modules/jobs/deferred.ts`, `src/modules/jobs/worker.ts` | Deferring handlers, `NEVER_EXHAUST` membership, exhaustive registration | 4 |
| `tests/unit/job-handlers-exhaustive.test.ts`, `tests/integration/phase2-m2a-jobs.test.ts` | Every enum value handled; deferring jobs never finish | 4 |
| `docs/DECISION-LOG.md`, `docs/PROGRESS.md`, `docs/DEPLOYMENT.md`, `docs/RELEASE-CHECKLIST.md`, `docs/TEST-EVIDENCE.md`, `AGENTS.md` | DR-155–DR-158, migration runbook and compatibility evidence, numbering line | 5 |

---

### Task 1: Migration — `vendor_orders`, primary-seller trigger and forward job types

**Files:**
- Modify: `prisma/schema.prisma`
- Create: `prisma/migrations/20261216000000_phase2_m2a_vendor_orders/migration.sql`
- Create: `tests/integration/phase2-m2a-schema.test.ts`

**Interfaces:**
- Consumes: `commerce.orders` (`id`, `seller_id`, `primary_seller_id`, `snapshot_revision`, `reference`), `commerce.sellers`, `commerce."SellerType"`, `commerce."JobType"`, the DR-009 grant block pattern in `prisma/migrations/20261215000000_phase2_m0_foundation/migration.sql`.
- Produces:
  - `enum VendorOrderState { AWAITING_PAYMENT PAID_PENDING_ACCEPT ACCEPTED READY_FOR_PICKUP PICKED_UP IN_TRANSIT DELIVERED CANCELLED_BEFORE_PICKUP ON_HOLD }` (spec §4.3.D, exact).
  - `model VendorOrder` → `commerce.vendor_orders`: `id uuid`, `orderId`, `snapshotRevision Int`, `sellerId`, `sellerType SellerType` (snapshot), `sliceIndex Int`, `reference String @unique`, `state VendorOrderState @default(AWAITING_PAYMENT)`, `subtotalRwf BigInt`, `lineCount Int`, `slaDeadlineAt DateTime?`, `acceptedAt DateTime?`, `supersededAt DateTime?`, `version Int @default(1)`, `createdAt`, `updatedAt`; relations to `Order` and `Seller` with `onDelete: Restrict`; `@@unique([orderId, snapshotRevision, sellerId])`, `@@unique([orderId, snapshotRevision, sliceIndex])`, `@@index([sellerId, state, createdAt(sort: Desc), id])`.
  - `JobType` gains `VENDOR_PUSH_SEND`, `MEDIA_PUBLIC_SYNC_BATCH`, `VENDOR_ORDER_SLA_CHECK`, `VENDOR_PAYOUT_EXECUTE` (DR-158).
  - Trigger function `commerce.orders_fill_primary_seller()` and trigger `orders_fill_primary_seller` `BEFORE INSERT ON commerce.orders`.

- [ ] **Step 1: Write the failing schema test**

`tests/integration/phase2-m2a-schema.test.ts` (use `ownerQuery`, `resetDatabase`, `seedShop` from `./harness`):
- `creates vendor_orders with the spec indexes` — `pg_indexes` has `vendor_orders_seller_id_state_created_at_id_idx` and partial index `vendor_orders_sla_open_idx` whose definition contains `WHERE (state = ANY (ARRAY['PAID_PENDING_ACCEPT'…, 'ACCEPTED'…]))`.
- `rejects malformed slices` — inserts fail with `23514` for `slice_index = 0`, `subtotal_rwf = -1`, `line_count = 0`, reference `BB-1234-ABCD-R0-1`, and `accepted_at IS NULL` while `state = 'ACCEPTED'`; fail with `23505` for a second row with the same `(order_id, snapshot_revision, seller_id)`.
- `runtime role can insert and update but not delete or truncate` — as `beautybox_runtime`: `DELETE` and `TRUNCATE` raise `42501`.
- `fills primary_seller_id on insert when omitted and keeps an explicit value` — raw insert without the column gets `seller_id`; insert with a different seller keeps it.
- `backfill leaves no null primary seller` — `SELECT count(*) FROM commerce.orders WHERE primary_seller_id IS NULL` is `0` after migrate on a seeded database that had nulls (insert a null row by disabling the trigger as owner inside the test, re-run the migration's backfill statement, assert `0`).
- `job types exist` — `enum_range(NULL::commerce."JobType")` contains the four new values.

- [ ] **Step 2: Run it and expect FAIL**

```powershell
npm run test:integration -- tests/integration/phase2-m2a-schema.test.ts
```
Expected: FAIL — relation `commerce.vendor_orders` does not exist.

- [ ] **Step 3: Write the schema and migration**

Add the enum, model, back-relations (`Order.vendorOrders`, `Seller.vendorOrders`) and job types to `prisma/schema.prisma`. Migration, in order:
1. `ALTER TYPE commerce."JobType" ADD VALUE IF NOT EXISTS` × 4 (never referenced later in the file).
2. `CREATE TYPE commerce."VendorOrderState"`; `CREATE TABLE commerce.vendor_orders` with FKs to `orders(id)` and `sellers(id)` `ON DELETE RESTRICT`.
3. CHECKs: `vendor_orders_slice_index_positive` (`slice_index >= 1`), `vendor_orders_subtotal_nonnegative`, `vendor_orders_line_count_positive`, `vendor_orders_revision_positive`, `vendor_orders_reference_format` (`reference ~ '^BB-[2-9A-HJKMNP-TV-Z]{4}-[2-9A-HJKMNP-TV-Z]{4}-R[1-9][0-9]*-[1-9][0-9]*$'`, the alphabet of `src/modules/orders/reference.ts`), `vendor_orders_accepted_at` (`state <> 'ACCEPTED' OR accepted_at IS NOT NULL`).
4. Unique indexes and the two spec indexes; the SLA index is `CREATE INDEX vendor_orders_sla_open_idx ON commerce.vendor_orders (sla_deadline_at, id) WHERE state IN ('PAID_PENDING_ACCEPT','ACCEPTED')`.
5. `orders_fill_primary_seller()` (`NEW.primary_seller_id := COALESCE(NEW.primary_seller_id, NEW.seller_id)`, `SET search_path = ''`, matching the `20261030000000` trigger hardening) and its trigger.
6. Backfill: `UPDATE commerce.orders SET primary_seller_id = seller_id WHERE primary_seller_id IS NULL`.
7. DR-009 block: `GRANT SELECT, INSERT, UPDATE` on `vendor_orders` to `beautybox_runtime`; `REVOKE DELETE, TRUNCATE`.

```powershell
npx prisma validate; npm run db:generate; npm run db:migrate
```

- [ ] **Step 4: Run it and expect PASS**

```powershell
npm run test:integration -- tests/integration/phase2-m2a-schema.test.ts tests/integration/phase2-m0-schema.test.ts
```
Expected: PASS (the M0 schema test keeps passing).

- [ ] **Step 5: Commit**

```powershell
git add prisma/schema.prisma prisma/migrations/20261216000000_phase2_m2a_vendor_orders tests/integration/phase2-m2a-schema.test.ts
git commit -m "db(phase2-m2a): add vendor_orders, primary seller fill trigger and forward job types"
```

---

### Task 2: Write a first-party slice on every order revision

**Files:**
- Create: `src/modules/orders/vendor-orders.ts`
- Create: `tests/unit/vendor-order-slices.test.ts`
- Create: `tests/integration/phase2-m2a-vendor-orders.test.ts`
- Modify: `src/modules/payments/start-payment.ts` (`upsertOrderSnapshot`, lines 214–301)
- Modify: `scripts/seed-demo-orders.ts` (order creation at line 74)

**Interfaces:**
- Consumes: `upsertOrderSnapshot(tx, { session, checkout, quote, ctx, basket, productsRwf, deliveryRwf, totalRwf })` (private), `ctx.location.sellerId`, the revision's `order_lines` joined through `variants` to `products.seller_id` (basket lines carry no seller id; verified at `start-payment.ts:283-297`), `Tx` from `@/server/db`, `DomainError`.
- Produces (exported from `src/modules/orders/vendor-orders.ts`):
  ```ts
  export type SliceLine = { sellerId: string; lineTotalRwf: bigint };
  export type PlannedSlice = { sellerId: string; sliceIndex: number; subtotalRwf: bigint; lineCount: number };
  export function planSlices(lines: readonly SliceLine[], orderSellerId: string): PlannedSlice[];
  export function vendorOrderReference(orderReference: string, snapshotRevision: number, sliceIndex: number): string;
  export async function writeRevisionSlices(tx: Tx, input: { orderId: string; orderReference: string; snapshotRevision: number; orderSellerId: string }): Promise<void>; // reads that revision's order_lines → variants → products.seller_id
  ```
  `planSlices` puts the order's own seller at `sliceIndex = 1`, then other sellers by ascending `sellerId`. In M2a it throws `DomainError("CONFLICT", …)` when any line's seller differs from `orderSellerId` (third-party goods must never reach checkout while `marketplaceEnabled = false`; M3b lifts this). `writeRevisionSlices` sets `superseded_at = now()` on slices of earlier revisions of the same order, then inserts the new revision's slices with `sellerType` read from `sellers`.

- [ ] **Step 1: Write failing tests**

`tests/unit/vendor-order-slices.test.ts`:
- `plans one first-party slice with the summed subtotal and line count`.
- `refuses a line from another seller while slices are first-party only` — `toThrow` with code `CONFLICT`.
- `builds the reference BB-XXXX-XXXX-R2-1` and `rejects revision 0 and slice 0` (throws `RangeError`).

`tests/integration/phase2-m2a-vendor-orders.test.ts` (harness: `seedShop`, `newCustomer`, `addToCart`, `readyCheckout`, `pay`):
- `a new checkout writes one FIRST_PARTY slice for revision 1` — reference `${order.reference}-R1-1`, `state = AWAITING_PAYMENT`, `subtotalRwf = order.productsRwf`, `order.primarySellerId = order.sellerId`.
- `a retried unpaid order writes a slice per revision and marks older ones superseded` — fail payment twice (pawaPay sandbox fake adapter), retry; revisions 1–3 each have one slice; revisions 1 and 2 have `supersededAt` set and `state = AWAITING_PAYMENT`; revision 3 has `supersededAt = null`.
- `a staff draft payment writes the slice` — `prepareStaffCheckout` then `requestStaffDraftPayment`.
- `a refused slice plan rolls back the whole snapshot` — as table owner, move one carted product to a THIRD_PARTY seller (`ownerQuery`) after the checkout is ready; `startPayment` rejects (the basket eligibility check or `planSlices`, whichever runs first — `planSlices` is the backstop proved by the unit test); `order`, `order_lines`, `vendor_orders` counts unchanged.

- [ ] **Step 2: Run and expect FAIL**

```powershell
npm run test:unit -- tests/unit/vendor-order-slices.test.ts; npm run test:integration -- tests/integration/phase2-m2a-vendor-orders.test.ts
```
Expected: FAIL — module `@/modules/orders/vendor-orders` not found.

- [ ] **Step 3: Implement**

Create the module with the signatures above. In `upsertOrderSnapshot`: add `primarySellerId: ctx.location.sellerId` to the `order.create` data; after the order lines are written (both the create and the retry branch), call `writeRevisionSlices(tx, { orderId: order.id, orderReference: order.reference, snapshotRevision: order.snapshotRevision, orderSellerId: ctx.location.sellerId })`. Update the lock-order comment to `checkout → cart → order → vendor_orders → attempt → reservation → lots → receipt`. In `scripts/seed-demo-orders.ts`, call `writeRevisionSlices` after creating each demo order.

- [ ] **Step 4: Run and expect PASS**

```powershell
npm run test:unit -- tests/unit/vendor-order-slices.test.ts; npm run test:integration -- tests/integration/phase2-m2a-vendor-orders.test.ts tests/integration/payments.test.ts tests/integration/checkout.test.ts
```

- [ ] **Step 5: Commit**

```powershell
git add src/modules/orders/vendor-orders.ts src/modules/payments/start-payment.ts scripts/seed-demo-orders.ts tests/unit/vendor-order-slices.test.ts tests/integration/phase2-m2a-vendor-orders.test.ts
git commit -m "feat(phase2-m2a): write a first-party order slice on every snapshot revision"
```

---

### Task 3: Keep slices in step with the order, in DR-011 lock order

**Files:**
- Modify: `src/modules/orders/vendor-orders.ts`
- Modify: `src/modules/payments/outcomes.ts` (`lockPaymentAggregate` line 36; every branch of `applyVerifiedSuccess` that writes `order.state`: lines 93, 188–189 and the cancellation/overpayment branches)
- Modify: `src/modules/fulfillment/commands.ts` (`lockOrder` line 50; end of the `applyOrderCommand` transaction after the `switch`)
- Modify: `tests/unit/vendor-order-slices.test.ts`, `tests/integration/phase2-m2a-vendor-orders.test.ts`

**Interfaces:**
- Consumes: `Order` (`state`, `holdReason`, `snapshotRevision`), `cancelOrder(tx, order, reason, actor)` (only caller: `commands.ts:239`).
- Produces:
  ```ts
  export function firstPartySliceState(order: Pick<Order, "state">): VendorOrderState;
  export function canMoveSlice(from: VendorOrderState, to: VendorOrderState): boolean;
  export async function lockVendorOrders(tx: Tx, orderId: string): Promise<void>; // SELECT id … WHERE order_id = $1 ORDER BY id FOR UPDATE
  export async function syncFirstPartySlices(tx: Tx, orderId: string): Promise<void>;
  ```
  Mapping (DR-156): `AWAITING_PAYMENT → AWAITING_PAYMENT`; `PAID → ACCEPTED`; `PREPARING → ACCEPTED`; `ON_HOLD → ON_HOLD`; `DISPATCHED → IN_TRANSIT`; `DELIVERED → DELIVERED`; `CANCELLED → CANCELLED_BEFORE_PICKUP`. `syncFirstPartySlices` updates only current-revision (`superseded_at IS NULL`) `FIRST_PARTY` slices whose state differs, sets `acceptedAt` the first time a slice becomes `ACCEPTED`, increments `version`, and throws `DomainError("CONFLICT")` if `canMoveSlice` refuses (for example `DELIVERED → ACCEPTED`). It is idempotent, so M3a's backfill can reuse it.

- [ ] **Step 1: Write failing tests**

Unit:
- `maps every OrderState to the spec slice state` — table test over all seven `OrderState` values.
- `never maps a first-party payment to PAID_PENDING_ACCEPT`.
- `refuses moves out of DELIVERED and CANCELLED_BEFORE_PICKUP`; `allows ON_HOLD back to ACCEPTED`.
- `locks vendor_orders after orders and before payment_attempts` — read `outcomes.ts` and `commands.ts` source text; assert the index of `lockVendorOrders(` lies between the `commerce.orders … FOR UPDATE` and `commerce.payment_attempts … FOR UPDATE` statements in `lockPaymentAggregate`, and after the `orders` lock in `lockOrder`.

Integration (`phase2-m2a-vendor-orders.test.ts`):
- `payment success moves the slice to ACCEPTED with accepted_at` — via `pay` + `settleAndDrain`.
- `a stock shortfall at payment puts the slice ON_HOLD` and `resuming preparation returns it to ACCEPTED`.
- `an amount mismatch puts the slice ON_HOLD`.
- `hand-over, delivery and cancellation mirror to IN_TRANSIT, DELIVERED and CANCELLED_BEFORE_PICKUP` — through `applyOrderCommand` (`START_PREPARATION`, `ASSIGN_RIDER`, `HAND_OVER`, `RECORD_DELIVERY`; separate order for `CANCEL` before and after payment).
- `superseded slices are never touched by sync`.
- `concurrent payment success and staff hold never deadlock` — 25 iterations of `Promise.allSettled([applyVerifiedSuccess(...), applyOrderCommand(staff, id, { action: "HOLD", … }, key(), null)])`; no rejection has PostgreSQL code `40P01`; final slice state equals `firstPartySliceState(order)`.

- [ ] **Step 2: Run and expect FAIL**

```powershell
npm run test:unit -- tests/unit/vendor-order-slices.test.ts; npm run test:integration -- tests/integration/phase2-m2a-vendor-orders.test.ts
```

- [ ] **Step 3: Implement**

Add the four exports. Call `lockVendorOrders` in `lockPaymentAggregate` between the `orders` and `payment_attempts` locks, and in `lockOrder` after the `orders` lock. Call `syncFirstPartySlices(tx, order.id)` after each `order.update` that changes `state` in `applyVerifiedSuccess`, and once at the end of the `applyOrderCommand` transaction (after the `switch`, before the audit write), which covers `cancelOrder`.

- [ ] **Step 4: Run and expect PASS**

```powershell
npm run test:unit -- tests/unit/vendor-order-slices.test.ts; npm run test:integration -- tests/integration/phase2-m2a-vendor-orders.test.ts tests/integration/payments.test.ts tests/integration/phase2-m0-fulfillment-compat.test.ts
```
Then the whole integration suite: `npm run test:integration` (expect the M1 baseline count plus the new tests, 8 external skipped).

- [ ] **Step 5: Commit**

```powershell
git add src/modules/orders/vendor-orders.ts src/modules/payments/outcomes.ts src/modules/fulfillment/commands.ts tests/unit/vendor-order-slices.test.ts tests/integration/phase2-m2a-vendor-orders.test.ts
git commit -m "feat(phase2-m2a): mirror order state into first-party slices in DR-011 lock order"
```

---

### Task 4: Forward-compatible job handlers

**Files:**
- Create: `src/modules/jobs/deferred.ts`
- Modify: `src/modules/jobs/worker.ts` (`HANDLERS` line 28, `NEVER_EXHAUST` line 49)
- Create: `tests/unit/job-handlers-exhaustive.test.ts`, `tests/integration/phase2-m2a-jobs.test.ts`

**Interfaces:**
- Consumes: `ClaimedJob`, `JobOutcome` (`{ kind: "RETRY"; afterSeconds; errorCode? }`), `settleJob(job, outcome, maxAttempts)`, `runDueJobs({ batchSize, maxRuntimeMs, onlyJobId? })`, `JobType` from `@/generated/prisma/client`.
- Produces:
  ```ts
  export const DEFERRED_RETRY_SECONDS = 21_600; // 6 hours
  export const HANDLER_NOT_ENABLED = "HANDLER_NOT_ENABLED";
  export function deferredHandler(): (job: ClaimedJob) => Promise<JobOutcome>; // always RETRY, never DONE
  export const DEFERRED_JOB_TYPES: readonly JobType[]; // ["VENDOR_PUSH_SEND", "MEDIA_PUBLIC_SYNC_BATCH", "VENDOR_ORDER_SLA_CHECK", "VENDOR_PAYOUT_EXECUTE"]
  export const handledJobTypes: () => readonly JobType[]; // from worker.ts, for the exhaustive test
  ```
  Each deferred type is registered in `HANDLERS` and added to `NEVER_EXHAUST`. M2b replaces `VENDOR_PUSH_SEND`'s handler with the real one and M2c replaces `MEDIA_PUBLIC_SYNC_BATCH`'s (each leaves `NEVER_EXHAUST` then); M3a and M3b replace the other two. Rule recorded in DR-158: *a job type is added, with a deferring handler, at least one release before the release that first enqueues it.*

- [ ] **Step 1: Write failing tests**

- Unit `every JobType has a handler` — `Object.values(JobType)` equals `handledJobTypes()` as sets.
- Unit `deferred handler never returns DONE` — returns `{ kind: "RETRY", afterSeconds: 21_600, errorCode: "HANDLER_NOT_ENABLED" }`.
- Integration `a deferred job survives 60 claims` — `enqueueJob(tx, { type: "VENDOR_PAYOUT_EXECUTE", uniqueIntentKey: key(), entityId })`; loop 60× (`advanceSeconds(21_601)`, `runDueJobs({ batchSize: 1, maxRuntimeMs: 5_000 })`); row has `state = 'RETRY_DUE'`, `attempts = 60`, `last_error_code = 'HANDLER_NOT_ENABLED'`.
- Integration `ops summary is unchanged by deferred jobs` — `src/modules/ops/summary.ts` counts do not treat `RETRY_DUE` deferred jobs as failures (assert the existing summary shape; if it does count them, assert they are reported under their own label rather than as `NEEDS_REVIEW`).

- [ ] **Step 2: Run and expect FAIL**

```powershell
npm run test:unit -- tests/unit/job-handlers-exhaustive.test.ts; npm run test:integration -- tests/integration/phase2-m2a-jobs.test.ts
```

- [ ] **Step 3: Implement** `deferred.ts`, register the four handlers, extend `NEVER_EXHAUST`, export `handledJobTypes`.

- [ ] **Step 4: Run and expect PASS** (same commands).

- [ ] **Step 5: Commit**

```powershell
git add src/modules/jobs/deferred.ts src/modules/jobs/worker.ts tests/unit/job-handlers-exhaustive.test.ts tests/integration/phase2-m2a-jobs.test.ts
git commit -m "feat(phase2-m2a): register deferring handlers for job types that later milestones enqueue"
```

---

### Task 5: Compatibility check, verification and documentation

**Files:**
- Modify: `docs/DECISION-LOG.md`, `docs/PROGRESS.md`, `docs/DEPLOYMENT.md`, `docs/RELEASE-CHECKLIST.md`, `docs/TEST-EVIDENCE.md`, `AGENTS.md`

**Interfaces:**
- Consumes: `git worktree` of the live build (`52be72f`, or whatever `X-Beautybox-Revision` shows when this runs — the operator reads it, the implementer does not call the live site if not permitted), the local test database.
- Produces: DR-155–DR-158 rows, the M2a migration runbook, dated test evidence, numbering line "next decision is **DR-159**" (M2b and M2c bump it further).

- [ ] **Step 1: DR-037 compatibility run (local only).** Check out `52be72f` in a separate worktree, point it at the local test database migrated to M2a, and run `npm run test:integration`, `npx playwright test tests/e2e/purchase.spec.ts tests/e2e/shopper-pwa.spec.ts`. Expected: same results as `52be72f` on its own schema (record the known Windows-only `shopper-pwa.spec.ts:717` failure, issue #96, separately). Any other failure is a compatibility problem: stop and fix the migration.

- [ ] **Step 2: Full verification on this branch.**

```powershell
npm run verify; npm run build; npm run test:integration; npm run audit:optional; npm run test:e2e -- tests/e2e/purchase.spec.ts tests/e2e/csp.spec.ts
```

- [ ] **Step 3: Write the decisions** (one row each, existing table format, dated 16 December 2026 or the actual date):
  - **DR-155** — M2 is delivered as M2a, M2b and M2c, each merged with all marketplace and vendor-push switches off and each with its own additive migration.
  - **DR-156** — First-party Vendor Order slices: one per seller per revision, reference `BB-XXXX-XXXX-R{rev}-{slice}`, the state mapping above, superseded revisions keep their state and get `superseded_at`, `vendor_orders` locks after `orders`, no `order_lines` FK until M3a.
  - **DR-157** — `orders.primary_seller_id` is written by `upsertOrderSnapshot` and filled by a `BEFORE INSERT` trigger for older builds; no repeat backfill is needed after deploy.
  - **DR-158** — Job types `VENDOR_PUSH_SEND` (M2b), `MEDIA_PUBLIC_SYNC_BATCH` (M2c), `VENDOR_ORDER_SLA_CHECK` (M3b) and `VENDOR_PAYOUT_EXECUTE` (M3a) ship now with deferring handlers, and the "one release ahead" rule.
- [ ] **Step 4: Update the other documents.**
  - `docs/DEPLOYMENT.md`: new section "Phase 2 Milestone 2a: order slices (date)" — apply `20261216000000_phase2_m2a_vendor_orders` before merging, with the read-only plan first (it must list only this migration); post-apply checks `SELECT count(*) FROM commerce.orders WHERE primary_seller_id IS NULL` = 0 and `SELECT count(*) FROM commerce.vendor_orders` = 0 before deploy; rollback: the M1 build ignores the table, the trigger and the job types; orders created by M1 after a rollback have no slice until M3a's backfill.
  - `docs/RELEASE-CHECKLIST.md`: add the migration to the migration-compatibility item; P2-G2 row notes M2a status.
  - `docs/TEST-EVIDENCE.md`: dated entry with source commit, commands, counts and **what was not run** (hosted apply, live revision check, physical devices).
  - `docs/PROGRESS.md`: M2a status, blockers unchanged, next action "apply the M2a migration to hosted, then merge".
  - `AGENTS.md`: numbering line.
- [ ] **Step 5: Final check and commit.**

```powershell
npm run verify; git diff --check
git add docs AGENTS.md
git commit -m "docs(phase2-m2a): record DR-155 to DR-158, the M2a migration runbook and test evidence"
```

---

## Self-Review Checklist (Author Verified Before Handoff)

- [x] **Spec coverage:** §4.2 M2 dual-write on every revision (Tasks 2–3), M3 handlers early (Task 4), primary-seller dual-write from the M0 handoff (Tasks 1–2), §4.3.D exact enum (Task 1), index list items 1–2 (Task 1), DR-011 position (Task 3), §11.2 items 3 and 5 (Tasks 2–3). Push tables, moderation tables, isolation and UI are in M2b and M2c by design.
- [x] **Step scan:** every task has failing test → FAIL run → implement → PASS run → commit; no placeholder steps.
- [x] **Type consistency:** `planSlices`, `writeRevisionSlices`, `syncFirstPartySlices`, `lockVendorOrders`, `firstPartySliceState` and `VendorOrderState` are named identically in Interfaces, steps and tests; M2b consumes `DEFERRED_JOB_TYPES` and the `VENDOR_PUSH_SEND` value.
- [x] **Review Focus:** items 1–5 each name a test in Tasks 2, 3, 3, 1 and 4.
- [x] **Proportion:** signatures, test names and assertions only; no function bodies beyond the one-line mapping and SQL constraint text that the tests assert.
- [x] **Verified facts (origin `52be72f`):** `upsertOrderSnapshot` is at `start-payment.ts:214` and does not set `primarySellerId`; `cancelOrder` has one caller (`commands.ts:239`); order state is written only in `start-payment.ts`, `outcomes.ts` and `commands.ts`; `NEVER_EXHAUST` and `registerJobHandler` exist in `worker.ts`; `claimDueJobs` readers in `ops/summary.ts` and `reconciliation.ts` do not select `type`.
