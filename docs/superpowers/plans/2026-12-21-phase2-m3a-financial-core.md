# BeautyBOX Phase 2 — Milestone 3a (Financial Core: Commission, Seller Ledger, Refund Obligations, Returns, Payouts, Slice Backfill) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. This plan runs its tasks in **parallel waves** (see "Execution and orchestration"), which overrides that skill's one-implementer-at-a-time rule at the founder's request of 21 December 2026.

**Goal:** Build the money engine of the marketplace behind the switch: exact commission on every seller slice, an append-only seller ledger with a server-timed payout hold, refund obligations that say exactly what each refund pays for, partial slice cancellation and stock-hold resolution, unit-level returns with seller clawbacks, and Finance payouts that can never pay twice. All of it is proven on first-party orders and synthetic third-party fixtures while `marketplaceEnabled = false`. One part is useful at once: staff can record a return on any delivered BeautyBOX order under the return policy approved on 21 December 2026.

**Architecture:** Two additive migrations. The first adds the commission and hold columns on `vendor_orders` and adds six tables (`refund_obligations`, `refund_allocations`, `return_records`, `return_lines`, `vendor_ledger_entries`, `vendor_payouts`) with immutability and tenant triggers. It also adds a second Trusted setting (`sellers.fast_payout_enabled`) and a one-open-case index. The second backfills the seller slices of every past order revision and adds a deferred check so a revision can never lack slices again. Deep command modules own locking (DR-011), idempotency, exact `bigint` math, ledger writes and audit: `src/modules/ledger/`, `src/modules/refunds/obligations.ts`, `src/modules/orders/slice-commands.ts`, `src/modules/returns/`, `src/modules/payouts/`. Pure money math lives in `src/modules/shared/money-split.ts`. No new shopper surface. The staff surfaces are the Record a return dialog and the split Trusted settings.

**Tech Stack:** Next.js 16.4.6, React 19.3.1, TypeScript 6.0.3, Prisma 7.10.1, PostgreSQL 16/17, Vitest 4.1.12, Playwright 1.64.1 + `@axe-core/playwright`.

**Spec:** [phase2 design](../specs/2026-12-14-phase2-marketplace-design.md):
- §3.3: `cancelVendorOrder`, `resolveStockHold`, `acceptReturn`, `reservePayout`, `resolvePayout`.
- §4.2.1 M3a: backfill and reconciliation to 0; new tables; engine on FIRST_PARTY and synthetic 3P.
- §4.3.D: exact `bigint` commission and largest-remainder split.
- §4.3.E: ledger, hold, payouts, returns, obligations and allocations, DR-043 kept.
- §4.3.F: lock order, grants, indexes 3–7.
- §5: cancel and stock math.
- §9.3 M3a exit gate; §10.

**Plan family:** [M2a](2026-12-16-phase2-m2a-order-slices-and-jobs.md) → [M2b](2026-12-16-phase2-m2b-vendor-app-pwa-identity.md) → [M2c](2026-12-16-phase2-m2c-vendor-catalogue-moderation.md) → **M3a (this plan)** → M3b (storefront, checkout, pickup codes, Staff → Finance payout queue).

**Before you write Next.js code, read:** `node_modules/next/dist/docs/01-app/01-getting-started/15-route-handlers.md`, `01-app/03-api-reference/03-file-conventions/route.md`, `01-app/01-getting-started/07-mutating-data.md`, `01-app/02-guides/forms.md`.

---

## Founder decisions this plan implements (record in Task 12)

Founder decisions:
- **20 December 2026: merchant of record.** BeautyBOX is the merchant of record. The fallback is consignment. M3a is built now. M3b (real money) waits for pawaPay's confirmation and a lawyer's or accountant's confirmation. → DR-170.
- **20 December 2026: Trusted shops.** Trusted becomes two settings, each granted by an ADMIN: "Products approved without review" (`trustedAutoPublish`) and "Faster payout" (`fastPayoutEnabled`, 48 h).
  - Eligibility guide shown to staff: 60 days selling, 20 delivered orders, fewer than 5% returned, and no product paused in the last 30 days. The admin decides.
  - Ruling: a pause for an FDA reason removes "Products approved without review", and money owed for more than 14 days removes "Faster payout". → DR-171.
- **20 December 2026: returns.** One policy for every shop.
  - 7 days from the server-confirmed delivery.
  - Change of mind only for unopened, sealed items. Opened items only if faulty, damaged, wrong or expired.
  - Every return goes through BeautyBOX: a rider collects it, Ops inspects and refunds, then the item goes back to the shop or is written off.
  - The collection fee is paid by the shopper for a change of mind, and by the shop otherwise. For BeautyBOX's own products, BeautyBOX pays it. → DR-172.
- **21 December 2026: public policies.** The delivery, returns, terms and privacy texts are approved for the public site and may change later. The founder turns on `policiesApproved` in Staff → Settings. → DR-173.
- **21 December 2026, shapes M3b:**
  - Paused trips: the bag is held at BeautyBOX and goes out first.
  - Invite-only pilot with a per-shop "Visible to shoppers" switch: 3 to 5 shops, 4 weeks, tracking on-time delivery, confirmation within 30 minutes, returns and complaints.
  - BeautyBOX's own products don't count toward the 4-shop limit. One normal fee, and BeautyBOX absorbs the extra pickups up to 12 km between shops.
  - A supplier may also be a seller, with records and stock kept separate.
  - Backfill every past order.
  - BeautyBOX riders only. → DR-174.
- **17 December 2026 answers, shapes M3** (from the founder answers memo):
  - Ops decides lost or damaged goods case by case.
  - SLA: alert at 15 minutes, call at 30, cancel and refund that shop's items at 60.
  - Dark runs only after the staging split.
  - Order claim by cookie or e-mailed code.
  - E-mail required for marketplace orders.
  - `deliveredConfirmedAt` comes from the server clock, and a complaint pauses the payout.
  - The seller types the rider's code.
  - The seller agreement is re-versioned when terms change.
  - The 16:30 cutoff applies to bags with a marketplace shop. → DR-175.

Engineering decisions: DR-176 to DR-181 (below). The next decision after this plan is **DR-182**; the contract change is **CC-53** (version `1.2.17`).

## Global Constraints

- **DR-037 (both migrations).** Both migrations are additive and must pass the live M2c build's checks:
  - Every new column on an existing table is nullable or has a default. Where the M2c build inserts rows without it, a `BEFORE INSERT` trigger fills it (`vendor_orders` commission columns).
  - New triggers refuse only rows the M2c build never writes.
  - No `CONCURRENTLY`; indexes on populated tables only where the table is small (`refund_cases`).
  - Each migration runs in one transaction under `hosted:migrate`.
- **Marketplace stays off.** `marketplaceEnabled = false` throughout. `planSlices` keeps refusing third-party lines at checkout (DR-156).
  - Third-party behaviour is tested only with synthetic fixtures inserted by tests. Use `tests/integration/vendor-helpers.ts`, extended with `seedThirdPartyOrder()`.
  - Never run anything against a hosted database. Founder decision of 17 December 2026: dark runs happen only after the isolated staging split.
- **Exact money:** all RWF arithmetic in `bigint`.
  - Commission is `(subtotalRwf * commissionBps + 5000n) / 10000n`.
  - Splits use deterministic largest remainders (lines ordered by `order_lines.id ASC`; within a line, the remainder goes to the lowest unit numbers).
  - Returns consume units from the highest unit number down, cumulatively across returns, so the sum over all returns equals the line exactly.
  - Signed balances use `SignedRwf` (bigint), never `toRwf`.
  - Settings `Int` values are converted once with `settingRwf()`.
- **DR-043 kept:** `commerce.enforce_refund_budget()` is not changed (a test pins its definition). The stricter rule (`holdsRefundBudget`) stays in application code.
- **Lock order (DR-011)** for every new command, through `src/modules/shared/locks.ts`: `checkout → order → vendor_orders (ASC id) → fulfillments → payment_attempt → reservation → allocations → inventory_lots (ASC id) → payment_receipt → refund_cases → refund_obligations → refunds (ASC id) → operations → sellers (ASC id) → vendor_payouts (ASC id)`. Each new command starts with `SET LOCAL lock_timeout = '5s'` and `SET LOCAL statement_timeout = '15s'`.
- **Immutability:** `vendor_ledger_entries`, `refund_allocations` (except `verified_amount_rwf` and `released_at`, set once each by trigger-checked update), `return_records` and `return_lines` reject `UPDATE`/`DELETE` (`forbid_mutation`). The runtime role gets `UPDATE (id)` for row locks only, as on `payment_receipts`.
- **Ledger scope:** only `THIRD_PARTY` sellers get ledger entries (DB trigger plus service check). Dedupe keys exactly:
  - `earning:{vendorOrderId}`
  - `clawback:{returnRecordId}:{vendorOrderId}`
  - `return-fee:{returnRecordId}:{vendorOrderId}`
  - `return-delivery:{returnRecordId}:{vendorOrderId}`
  - `payout-debit:{payoutId}`
  - `payout-reversal:{payoutId}`
  - `adjustment:{auditEventId}`
- **Hold:** `availableAt = deliveredConfirmedAt (server clock) + payoutHoldHoursSnapshot`. The snapshot is `trustedPayoutHoldHours` (48) only when `fastPayoutEnabled` and the seller has not owed money for more than 14 days; otherwise it is `newVendorPayoutHoldHours` (168). The staff-entered `occurredAt` never affects money.
- **Payouts:** at most one outstanding payout per seller (`DRAFT`, `PROCESSING` or `NEEDS_REVIEW`; partial unique index). Before a payout is reserved:
  - the seller row is locked;
  - the matured balance is at least `minPayoutRwf`;
  - `payoutHoldActive` is false;
  - the payout destination is at least 24 h old and verified by Finance after its last change.
  An approver must differ from the creator when two or more ACTIVE FINANCE or ADMIN staff exist; otherwise an ADMIN solo approval needs an audited note. The adapter is `MANUAL_FINANCE` only.
- **Tenant isolation and validation:** request bodies use `z.strictObject` and reject unknown fields (`422`). Staff routes check capabilities server-side.
- **Mobile and copy rules (spec §7.0)** for the two staff surfaces:
  - no inline `style`;
  - controls ≥ 44px;
  - no overflow from 320 to 1440px;
  - `formatRwf`, and dates in Africa/Kigali;
  - Playwright locators use `.filter({ visible: true })`.
  New user-facing strings go to the founder for approval before merge (CONTENT-REVIEW).
- **Synthetic data only.** Commits are authored as Joshuahobby only, with no attribution trailers. Never `git stash` bare.

## Review Focus

1. **A seller is never paid twice, and never paid early (Tasks 5, 9, 11).** Two concurrent `reservePayout` calls for one seller produce exactly one payout and one `PAYOUT_DEBIT`. A payout over the matured balance is refused. A delivery confirmed with `occurredAt` 10 days in the past still matures 168 h after the server confirmation time. A failed payout is reversed exactly once, even when `resolvePayout(FAILED)` is replayed or raced.
2. **A refund pays for exactly what is owed (Tasks 4, 7, 8).** After a partial slice cancel, the case closes once that slice's obligation is covered by a verified refund, not only when the whole receipt is refunded. A later full cancel adds only the incremental residual (`FULL_CANCEL`). When a goodwill refund already used the headroom, a `SHORTFALL_PLATFORM` obligation is recorded and nothing throws. A refund whose provider later reports success after a failure (DR-043) keeps its evidence.
3. **Returns add up to the cent (Task 8).** Returning all units of a line across three separate returns refunds exactly `lineTotalRwf` (bundle saving included), and claws back exactly the line's seller net. Cumulative clawbacks never exceed `vendorNetRwf`. A change-of-mind return of an opened item, or one after 7 days, is refused.
4. **Stock moves once (Tasks 7, 8).** A slice cancel with committed stock writes one `UNCOMMIT` per allocation and no `RELEASE`. A cancel with an active reservation writes `RELEASE` and no `UNCOMMIT`. A restock return writes one `RETURN_ACCEPTED` into the original lot. A third-party return never changes stock.
5. **The live shop keeps working (Tasks 1, 3).** With both migrations applied:
   - the M2c checkout path still writes orders, lines and slices, and the commission columns get filled;
   - an order revision without slices cannot commit;
   - the backfill leaves `findUnslicedRevisions()` at 0;
   - first-party orders get no ledger entries.

---

## File Structure

| File | Responsibility | Task |
| --- | --- | --- |
| `prisma/schema.prisma`, `prisma/migrations/20261221000000_phase2_m3a_financial_core/migration.sql`, `tests/integration/phase2-m3a-schema.test.ts` | Columns, six tables, enums, triggers, grants, indexes | 1 |
| `src/modules/shared/money-split.ts`, `src/modules/shared/locks.ts`, `tests/unit/phase2-m3a-money-split.test.ts` | Commission, largest remainder, unit amounts, `SignedRwf`, `settingRwf`, lock helpers | 2 |
| `prisma/migrations/20261221000100_phase2_m3a_slice_backfill/migration.sql`, `src/modules/orders/slice-reconciliation.ts`, `src/modules/ops/summary.ts`, `tests/integration/phase2-m3a-backfill.test.ts` | Backfill, deferred line-slice check, reconciliation count | 3 |
| `src/modules/refunds/obligations.ts`, `src/modules/refunds/cases.ts`, `src/modules/refunds/refunds.ts`, `tests/integration/phase2-m3a-obligations.test.ts` | Obligations, allocations, case closing | 4 |
| `src/modules/orders/vendor-orders.ts`, `src/modules/ledger/ledger.ts`, `src/modules/ledger/earnings.ts`, `src/modules/fulfillment/commands.ts` (CONFIRM_DELIVERY only), `tests/integration/phase2-m3a-ledger.test.ts`, `tests/integration/vendor-helpers.ts` | Commission snapshot, ledger, balances, earnings at delivery, fast-payout removal | 5 |
| `src/modules/staff/vendors.ts`, `src/modules/staff/moderation.ts`, `src/lib/vendor-commercial-dialog.ts`, `src/components/staff/VendorDetailClient.tsx`, `src/app/staff/(workspace)/vendors/[sellerId]/page.tsx`, `src/app/staff/(workspace)/moderation/**`, `src/app/api/v1/staff/vendors/[sellerId]/route.ts`, `src/app/api/v1/staff/moderation/[productId]/**`, `tests/integration/phase2-m3a-trusted.test.ts` | Two Trusted settings, eligibility guide, FDA pause | 6 |
| `src/modules/orders/slice-commands.ts`, `src/modules/fulfillment/commands.ts` (cancelOrder only), `tests/integration/phase2-m3a-slice-commands.test.ts` | `cancelVendorOrder`, `resolveStockHold`, full-cancel residual | 7 |
| `src/modules/returns/returns.ts`, `src/modules/returns/policy.ts`, `tests/integration/phase2-m3a-returns.test.ts` | `acceptReturn`, eligibility, clawbacks, disposition | 8 |
| `src/modules/payouts/payouts.ts`, `src/modules/payouts/adapter.ts`, `src/modules/jobs/worker.ts`, `src/modules/jobs/deferred.ts`, `tests/integration/phase2-m3a-payouts.test.ts` | Reserve, approve, resolve, execute handler, forward job types | 9 |
| `src/app/api/v1/staff/orders/[orderId]/returns/route.ts`, `src/components/staff/RecordReturnDialog.tsx`, `src/app/staff/(workspace)/orders/[orderId]/**`, `tests/e2e/phase2-m3a-returns.spec.ts` | Record a return | 10 |
| `tests/integration/phase2-m3a-races.test.ts`, `tests/integration/phase2-m3a-indexes.test.ts` | Exit-gate races, DR-043, indexes | 11 |
| `scripts/contract/build-contract.mjs`, `docs/**`, `AGENTS.md` | CC-53, DR-170–DR-181, runbook, evidence | 12 |

---

### Task 1: Migration — financial core schema

**Files:** Modify `prisma/schema.prisma`. Create `prisma/migrations/20261221000000_phase2_m3a_financial_core/migration.sql` and `tests/integration/phase2-m3a-schema.test.ts`.

**Interfaces:**
- **Consumes:**
  - `forbid_mutation()`, and the hardening pattern `SET search_path = ''` (`prisma/sql/0001_invariants.sql`);
  - the M2a `vendor_orders`;
  - `refund_cases`, `refunds`, `payment_receipts`, `sellers`, `settings_versions`, `allocations`, `inventory_lots`.
- **Produces (exact names; later tasks rely on them):**
  - **Enums:**
    - `RefundObligationSource { PARTIAL_CANCEL FULL_CANCEL RETURN OVERPAYMENT MISMATCH GOODWILL SHORTFALL_PLATFORM }`
    - `ReturnReason { CHANGE_OF_MIND FAULTY DAMAGED WRONG_ITEM EXPIRED }`
    - `ReturnDisposition { RESTOCK RETURN_TO_SELLER WRITE_OFF }`
    - `LedgerEntryType { EARNING RETURN_CLAWBACK RETURN_COLLECTION_FEE RETURN_DELIVERY_REFUND PAYOUT_DEBIT PAYOUT_REVERSAL MANUAL_ADJUSTMENT }`
    - `PayoutState { DRAFT PROCESSING PAID NEEDS_REVIEW FAILED CANCELLED }`
    - `PayoutAdapter { MANUAL_FINANCE PAWAPAY_PAYOUT }`
    - `RefundCaseSource` gains `PARTIAL_CANCEL` and `RETURN`.
    - `JobType` gains `ORDER_CHOICE_DEADLINE` and `VENDOR_PAYOUT_BATCH`, which are deferred until M3b (DR-158).
  - **`VendorOrder` additions:**
    - nullable: `commissionBps Int?`, `commissionRwf BigInt?`, `vendorNetRwf BigInt?`, `commissionRule String?` (`'LR1'`), `legDeliveryRwf BigInt?`, `deliveredConfirmedAt DateTime?`, `payoutHoldHoursSnapshot Int?`, `cancelledAt DateTime?`, `cancellationReason String?`;
    - trigger `vendor_orders_fill_commission` (`BEFORE INSERT`, only when `commission_bps IS NULL`): `FIRST_PARTY` gets 0 bps; `THIRD_PARTY` gets `sellers.commission_bps_override`, or the latest `settings_versions.default_commission_bps`. It then computes `commission_rwf = (subtotal_rwf * bps + 5000) / 10000`, `vendor_net_rwf = subtotal_rwf - commission_rwf`, and `commission_rule = 'LR1'`;
    - CHECKs: `commission_bps BETWEEN 0 AND 5000`; `commission_rwf + vendor_net_rwf = subtotal_rwf`.
  - **Seller and order additions:**
    - `Seller.fastPayoutEnabled Boolean @default(false)` and `Seller.negativeBalanceSince DateTime?`.
    - `Order.effectiveDeliveryRwf BigInt?`: a trigger fills it from `delivery_rwf` on insert. Backfill existing rows. Only Task 7 changes it.
  - **`RefundObligation` → `commerce.refund_obligations`**, with columns as in spec §4.3.E:
    - `id`, `caseId`, `orderId`, `receiptId`, `vendorOrderId?`, `returnRecordId?`, `source`, `amountRwf BigInt`, `vendorClawbackRwf BigInt @default(0)`, `platformFundedRwf BigInt @default(0)`, `dedupeKey @unique`, `createdAt`;
    - CHECKs: `amount_rwf > 0`; `vendor_clawback_rwf + platform_funded_rwf <= amount_rwf`;
    - `forbid_mutation`;
    - indexes `(case_id, id)` and `(receipt_id, id)`.
  - **`RefundAllocation` → `commerce.refund_allocations`:**
    - columns `id`, `refundId`, `obligationId`, `intendedAmountRwf BigInt`, `verifiedAmountRwf BigInt?`, `releasedAt DateTime?`, `createdAt`;
    - unique `(refund_id, obligation_id)`; index `(obligation_id, refund_id)`;
    - trigger `refund_allocations_settle_once`: allows only `verified_amount_rwf` from NULL to a value in `0..intended`, or `released_at` from NULL to a timestamp; everything else is refused.
  - **`ReturnRecord` → `commerce.return_records`:**
    - columns `id`, `orderId`, `receiptId`, `reason`, `sealedAttested Boolean`, `disposition`, `collectionFeeRwf BigInt`, `deliveryRefundRwf BigInt @default(0)`, `refundRwf BigInt`, `outsideWindowReason String?`, `recordedByStaffId`, `idempotencyKey`, `createdAt`;
    - `forbid_mutation`.
  - **`ReturnLine` → `commerce.return_lines`:**
    - columns `id`, `returnRecordId`, `orderLineId`, `vendorOrderId`, `quantity Int`, `firstUnit Int`, `lastUnit Int`, `netRwf BigInt`, `commissionRwf BigInt`;
    - `forbid_mutation`;
    - index `(order_line_id, return_record_id)`;
    - CHECK `quantity = last_unit - first_unit + 1`.
  - **`VendorLedgerEntry` → `commerce.vendor_ledger_entries`:**
    - columns `id`, `sellerId`, `type`, `amountRwf BigInt` (signed: credits > 0, debits < 0), `availableAt`, `vendorOrderId?`, `returnRecordId?`, `vendorPayoutId?`, `dedupeKey @unique`, `note String?`, `createdByStaffId?`, `createdAt`;
    - trigger `vendor_ledger_tenant_guard`: the seller is `THIRD_PARTY`, and a linked vendor order or payout has the same `seller_id`;
    - `forbid_mutation`;
    - indexes `(seller_id, available_at, id)` and `(vendor_order_id, type)`.
  - **`VendorPayout` → `commerce.vendor_payouts`:**
    - columns `id`, `sellerId`, `state`, `adapter`, `amountRwf BigInt`, `destinationVersion Int`, `destinationMasked`, `destinationSnapshotEncrypted`, `createdByStaffId`, `approvedByStaffId?`, `soloApprovalNote?`, `providerReference?`, `failureNote?`, `version`, timestamps;
    - index `(state, created_at, id)`;
    - unique index `vendor_payouts_one_outstanding_per_seller ON (seller_id) WHERE state IN ('DRAFT','PROCESSING','NEEDS_REVIEW')`.
  - **`refund_cases_one_open_per_receipt`:** a unique index `(receipt_id) WHERE state = 'OPEN'`, guarded by a `DO $$ … RAISE EXCEPTION … $$` block that stops if any receipt already has two OPEN cases.
  - **DR-009 grants:** `SELECT, INSERT` on the six tables; `UPDATE (id)` for row locks; `UPDATE (verified_amount_rwf, released_at)` on allocations; full `UPDATE` on `vendor_payouts` only; `REVOKE DELETE, TRUNCATE`.

- [ ] **Step 1: Write the failing tests** in `phase2-m3a-schema.test.ts`, each as the runtime role unless stated:
  - `M2c-shaped slice insert gets commission filled`: insert a `vendor_orders` row without commission columns for a THIRD_PARTY seller with override 1250 and subtotal 10 001. Assert `commission_bps = 1250`, `commission_rwf = 1250` (`(10001*1250+5000)/10000 = 1250`), `vendor_net_rwf = 8751`, and `commission_rule = 'LR1'`. A FIRST_PARTY slice gets `0/0/subtotal`.
  - `ledger refuses first-party sellers and cross-tenant links` (`check_violation`).
  - `ledger, returns and obligations are immutable`: `UPDATE` and `DELETE` each raise.
  - `allocation settles once`: the second `verified_amount_rwf` update raises, and so does a value above intended.
  - `one outstanding payout per seller`: a second `PROCESSING` row raises `23505`.
  - `one open case per receipt`: `23505`.
  - `refund budget trigger unchanged`: `pg_get_functiondef('commerce.enforce_refund_budget'::regproc)` equals the text captured from `0001_invariants.sql`, after normalising whitespace.
  - `effective delivery filled on insert`.
- [ ] **Step 2: Run them.** `npx vitest run --project integration tests/integration/phase2-m3a-schema.test.ts`. Expected: FAIL (missing relations).
- [ ] **Step 3: Write the migration and the schema.** Follow `20261216200000_phase2_m2c_vendor_catalogue` for trigger hardening and grants. Run `npm run db:generate`.
- [ ] **Step 4: Run the tests and the M2a, M2b and M2c schema suites.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(phase2-m3a): financial core schema — commission columns, ledger, payouts, obligations, returns`.

### Task 2: Pure money math and lock helpers

**Files:** Create `src/modules/shared/money-split.ts`, `src/modules/shared/locks.ts` and `tests/unit/phase2-m3a-money-split.test.ts`.

**Interfaces (produces):**
- `commissionFor(subtotalRwf: bigint, bps: number): bigint`
- `splitLargestRemainder(total: bigint, weights: readonly bigint[]): bigint[]`: proportional; leftover units go to the largest fractional parts, and ties go to the lower index.
- `lineCommissions(commissionRwf: bigint, lines: readonly { id: string; lineTotalRwf: bigint }[]): Map<string, bigint>`: lines sorted by `id` ASC, weights are the line totals.
- `unitAmounts(total: bigint, quantity: number): bigint[]`: equal split; the remainder goes to the lowest unit numbers.
- `takeUnits(already: number, quantity: number, lineQuantity: number): { firstUnit: number; lastUnit: number }`: consumes from the highest unit number down, and throws `RangeError` past the line.
- `sumUnits(amounts: bigint[], firstUnit: number, lastUnit: number): bigint`
- `type SignedRwf = bigint`; `signedSum(values: readonly bigint[]): SignedRwf`
- `settingRwf(value: number): bigint`: requires a safe non-negative integer.
- `remainingDeliveryRwf(input: { activeLegs: bigint[]; extraStopRateRwf: bigint; overridden: boolean; currentEffectiveRwf: bigint }): bigint`: spec §5.1. The override keeps the fee until no leg remains.
- `locks.ts`, each a raw `SELECT … FOR UPDATE` in DR-011 order:
  - `setCommandTimeouts(tx)`
  - `lockOrderAggregate(tx, orderId): Promise<Order>`: checkout → order → vendor_orders.
  - `lockReceipt(tx, receiptId)`, `lockRefundCase(tx, caseId)`, `lockSellers(tx, sellerIds: string[])` (ASC), `lockPayout(tx, payoutId)`.

- [ ] **Step 1: Write the failing unit tests:**
  - `commission rounds half up`: `commissionFor(10001n, 1250) === 1250n`; `commissionFor(4n, 1250) === 1n` (0.5 rounds up); `commissionFor(3n, 1250) === 0n`.
  - `largest remainder is exact and stable`: `splitLargestRemainder(100n, [1n,1n,1n])` gives `[34n,33n,33n]`; the parts always sum to the total for 1,000 random cases (seeded).
  - `units sum to the line across any return sequence`: for `unitAmounts(1000n, 3)` (`[334n,333n,333n]`), returns of 1, then 1, then 1 take units 3, 2, 1 and sum to 1000n.
  - `takeUnits refuses more than ordered`.
  - `remaining delivery`:
    - legs `[1500n, 2000n]` with rate 1000n give 3000n;
    - one leg left gives that leg's fee;
    - with `overridden: true`, the fee stays the current fee until there are no legs, then becomes 0n.
  - `settingRwf rejects negatives and fractions`.
- [ ] **Step 2: Run** `npx vitest run --project unit tests/unit/phase2-m3a-money-split.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** `locks.ts` follows `lockOrder` in `src/modules/fulfillment/commands.ts` and `lockVendorOrders` in `src/modules/orders/vendor-orders.ts`; do not change those yet.
- [ ] **Step 4: Run the tests and `npm run typecheck`.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(phase2-m3a): exact commission, largest-remainder and unit-split math; DR-011 lock helpers`.

### Task 3: Slice backfill and reconciliation

**Files:** Create `prisma/migrations/20261221000100_phase2_m3a_slice_backfill/migration.sql`, `src/modules/orders/slice-reconciliation.ts` and `tests/integration/phase2-m3a-backfill.test.ts`. Modify `src/modules/ops/summary.ts`.

**Interfaces:**
- **Consumes:** Task 1's commission fill trigger; the M2a state mapping (DR-156): `AWAITING_PAYMENT→AWAITING_PAYMENT`, `PAID|PREPARING→ACCEPTED`, `ON_HOLD→ON_HOLD`, `DISPATCHED→IN_TRANSIT`, `DELIVERED→DELIVERED`, `CANCELLED→CANCELLED_BEFORE_PICKUP`.
- **Produces:**
  - **Migration SQL:**
    1. A guard: `RAISE EXCEPTION` if any order line of a revision without slices belongs to a `THIRD_PARTY` product.
    2. Insert one slice per (order, revision, seller) for every revision with lines but no slices:
       - The slice index is 1 for the order's seller, then other sellers by seller id ASC.
       - The reference is `orders.reference || '-R' || rev || '-' || idx`.
       - The current revision gets the mapped state, with `accepted_at = paid_at` for `ACCEPTED`.
       - Older revisions get `AWAITING_PAYMENT` with `superseded_at = now()`.
       - `subtotal_rwf` and `line_count` come from the lines.
    3. Constraint trigger `order_lines_have_slice` (`AFTER INSERT ON order_lines DEFERRABLE INITIALLY DEFERRED`): at commit, a `vendor_orders` row must exist for `(order_id, snapshot_revision, the line's product seller)`.
  - **Module and summary:**
    - `findUnslicedRevisions(tx, limit = 50): Promise<{ orderId: string; snapshotRevision: number }[]>` and `countUnslicedRevisions(tx): Promise<number>`.
    - `opsSummary()` gains `unslicedOrderRevisions: number`. It is an alert when > 0.

- [ ] **Step 1: Write the failing tests:**
  - `backfill slices every past revision`: seed three orders with lines and no slices, by inserting as owner with the new trigger disabled inside the test: one `DELIVERED` with 2 revisions, one `CANCELLED`, one `AWAITING_PAYMENT`. Re-run the backfill statements, read from the migration file. Assert:
    - `countUnslicedRevisions = 0`;
    - the references are `…-R1-1` and `…-R2-1`;
    - revision 1 is superseded;
    - the delivered order's slice is `DELIVERED`;
    - the commission is filled (0 bps).
  - `backfill is idempotent`: running it twice inserts nothing new.
  - `backfill stops on third-party lines` (exception).
  - `a revision without slices cannot commit`: inserting an order line without a slice in one transaction fails at commit, while the `startPayment` path still succeeds (reuse the `phase2-m2a-vendor-orders.test.ts` fixture).
  - `ops summary reports unsliced revisions`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Keep the backfill as plain `INSERT … SELECT … WHERE NOT EXISTS`, so the migration is re-runnable in tests.
- [ ] **Step 4: Run the tests and `phase2-m2a-vendor-orders.test.ts` and `checkout.test.ts`.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(phase2-m3a): backfill seller slices for every past order revision; deferred line-slice check`.

### Task 4: Refund obligations and allocations

**Files:** Create `src/modules/refunds/obligations.ts` and `tests/integration/phase2-m3a-obligations.test.ts`. Modify `src/modules/refunds/cases.ts` and `src/modules/refunds/refunds.ts`.

**Interfaces:**
- **Consumes:** Task 1 tables; `openRefundCase`, `holdsRefundBudget`, `receiptRemaining` (`cases.ts`); Task 2 `lockReceipt`, `lockRefundCase`.
- **Produces:**
  - `addObligation(tx, input: { caseId; orderId; receiptId; source: RefundObligationSource; amountRwf: bigint; vendorOrderId?; returnRecordId?; vendorClawbackRwf?: bigint; dedupeKey: string }): Promise<{ obligationId: string; created: boolean }>`: idempotent by `dedupeKey`.
  - `owedUnallocatedRwf(tx, receiptId): Promise<bigint>`: the receipt's verified amount minus all obligations. It is used for `FULL_CANCEL` residuals.
  - `addResidualOrShortfall(tx, input: { caseId; orderId; receiptId; source: "FULL_CANCEL"; dedupeKey }): Promise<void>`: inserts the residual (or nothing if 0). Where the obligations owed exceed the refundable remainder (`receiptRemaining`), it inserts the difference as `SHORTFALL_PLATFORM` (`platformFundedRwf = amount`) and writes the audit `REFUND_SHORTFALL_RECORDED`.
  - `allocateRefund(tx, refundId)`: on refund creation, intended amounts go to the case's open obligations, oldest first. Any excess beyond the obligations stays unallocated. That is legal only for `STAFF_REQUEST` and `GOODWILL`; a goodwill obligation is then added for the excess with dedupe key `goodwill:{refundId}`.
  - `settleAllocations(tx, refundId, outcome: "SUCCEEDED" | "RELEASED", verifiedAmountRwf?: bigint)`.
  - `closeCaseIfDone` gains: when the case has obligations, it is done when all its refunds are final (DR-043 rule unchanged) and each obligation's verified allocations sum to at least its amount, ignoring `SHORTFALL_PLATFORM`, which Finance settles outside pawaPay. A case with no obligations keeps today's rule.
  - **Hooks in `refunds.ts`:**
    - `requestRefund` calls `allocateRefund` after `refund.create`;
    - `finishRefund` calls `settleAllocations` (`SUCCEEDED` with the provider amount when MISMATCH, else the refund amount; `FAILED` without review → `RELEASED`);
    - `decideRefund(REJECT)` → `RELEASED`.

- [ ] **Step 1: Write the failing tests:**
  - `partial obligation closes the case when covered`: obligation 4 000 on a 10 000 receipt; a refund of 4 000 succeeds → the case is `CLOSED`.
  - `case without obligations keeps the full-receipt rule` (today's behaviour, regression).
  - `residual full cancel adds only the remainder`: obligations 4 000 then a full cancel add `FULL_CANCEL` 6 000.
  - `goodwill consumed headroom records a shortfall`: a goodwill refund of 7 000 succeeds, then obligations 4 000 and a residual are added. `SHORTFALL_PLATFORM` equals 1 000, and there is no exception.
  - `contradictory late callback keeps evidence` (DR-043): a refund `FAILED` with `NEEDS_REVIEW`, then a provider success. The allocation is verified and the budget trigger never raises.
  - `allocation released on reject`.
  - `addObligation is idempotent by dedupe key`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Keep `enforce_refund_budget` untouched.
- [ ] **Step 4: Run the tests and `orders-refunds-access.test.ts`, `payments.test.ts` and `pawapay-flow.test.ts`.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(phase2-m3a): refund obligations and verified allocations; obligation-aware case closing`.

### Task 5: Commission snapshot, seller ledger and earnings at delivery

**Files:** Create `src/modules/ledger/ledger.ts`, `src/modules/ledger/earnings.ts` and `tests/integration/phase2-m3a-ledger.test.ts`. Modify `src/modules/orders/vendor-orders.ts` (`writeRevisionSlices` writes the commission columns explicitly), `src/modules/fulfillment/commands.ts` (`CONFIRM_DELIVERY` case only) and `tests/integration/vendor-helpers.ts`.

**Interfaces:**
- **Consumes:** Task 1 columns and the ledger table; Task 2 `commissionFor`, `signedSum`, `settingRwf`, `lockSellers`; `currentSettings`.
- **Produces:**
  - `seedThirdPartyOrder(opts: { sellers: { subtotalRwf: bigint; lines: { quantity: number; unitPriceRwf: bigint }[]; commissionBpsOverride?: number; fastPayoutEnabled?: boolean }[]; state?: OrderState; paid?: boolean }): Promise<{ orderId; receiptId; vendorOrderIds: string[]; sellerIds: string[] }>` in `vendor-helpers.ts`. It inserts synthetic THIRD_PARTY sellers, products, lots, lines and slices directly (owner connection), with a verified receipt when `paid`. Tasks 7–11 use it.
  - `postLedgerEntry(tx, input: { sellerId; type: LedgerEntryType; amountRwf: SignedRwf; availableAt: Date; dedupeKey; vendorOrderId?; returnRecordId?; vendorPayoutId?; note?; createdByStaffId? }): Promise<{ created: boolean }>`: idempotent on `dedupeKey`. It updates `sellers.negative_balance_since` (set when the total balance goes below 0, cleared when it is ≥ 0).
  - `sellerBalances(tx, sellerId, at = now()): Promise<{ maturedRwf: SignedRwf; pendingRwf: SignedRwf; totalRwf: SignedRwf }>`: matured is the sum of credits with `available_at <= at` plus all debits.
  - `holdHoursFor(tx, seller, settings, at): Promise<number>`: 48 only when `fastPayoutEnabled` and not (`negativeBalanceSince` is more than 14 days old). In that case it also clears `fastPayoutEnabled` and writes the audit `SELLER_FAST_PAYOUT_REMOVED` (reason "Owed BeautyBOX money for more than 14 days").
  - `postDeliveryEarnings(tx, orderId, confirmedAt: Date): Promise<number>`: for each current-revision, non-superseded, non-cancelled THIRD_PARTY slice, it:
    - sets `delivered_confirmed_at` and `payout_hold_hours_snapshot` on the slice;
    - sets the slice state `DELIVERED`;
    - posts `EARNING` for `vendorNetRwf`, with `availableAt = confirmedAt + hold` and dedupe key `earning:{id}`.
    It returns the count. The `CONFIRM_DELIVERY` case calls it with the same `now()` it writes to `deliveredConfirmedAt`.

- [ ] **Step 1: Write the failing tests:**
  - `checkout writes commission explicitly`: the app value equals the trigger formula for a first-party order (0 bps).
  - `earning matures from server confirmation, not occurredAt` (backdated hold): confirm delivery with `occurredAt` 10 days ago. `availableAt` is the server confirmation time plus 168 h, and `sellerBalances(…, confirmedAt + 167h).maturedRwf = 0`.
  - `trusted fast payout matures in 48h`.
  - `fast payout removed after 14 days owed`: seed `negativeBalanceSince` 15 days ago. The snapshot is 168, the flag is cleared and an audit row exists.
  - `first-party delivery posts nothing`.
  - `earning posted once`: replaying `postDeliveryEarnings` creates nothing.
  - `negative balance tracking`: a debit takes the balance below 0 and sets the date; a credit back to ≥ 0 clears it.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** In `CONFIRM_DELIVERY`, call `postDeliveryEarnings` after `syncFirstPartySlices`, then `lockSellers` for the affected sellers in ASC order before posting (sellers come after orders in DR-011).
- [ ] **Step 4: Run the tests, `phase2-m2a-vendor-orders.test.ts` and `staff-orders-queue.test.ts`.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(phase2-m3a): commission snapshot on every slice, seller ledger and held earnings at delivery`.

### Task 6: Two Trusted settings, eligibility guide, FDA pause

**Files:** Modify `src/modules/staff/vendors.ts` (`updateVendorCommercial`, `getStaffVendorDetail`), `src/modules/staff/moderation.ts` (`decideModeration`), `src/lib/vendor-commercial-dialog.ts`, `src/components/staff/VendorDetailClient.tsx`, `src/app/staff/(workspace)/vendors/[sellerId]/page.tsx`, the moderation decision UI under `src/app/staff/(workspace)/moderation/**`, `src/server/http/*` schemas for both routes, and `scripts/contract/build-contract.mjs` (CC-53 part 1). Create `tests/integration/phase2-m3a-trusted.test.ts`.

Before you write UI, run `ui-consistency:adjusting` on each page.

**Interfaces:**
- **Consumes:** `Seller.fastPayoutEnabled`, `return_records`, `vendor_orders`, `products`.
- **Produces:**
  - `StaffVendorCommercialInput` gains `fastPayoutEnabled?: boolean`. It is ADMIN only (`vendors.configureCommercial`), audited as `SELLER_FAST_PAYOUT_CHANGED`.
  - `getStaffVendorDetail` returns `fastPayoutEnabled`, `negativeBalanceSince`, and `trustedGuide: { daysSelling: number; deliveredOrders: number; returnedPercent: number; pausedInLast30Days: boolean; meetsGuide: boolean }`, with thresholds `TRUSTED_GUIDE = { days: 60, deliveredOrders: 20, maxReturnedPercent: 5, pauseWindowDays: 30 }` in `src/modules/staff/vendors.ts`.
  - The moderation `SUSPEND` decision needs `fdaConcern: boolean`. When it is true and the seller has `trustedAutoPublish`, the flag is cleared in the same transaction with the audit `SELLER_AUTO_APPROVAL_REMOVED`.
  - **Labels (new copy, for founder approval):** "Products approved without review", "Faster payout (48 hours after delivery)", "Trusted guide: 60 days selling, 20 delivered orders, under 5% returned, no product paused in the last 30 days", "This pause is for a Rwanda FDA reason".

- [ ] **Step 1: Write the failing tests:**
  - `only ADMIN sets fast payout`: OPERATIONS and FINANCE get `403`.
  - `the two settings are independent`.
  - `FDA pause removes auto-approval only`: `fastPayoutEnabled` stays.
  - `non-FDA pause keeps both`.
  - `trusted guide counts`: a seeded seller with 61 days, 20 delivered slices and 1 return has `returnedPercent = 5` and `meetsGuide = false` (under 5% is required).
  - `strict bodies reject unknown fields` (`422`).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement the modules, schemas, contract (`StaffVendorCommercialInput.fastPayoutEnabled`, `StaffVendorDetail.fastPayoutEnabled`, `trustedGuide`, the moderation decision `fdaConcern`) and UI.** In the vendor dialog, use two separate switches. In the pause dialog, add a checkbox.
- [ ] **Step 4: Run the tests, `phase2-m1-staff-vendors.test.ts`, `phase2-m2c-moderation.test.ts`, `npm run contract:check` and `npm run lint`.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(phase2-m3a): separate faster payout from auto-approval; Trusted guide; FDA pause removes auto-approval`.

### Task 7: Slice cancellation and stock-hold resolution

**Files:** Create `src/modules/orders/slice-commands.ts` and `tests/integration/phase2-m3a-slice-commands.test.ts`. Modify `src/modules/fulfillment/commands.ts` (`cancelOrder` only).

**Interfaces:**
- **Consumes:**
  - Task 2: `remainingDeliveryRwf`, `lockOrderAggregate`, `setCommandTimeouts`.
  - Task 4: `openRefundCase`, `addObligation`, `addResidualOrShortfall`.
  - Task 1: `VendorOrder.legDeliveryRwf` and `Order.effectiveDeliveryRwf`.
  - Existing: `applyLotDelta`, `releaseReservation`, `lockReservationForAttempt`, `canMoveSlice`.
- **Produces:**
  - `cancelVendorOrder(actor: Actor, input: { orderId: string; vendorOrderId: string; expectedVersion: number; reason: string }, idempotencyKey: string, requestId: string | null): Promise<{ state: VendorOrderState; deliveryDropRwf: number; obligationRwf: number; orderCancelled: boolean; needsShopperChoice: boolean }>`. In order:
    1. **Lock.** Lock via `lockOrderAggregate`. Refuse (`ACTION_NOT_ALLOWED`) when the slice is `PICKED_UP` or later, or already cancelled.
    2. **Stock.** For that slice's lines only: `UNCOMMIT` the committed allocations, then set `RELEASED` and void their supplier obligations. An active reservation gets its lines released, never both.
    3. **Delivery.** Recompute delivery with `remainingDeliveryRwf` over the active slices' `legDeliveryRwf`. When the slice's leg is null (single-slice first-party orders), use the order's delivery.
    4. **Refund.** When the order has an applied receipt, add a `PARTIAL_CANCEL` obligation for `subtotal + deliveryDrop`, with dedupe key `partial-cancel:{vendorOrderId}:{snapshotRevision}`.
    5. **Last slice.** When it was the last active slice, cancel the order through the existing `cancelOrder`. That path now calls `addResidualOrShortfall` when the receipt already has obligations.
    6. **Shopper choice.** `needsShopperChoice` is set by the F1 rule (DR-149): more than 50% of the original product value cancelled, or the remaining subtotal below `effectiveDeliveryRwf`. M3a records the audit `PARTIAL_CANCEL_NEEDS_CHOICE`. The shopper message and the deadline job are M3b.
  - `resolveStockHold(staff: StaffIdentity, input: { orderId; expectedVersion; cancelVendorOrderIds: string[]; reason }, key, requestId)`:
    - the order is `ON_HOLD` with `STOCK_UNAVAILABLE`;
    - it cancels the named slices as above;
    - it tries `reallocateAndCommit` for the surviving lines;
    - it clears the hold (`PAID`) only if 100% of the surviving lines allocate; otherwise it stays `ON_HOLD` and returns `{ allocated: false }`.

- [ ] **Step 1: Write the failing tests** (using `seedThirdPartyOrder` with 2 sellers, legs 1 500 and 2 000, rate 1 000):
  - `cancel one of two slices`: the delivery drop is 1 000; the obligation is subtotal plus 1 000; the slice is `CANCELLED_BEFORE_PICKUP`; the other slice is untouched.
  - `UNCOMMIT only for committed stock` and `RELEASE only for active reservation`: assert the counts of movement types.
  - `cancel after pickup refused`.
  - `last slice cancels the order with residual only`.
  - `over half cancelled flags shopper choice`.
  - `stock hold resolves when survivors allocate`, and `stays on hold when they do not`.
  - `replay with the same idempotency key returns the same result`.
  - `concurrent cancel and hand-over`: one wins, and the other gets `VERSION_CONFLICT`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** No route in M3a; the staff and seller surfaces are M3b.
- [ ] **Step 4: Run the tests and `staff-orders-queue.test.ts` and `orders-refunds-access.test.ts`.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(phase2-m3a): cancelVendorOrder and resolveStockHold with exact delivery drop and refund obligations`.

### Task 8: Returns engine

**Files:** Create `src/modules/returns/returns.ts`, `src/modules/returns/policy.ts` and `tests/integration/phase2-m3a-returns.test.ts`.

**Interfaces:**
- **Consumes:**
  - Task 2: `unitAmounts`, `takeUnits`, `sumUnits`, `lineCommissions`.
  - Task 4: `openRefundCase`, `addObligation`, `allocateRefund`.
  - Task 5: `postLedgerEntry`.
  - Existing: `applyLotDelta` (`RETURN_ACCEPTED`).
- **Produces:**
  - `RETURN_WINDOW_HOURS = 168`. `canReturn(input: { reason: ReturnReason; sealed: boolean; deliveredConfirmedAt: Date | null; at: Date }): { ok: true } | { ok: false; code: "OUTSIDE_WINDOW" | "NOT_SEALED" | "NOT_DELIVERED" }`.
  - `acceptReturn(staff: StaffIdentity, input: { orderId; lines: { orderLineId: string; quantity: number }[]; reason: ReturnReason; sealed: boolean; disposition: ReturnDisposition; collectionFeeRwf: number; note: string; outsideWindowReason?: string; dryRun?: boolean }, idempotencyKey, requestId): Promise<ReturnView>`. With `dryRun: true` it runs every check and computes the amounts, then rolls back and writes nothing:
    - **Capability.** `fulfillment.write` and `refunds.request`. `outsideWindowReason` is accepted only from ADMIN.
    - **Validation.**
      - The order is `DELIVERED`.
      - Quantities don't exceed what is left after earlier returns.
      - The disposition is `RESTOCK` only for FIRST_PARTY lines; `RETURN_TO_SELLER` only for THIRD_PARTY.
      - `collectionFeeRwf` is `0..order.deliveryRwf`.
    - **Money.**
      - Each line's units are taken with `takeUnits`.
      - `netRwf` is the sum of `unitAmounts(lineTotalRwf)`. The unit commission is the sum of `unitAmounts(lineCommission)`, where `lineCommission` comes from `lineCommissions(slice.commissionRwf, slice lines)`.
      - The refund is the sum of net, minus `collectionFeeRwf` when the reason is `CHANGE_OF_MIND` (floored at 0), plus `deliveryRefundRwf`.
      - `deliveryRefundRwf` is the order's `effectiveDeliveryRwf` on the first return of the order whose reason is not `CHANGE_OF_MIND`, and 0 otherwise. The delivery fee is refunded at most once per order.
    - **Records.**
      - It writes the `ReturnRecord` and the `ReturnLine`s.
      - It opens or reuses the case (`RETURN`) and adds a `RETURN` obligation (dedupe key `return:{returnRecordId}`).
      - It creates the `Refund` in `REQUESTED` and allocates it.
    - **Seller ledger.** For each THIRD_PARTY slice:
      - `RETURN_CLAWBACK` of minus the sum of (net − commission), capped so the cumulative clawbacks stay ≤ `vendorNetRwf`;
      - when the reason is not `CHANGE_OF_MIND`, `RETURN_COLLECTION_FEE` of minus the fee, split across that return's slices by net;
      - when `deliveryRefundRwf > 0`, `RETURN_DELIVERY_REFUND` of minus the delivery refund, split across that return's THIRD_PARTY slices by net (largest remainder); the FIRST_PARTY share is BeautyBOX's and gets no ledger entry;
      - both with `availableAt = now`.
    - **Stock.** `RESTOCK` writes `RETURN_ACCEPTED +quantity` into the lots of the line's original allocations (lowest lot id first). `RETURN_TO_SELLER` and `WRITE_OFF` change no stock.
    - **Audit.** `RETURN_ACCEPTED`.
  - **Founder decisions of 21 December 2026 (record in DR-174 and DR-178):**
    - The collection fee defaults to the order's delivery fee; staff may lower it to 0.
    - A partial bundle return refunds the returned units' net amount, pro rata; the kept items keep their bundle price.
    - The delivery fee is refunded once per order when the item was faulty, damaged, wrong or expired, never for a change of mind. A shop pays it for its own products; BeautyBOX pays it for its own.

- [ ] **Step 1: Write the failing tests:**
  - `three returns of one unit refund the line exactly` (Review Focus 3): unit price 1 000, quantity 3, bundle saving 1 → line total 2 999.
  - `clawback equals seller net of the returned units`; `cumulative clawback capped at vendorNetRwf`.
  - `change of mind needs sealed and deducts the fee`; `faulty charges the fee to the shop's ledger`; `first-party faulty: BeautyBOX absorbs the fee` (no ledger).
  - `outside 7 days refused`; `ADMIN override with reason accepted and audited`.
  - `restock writes one RETURN_ACCEPTED into the original lot`; `third-party return never changes stock`.
  - `more than delivered refused`; `idempotent replay`.
  - `no delivery refund on change of mind`.
  - `faulty return refunds the delivery fee once per order`: a second faulty return on the same order refunds no delivery; a third-party shop's ledger gets `RETURN_DELIVERY_REFUND`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(phase2-m3a): unit-level returns with exact refunds, seller clawbacks and stock disposition`.

### Task 9: Payouts

**Files:** Create `src/modules/payouts/payouts.ts`, `src/modules/payouts/adapter.ts` and `tests/integration/phase2-m3a-payouts.test.ts`. Modify `src/modules/jobs/worker.ts` and `src/modules/jobs/deferred.ts`.

**Interfaces:**
- **Consumes:** Task 5: `sellerBalances`, `postLedgerEntry`. Task 2: `lockSellers`, `lockPayout`. `encryptField` / `decryptField` (existing). Outbox `enqueueJob`.
- **Produces:**
  - `reservePayout(staff, input: { sellerId: string; amountRwf?: number }, key, requestId): Promise<PayoutView>`:
    - **Capability:** `payouts.execute`.
    - **Checks.** Lock the seller. Check, in this order, returning each error code:
      1. no outstanding payout (`PAYOUT_OUTSTANDING`);
      2. not `payoutHoldActive` (`PAYOUT_ON_HOLD`);
      3. destination present (`PAYOUT_DESTINATION_MISSING`);
      4. destination unchanged for 24 h (`PAYOUT_COOLDOWN`);
      5. destination verified after its last change (`PAYOUT_DESTINATION_UNVERIFIED`);
      6. the matured balance is ≥ `settingRwf(minPayoutRwf)` and ≥ the amount (`PAYOUT_BELOW_MINIMUM`, `PAYOUT_OVER_BALANCE`).
    - **Write.** Insert the payout `DRAFT` (`MANUAL_FINANCE`; destination snapshot and version) and the `PAYOUT_DEBIT` (minus the amount, `availableAt = now`) in one transaction.
  - `approvePayout(staff, payoutId, { expectedVersion; soloApprovalNote? }, key, requestId)`:
    - `DRAFT → PROCESSING`; enqueue `VENDOR_PAYOUT_EXECUTE`;
    - the approver must differ from the creator unless fewer than 2 ACTIVE staff hold `payouts.execute`. Then ADMIN only, with a note (`PAYOUT_SOLO_NOTE_REQUIRED`).
  - `resolvePayout(staff, payoutId, { expectedVersion; outcome: "PAID" | "FAILED" | "NEEDS_REVIEW" | "CANCELLED"; providerReference?; note }, key, requestId)`:
    - `PAID` needs a reference (from `PROCESSING` or `NEEDS_REVIEW`);
    - `FAILED` (from `PROCESSING` or `NEEDS_REVIEW`) and `CANCELLED` (from `DRAFT`) post exactly one `PAYOUT_REVERSAL` (`payout-reversal:{id}`);
    - `NEEDS_REVIEW` keeps the debit.
  - `handleVendorPayoutExecute(job)`: the real handler that replaces the deferred one (DR-158). `MANUAL_FINANCE` completes the job and writes the audit `PAYOUT_AWAITING_MANUAL_TRANSFER`. `PAWAPAY_PAYOUT` sets `NEEDS_REVIEW` with the note "Automatic payouts are not switched on".
  - The deferred set becomes `["VENDOR_ORDER_SLA_CHECK", "ORDER_CHOICE_DEADLINE", "VENDOR_PAYOUT_BATCH"]`.
  - **Destination change.** A destination change (an M3b seller flow) must call `invalidateDraftPayouts(tx, sellerId)`, which cancels a `DRAFT` with reversal. It ships here with a test.

- [ ] **Step 1: Write the failing tests:**
  - `two concurrent reservations → one payout, one debit` (two connections, `Promise.allSettled`).
  - `each refusal code in order`.
  - `over-balance refused; pending earnings not payable`.
  - `same approver refused when two finance staff exist`; `solo ADMIN approval needs a note`.
  - `failed payout reversed exactly once under replay and race`.
  - `cancelled draft reversed`; `needs-review keeps the debit`.
  - `execute handler completes MANUAL_FINANCE`; `deferred types never exhaust` (update `phase2-m2a-jobs.test.ts` expectations).
  - `destination change invalidates a draft`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** No route in M3a; the Staff → Finance queue is M3b.
- [ ] **Step 4: Run the tests, `phase2-m2a-jobs.test.ts` and `tests/unit/job-handlers-exhaustive.test.ts`.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(phase2-m3a): reserve, approve and resolve payouts; real VENDOR_PAYOUT_EXECUTE; forward job types`.

### Task 10: Staff → Orders — Record a return

**Files:** Create `src/app/api/v1/staff/orders/[orderId]/returns/route.ts`, `src/components/staff/RecordReturnDialog.tsx` and `tests/e2e/phase2-m3a-returns.spec.ts`. Modify the staff order detail page under `src/app/staff/(workspace)/orders/[orderId]/`, `src/server/http/*` (the strict body schema) and `scripts/contract/build-contract.mjs` (CC-53 part 2).

Run `ui-consistency:finding-patterns` on the order detail page first; the reference is the existing order command dialogs there.

**Interfaces:**
- **Consumes:** Task 8 `acceptReturn`, `canReturn`, `ReturnView`.
- **Produces:**
  - `GET /api/v1/staff/orders/{orderId}/returns` (`orders.read`) returns the past returns and the units still returnable per line.
  - `POST` (`Idempotency-Key` required) with the body `{ lines, reason, sealed, disposition, collectionFeeRwf, note, outsideWindowReason? }` (`z.strictObject`) answers `201 ReturnView`.
  - The dialog shows only for `DELIVERED` orders, by default within 7 days, and for ADMIN outside them with a required reason. It has:
    - a unit stepper per line;
    - a reason radio group;
    - a "The item is unopened and sealed" checkbox, required for a change of mind;
    - a collection fee field, prefilled with the order's delivery fee (founder decision, 21 December 2026);
    - the refund preview, with a "Delivery fee refunded" line when it applies, computed by the server with `dryRun: true` on the same POST, which writes nothing;
    - a confirm step.
  - **Copy (new, for founder approval):** "Record a return", "Change of mind (unopened and sealed)", "Faulty", "Damaged", "Wrong item", "Expired", "Collection fee", "Refund to the customer", "Delivery fee refunded", "Put back on the shelf", "Write off".

- [ ] **Step 1: Write the failing tests:**
  - Integration, in the Task 8 file: `route refuses SUPPORT`, `route rejects unknown fields`, `dryRun writes nothing`.
  - E2E: `record a change-of-mind return at 360px and 1280px`: no overflow, zero axe violations, the refund preview matches the server, and the refund appears in Staff → Finance as `REQUESTED`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx playwright test tests/e2e/phase2-m3a-returns.spec.ts` (never at the same time as integration tests), `npm run contract:check` and `npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(phase2-m3a): Staff → Orders records a return under the approved policy`.

### Task 11: Exit-gate races, DR-043 and index checks

**Files:** Create `tests/integration/phase2-m3a-races.test.ts` and `tests/integration/phase2-m3a-indexes.test.ts`. Fix only what they expose, in the owning module.

- [ ] **Step 1: Write the tests:**
  - `lock order holds under pool 3`: run cancel, return, refund success callback, payout reserve and delivery confirmation concurrently on one order for 30 rounds. Assert no deadlock (`40P01`), no `55P03` leaks, the final ledger sum equals the expected value, and the refund budget holds.
  - `reservePayout double-withdraw` (re-run under 20 parallel attempts).
  - `resolveStockHold racing a late payment success`.
  - `UNCOMMIT only` under a concurrent cancel.
  - `backdated delivery hold rejection` (end to end through the staff command route).
  - `DR-043 contradictory callback` through `handleRefundCheck`.
  - Indexes: seed ≥ 10 000 rows in each new table and `ANALYZE`. Then `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` the queries of `sellerBalances`, the outstanding-payout lookup, `(state, created_at)` payout listing, allocations by obligation, obligations by case and receipt, and return lines by order line. Assert that the plan uses the named index.
- [ ] **Step 2: Run.** Fix any failure in its module with a regression test, then re-run until green.
- [ ] **Step 3: Commit** `test(phase2-m3a): exit-gate races, DR-043 evidence and index plans`.

### Task 12: Documents, contract, runbook

**Files:** `scripts/contract/build-contract.mjs` (finalise CC-53, version `1.2.17`), `docs/CONTRACT-CHANGES.md`, `docs/DECISION-LOG.md`, `docs/DEPLOYMENT.md`, `docs/RELEASE-CHECKLIST.md`, `docs/PROGRESS.md`, `docs/TEST-EVIDENCE.md`, `docs/CONTENT-REVIEW.md` and `AGENTS.md`.

- [ ] **Step 1: Decision log.**
  - Founder decisions: DR-170 to DR-175, as listed at the top.
  - Engineering decisions:
    - DR-176: commission snapshot, the `LR1` split, and the ledger and hold rules, including fast-payout removal.
    - DR-177: refund obligations and allocations, obligation-aware closing, residual and shortfall, DR-043 kept.
    - DR-178: the returns engine, unit order, pro-rata bundles, the delivery-fee refund once per order for faults (never for a change of mind), dispositions.
    - DR-179: payouts, dual control, `MANUAL_FINANCE` and forward job types.
    - DR-180: the slice backfill and the deferred line-slice check.
    - DR-181: lock helpers and timeouts; existing lock inversions are left unchanged unless the race suite shows a deadlock.
  - Set AGENTS.md numbering to DR-182 and CC-54.
- [ ] **Step 2: DEPLOYMENT.md.** Add "Phase 2 Milestone 3a":
  - the read-only plan must list exactly `20261221000000_phase2_m3a_financial_core` and `20261221000100_phase2_m3a_slice_backfill`;
  - pre-checks: two OPEN cases on one receipt = 0; third-party lines in unsliced revisions = 0;
  - apply;
  - post-checks: `countUnslicedRevisions = 0`, commission columns filled on every slice, ledger and payout rows = 0;
  - confirm `X-Beautybox-Revision`.
- [ ] **Step 3: Other documents.**
  - RELEASE-CHECKLIST: the migration item and the P2-G3 row.
  - PROGRESS: the M3a row, blockers and next actions.
  - CONTENT-REVIEW: the new staff strings from Tasks 6 and 10.
  - TEST-EVIDENCE: the commands run, with results, and what was not run: hosted dark runs, because the staging split is not verified; Staging `EXPLAIN`; physical devices.
- [ ] **Step 4: Run** `npm run verify` and `npm run test:integration`. Expected: PASS.
- [ ] **Step 5: Commit** `docs(phase2-m3a): decisions DR-170 to DR-181, CC-53, runbook and evidence`.

---

## Execution and orchestration (founder request, 21 December 2026: efficient and faster)

**Waves.** Tasks in one wave touch disjoint files and run at the same time, each in its own git worktree branched from the wave's base on `t3/phase2-m3a`. The controller merges each finished, reviewed task back in task order before the next wave starts.

| Wave | Tasks (parallel) | Starts after | Implementer |
| --- | --- | --- | --- |
| A | 1 schema · 2 math and locks | plan approval | 1: Claude Opus; 2: Claude Sonnet |
| B | 3 backfill · 4 obligations · 5 ledger · 6 Trusted UI | A merged | 3: Sonnet; 4: Opus; 5: Opus; 6: Antigravity (Gemini) with `ui-consistency` |
| C | 7 slice commands · 8 returns · 9 payouts | B merged | 7: Opus; 8: Opus; 9: Sonnet |
| D | 10 Record a return · 11 races and indexes | C merged | 10: Antigravity (Gemini) or Sonnet; 11: Opus |
| E | 12 docs, then final review | D merged | Sonnet; final review on Opus plus an independent Antigravity review of the money modules |

**Rules for parallel work:**
- **Separate databases.** Each worktree runs its own local PostgreSQL: `LOCAL_PG_PORT=5433N npm run setup:local`, with N the task number; see the memory note "Worktree setup on Windows". Integration tests never share a database, and Playwright never runs at the same time as integration tests in one worktree.
- **Shared files.** Only one task per wave may edit a shared file:
  - `fulfillment/commands.ts`: Task 5 in B, Task 7 in C.
  - `build-contract.mjs`: Task 6 in B, Task 10 in D, Task 12 in E.
  - `vendor-helpers.ts`: Task 5.
  - `jobs/*`: Task 9.
  Conflicts at merge are resolved by the controller, then the merged branch re-runs `npm run typecheck` and the touched integration suites.
- **Reviews.** Each task gets the SDD task review: spec and quality, with a mid-tier reviewer; Opus for Tasks 4, 5, 7, 8 and 9. The final whole-branch review uses Opus, and a second independent reviewer from a different model family (Antigravity) reads `src/modules/{ledger,payouts,returns,refunds}` and `slice-commands.ts` with no sight of the first review. Then one fix wave and a scoped re-review.
- **Founder checkpoints:** plan approval; the copy for Tasks 6 and 10 (one batch, before Wave E); push and draft PR; the hosted migration; the merge. Nothing else waits for the founder.

## Founder answers to the plan questions (21 December 2026)

1. **Return collection fee.** The default is the order's delivery fee; staff may lower it to 0.
2. **Partial bundle returns.** Pro rata; the kept items keep their bundle price.
3. **Delivery fee on a return.** Refunded once per order when the item was faulty, damaged, wrong or expired, never for a change of mind. A shop pays it for its own products; BeautyBOX pays it for its own.

The founder approved this plan on 21 December 2026 and asked to start.
