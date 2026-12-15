# BeautyBOX Phase 2 — Milestone 0 (Foundation, Staging Isolation & `DR-037` Live Prep) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Synchronize the workspace with `origin/main` (`5f3437b`), isolate Production vs Staging environment tooling, record approved Phase 2 decisions (`DR-145`–`DR-153`), ship additive `EXPAND` foundation schema (`M0`/`M1` base columns & tables), deploy live-compatible multi-seller visibility guards and composite `(orderId, sequence)` fulfillment readers/writers, and align delivery promise safeguards (`"Same-day delivery in Kigali"`) with zero disruption to live `beautyboxmarket.com`.

**Architecture:** All changes preserve `beautyboxmarket.com` Phase 1 behavior behind `marketplaceEnabled=false` and `vendorSignupEnabled=false` while upgrading the live codebase so future `CONTRACT` migrations (`M1` dropping single-seller uniqueness, `M3b` dropping `fulfillments_order_id_key`) remain 100% rollback-compatible (`DR-037`). Environment separation splits `.env.prod.local` (`PRODUCTION`) from `.env.staging.local` (`STAGING`) fail-closed before an isolated Staging Supabase/Vercel environment is provisioned.

**Tech Stack:** Next.js 16.4.6, React 19.3.1, TypeScript 6.0.3, Prisma 7.10.1 (`@prisma/adapter-pg`), PostgreSQL 16 (local/CI) / Supabase PostgreSQL 17 (hosted), Vitest 4.1.12, Playwright 1.64.1, Windows PowerShell / Node 22.

**Spec:** [docs/superpowers/specs/2026-12-14-phase2-marketplace-design.md](../specs/2026-12-14-phase2-marketplace-design.md) (`Founder-approved 15 December 2026`) and [docs/superpowers/specs/2026-12-14-phase2-marketplace-explainer.html](../specs/2026-12-14-phase2-marketplace-explainer.html)

---

## Global Constraints

- Node `>=22.12.0 <23`; Prisma `7.10.1`; PostgreSQL `16` locally / `17` hosted.
- **`DR-037` Rollback Compatibility:** M0 migrations must be 100% additive/nullable; **do NOT drop** `sellers_one_active`, `dispatch_locations_one_active`, or `fulfillments_order_id_key` in M0.
- **Transactional Migrations Only (`hosted-migrate.ts`):** M0 SQL must run inside a single Postgres transaction (`lock_timeout = '5s'`, `statement_timeout = '60s'`); NEVER use `CREATE INDEX CONCURRENTLY` or `VACUUM`.
- **Feature Flags Default Off:** `SettingsVersion.marketplaceEnabled = false`, `vendorSignupEnabled = false`, `defaultCommissionBps = 1000`, `extraStopDeliveryRwf = 1000`, `maxVendorsPerOrder = 4`, `vendorAcceptSlaMinutes = 30`, `trustedPayoutHoldHours = 48`, `newVendorPayoutHoldHours = 168`, `minPayoutRwf = 5000`, `sameDayCutoffKigali = "16:30"`, `shopClosingBufferMinutes = 60`.
- **`DR-009` Least-Privilege Runtime Role:** `beautybox_runtime` keeps `SELECT, INSERT, UPDATE` on ordinary tables; grant `DELETE` ONLY where explicitly allowed (`cart_lines`, `rate_limit_buckets`, `launch_signups`); append-only/immutable tables reject `UPDATE`/`DELETE` via triggers + revoked grants.
- **Strict CSP (`DR-039`) & Tokens (`DR-070`):** Zero `'unsafe-inline'`, zero inline `style=""` attributes, zero `next/image`, `tokens.json` v1.2 unchanged.
- **Security & Secret Hygiene:** Never print, commit, or push secrets or owner database URLs (`PRODUCTION_OWNER_DATABASE_URL`, `STAGING_OWNER_DATABASE_URL`); verify presence by validation only.
- **Documentation & Governance Sync:** Record `DR-145`–`DR-153` in `docs/DECISION-LOG.md` (next free becomes `DR-154`; next contract change stays `CC-49`), list M0 migration in `docs/RELEASE-CHECKLIST.md` & `docs/DEPLOYMENT.md`, use absolute dates (`15 December 2026`, never `"today"`), and write `.filter({ visible: true })` in Playwright selectors.

---

## Review Focus

1. **Public Media Isolation Bypass (`Task 4`):** Anonymous `GET /media/[...key]` for an `APPROVED` product photo belonging to a `THIRD_PARTY` vendor (even with `publishState = 'PUBLISHED'` and `moderationState = 'APPROVED'`) MUST be refused (`401` for anon, matching `tests/integration/media.test.ts:73`, while Staff preview stays `200` `private, no-store`) while `marketplaceEnabled=false` and `wantsPublic()` MUST return `false` (`media-visibility-isolation` test).
2. **`DR-037` Live `42P10` Rollback Hazard (`Task 5`):** Running `START_PREPARATION`, `ASSIGN_RIDER`, `HAND_OVER`, and `CONFIRM_DELIVERY` through `applyOrderCommand()` MUST succeed even when `fulfillments_order_id_key` (`Fulfillment.orderId @unique`) is dropped inside a test transaction (`fulfillment-composite-compat` test), and `CONFIRM_DELIVERY` MUST stamp server `deliveredConfirmedAt` independently of caller `occurredAt`.
3. **Production DB & Vercel Clobbering Hazard (`Task 2`):** `assertVercelPushTargetSafe()` and `resolveHostedMigrateTarget()` MUST refuse mismatched `--confirm` / `APP_ENV` / `APP_ORIGIN` (e.g., `APP_ENV=staging` targeting `https://beautyboxmarket.com`, or `.env.staging.local` paired with `--confirm PRODUCTION` without explicit `--legacy-prod-staging-file`), and MUST refuse pushing owner DB URLs to Vercel (`ops-env-safety` test).
4. **`MediaUpload` Exclusive Attribution Under Runtime Role (`Task 3`):** Inserting a `MediaUpload` row under `beautybox_runtime` with both `createdByStaffId` and `sellerId` non-null, or both null, MUST fail Postgres `CHECK` constraint validation (`phase2-m0-schema` test).
5. **Phase 2 RBAC Least Privilege (`Task 6`):** Non-`ADMIN` roles (`OPERATIONS`, `FINANCE`, `SUPPORT`) calling `can(role, "vendors.configureCommercial")` or `SUPPORT` calling `can(role, "vendors.readKyc")` MUST return `false` (`phase2-m0-capabilities` test).

---

## File Structure

| File | Responsibility | Task |
| --- | --- | --- |
| `GLOSSARY.md` *(create)* | Authoritative BeautyBOX Phase 2 domain vocabulary (`Seller`, `Vendor`, `Shop`, `Supplier`, `VendorOrder`, `Rider Pickup Code`, returns split) | 1 |
| `docs/agents/domain.md` *(modify)* | Point agents cleanly to root `GLOSSARY.md` and `DR-145`+ multi-vendor terminology | 1 |
| `docs/DECISION-LOG.md` *(modify)* | Record approved Phase 2 decisions `DR-145`–`DR-153` (`15 December 2026`) | 1 |
| `AGENTS.md` *(modify)* | Bump next decision to `DR-154`, clarify `.env.prod.local` vs `.env.staging.local` & `staging` branch deploy rules | 1 |
| `.github/workflows/quality.yml` *(modify)* | Trigger `Build, data and browser checks` CI on both `main` and `staging` branches | 1 |
| `docs/RELEASE-CHECKLIST.md` *(modify)* | Add Phase 2 gate checklist (`P2-G0`–`P2-G4`) and M0 migration compatibility entry | 1, 7 |
| `.env.prod.example` *(create)* & `.gitignore` *(modify)* | Template for live `.env.prod.local` keeping secrets gitignored (`!.env.prod.example`) | 2 |
| `scripts/lib/ops-target.ts` *(create)* | Pure target resolution & safety validation (`resolveHostedMigrateTarget`, `assertVercelPushTargetSafe`) | 2 |
| `scripts/ops/hosted-migrate.ts` & `scripts/ops/vercel-env-push.ts` & `package.json` & `docs/DEPLOYMENT.md` *(modify)* | Support explicit `--target-env production \| staging` separation + `prod:migrate`, `staging:migrate`, `prod:env-push` scripts | 2 |
| `tests/unit/ops-env-safety.test.ts` *(create)* | Unit tests pinning Review Focus #3 | 2 |
| `prisma/schema.prisma` & `prisma/migrations/20261215000000_phase2_m0_foundation/migration.sql` *(create/modify)* | Additive M0/M1 `EXPAND` schema, constraints, indexes, backfills (`beautybox` slug, `primary_seller_id`), and `beautybox_runtime` grants | 3 |
| `tests/integration/phase2-m0-schema.test.ts` *(create)* | Real-Postgres integration test verifying defaults, Seller #1 backfill, constraints (`Review Focus #4`), and runtime role privileges | 3 |
| `src/modules/inventory/eligibility.ts`, `catalog.ts`, `basket.ts`, `offers.ts`, `bundles.ts`, `season-offers.ts`, `media/publication.ts`, `media/uploads.ts` *(modify)* | Canonical `isSellerSellable()` & `visibleProductCondition()` filtering across catalog, cart, promotions, CDN sync, and `/media/[...key]` | 4 |
| `tests/unit/seller-eligibility.test.ts` & `tests/integration/phase2-m0-visibility-isolation.test.ts` *(create)* | Unit matrix + real-Postgres visibility isolation tests (`Review Focus #1`) | 4 |
| `src/modules/fulfillment/primary.ts` *(create)* & `src/modules/fulfillment/commands.ts` *(modify)* | Composite `(orderId, sequence = 1)` fulfillment helpers + server `deliveredConfirmedAt` stamp | 5 |
| `tests/integration/phase2-m0-fulfillment-compat.test.ts` *(create)* | Real-Postgres `DR-037` test dropping `fulfillments_order_id_key` inside tx and proving `applyOrderCommand` succeeds (`Review Focus #2`) | 5 |
| `src/modules/staff/capabilities.ts`, `src/modules/settings/admin.ts`, `src/lib/delivery-promise.ts`, `src/modules/dev/fixtures.ts` *(modify)* | Phase 2 Staff RBAC capabilities, settings carry-forward safety, and `"Same-day delivery in Kigali"` default constant/seed alignment | 6 |
| `tests/unit/phase2-m0-capabilities-and-promise.test.ts` *(create)* | RBAC deny/allow tests (`Review Focus #5`), `SettingsVersion` carry-forward check, and zero hardcoded `"3 hours"` copy check | 6 |
| `docs/TEST-EVIDENCE.md` & `docs/PROGRESS.md` *(modify)* | Dated M0 test evidence + current state & parallel operator pre-flight checklist | 7 |

---

### Task 1: Sync Baseline with `origin/main` & Record Phase 2 Governance (`DR-145`–`DR-153`, `GLOSSARY.md`, CI)

**Files:**
- Create: `GLOSSARY.md`
- Modify: `docs/agents/domain.md`
- Modify: `docs/DECISION-LOG.md`
- Modify: `AGENTS.md`
- Modify: `.github/workflows/quality.yml`
- Modify: `docs/RELEASE-CHECKLIST.md`

**Interfaces:**
- Produces: Canonical domain definitions in `GLOSSARY.md`; founder-approved decisions `DR-145` through `DR-153`; next free decision ID `DR-154` (next free contract change remains `CC-49` since M0 adds zero API contract endpoints); CI coverage for both `main` and `staging`.

- [ ] **Step 1: Fast-forward/rebase branch cleanly onto `origin/main` (`5f3437b`)**

Run in PowerShell:
```powershell
git fetch origin
git status --short
git rebase origin/main
git rev-parse --short HEAD
```
Expected: Local branch sits cleanly on top of `origin/main` (`5f3437b` or newer), keeping only `docs/superpowers/specs/*` and `docs/superpowers/plans/*` untracked, with `prisma/migrations/20261214000000_shopper_pwa/migration.sql` present.

- [ ] **Step 2: Create root `GLOSSARY.md` and update `docs/agents/domain.md`**

Write `GLOSSARY.md` containing the canonical definitions from Spec §2 (`Seller` (`FIRST_PARTY` vs `THIRD_PARTY`), `Vendor`, `Shop`, `Supplier`, `Customer Order`, `Vendor Order`, `Consolidated Fulfillment` & `Fulfillment Stop`, `Rider Pickup Code`, `Undelivered Parcel Return` vs `Customer Return` (`ReturnRecord`), `Refund Obligation` & `Refund Allocation`, `Vendor Ledger Entry`, `Vendor Payout`, `Customer Profile`, `Product Review` & `Shop Review`) including explicit `*Avoid:*` synonym guidance (`merchant`, `partner`, `3P supplier`). Update `docs/agents/domain.md` line 3 from *"BeautyBOX is one shop"* to reflect Phase 2 coexistence of BeautyBOX Official (`FIRST_PARTY`) and verified Kigali Vendors (`THIRD_PARTY`), referencing `GLOSSARY.md`.

- [ ] **Step 3: Append `DR-145` through `DR-153` to `docs/DECISION-LOG.md` (`15 December 2026`)**

Add 9 concise rows in existing table format:
- `DR-145` (`15 December 2026`): **Phase 2 Architecture — Modular Monolith & `Order`/`VendorOrder` Split.** Keep Next.js monolith & `commerce.orders` (`Order`), adding per-seller `VendorOrder` slices and server-minted `VendorContext` tenant guards.
- `DR-146` (`15 December 2026`): **Vendor Fulfillment & Inverted Rider Pickup Code.** Vendors hold stock at verified Kigali locations; riders carry folded BeautyBOX bags + 4-digit per-stop Rider Pickup Codes that Vendors enter in `/vendor/orders` into one consolidated bag.
- `DR-147` (`15 December 2026`): **Multi-Vendor Checkout & Delivery Formula.** Single unified pawaPay collection across `1..4` shops (`maxVendorsPerOrder = 4`, configurable); delivery leg = `primary (farthest) band + extraStopDeliveryRwf * (vendorCount - 1)` (`RWF 1,000` extra stop default).
- `DR-148` (`15 December 2026`): **Commission, Tiered Hold & Payout Separation (`F3`).** Free signup/listing, `10%` default all-in commission (`1000 bps`), tiered server-timestamped post-delivery hold (**`168h` (7 days)** for new non-trusted vendors; **`48h`** for `Trusted Vendor`s), atomic `reservePayout()` ledger debits, block voluntary `CLOSED` when negative or within 7 days of delivery.
- `DR-149` (`15 December 2026`): **High-Value Partial OOS Dispatch Hold (`F1`).** Refund cancelled OOS slice immediately; pause dispatch of surviving slices when `> 50%` product value cancels or remaining subtotal `< effectiveDeliveryRwf`, awaiting shopper 1-tap deliver/cancel choice.
- `DR-150` (`15 December 2026`): **Same-Day Kigali Promise & Cutoff (`F2`).** Align `deliveryPromise` and static safeguards to `"Same-day delivery in Kigali"` in M0; lock `16:30` Kigali cutoff + `60 min` shop-closing buffer for M3b multi-vendor same-day delivery.
- `DR-151` (`15 December 2026`): **Auth Separation, Step-Up Security & Optional Vendor MFA (`F4`).** Keep Staff on strictly separate emails within one hardened Supabase Auth project per env via strict `amr` checks (`password + totp` for Staff; `password` or `google` for Vendor blocking Shopper Email OTP), session/epoch-bound Step-Up OTP, and isolated `/vendor/sw.js`.
- `DR-152` (`15 December 2026`): **Shopper Accounts, Verified Reviews & Neza 2.0.** Keep guest checkout (`DR-090`); add Google/Email OTP `/login`, `/account`, `/orders`, explicit order claiming, split `ProductReview` + `VendorShopReview`, and public-projected Neza 2.0.
- `DR-153` (`15 December 2026`): **Staging vs Production Split & `DR-037` Milestone Sequencing.** Separate `.env.prod.local` vs `.env.staging.local` cleanly; split Phase 2 delivery into `M0, M1, M2, M3a, M3b, M3c, M4` with pre-compatibility code live before every `CONTRACT` drop.

- [ ] **Step 4: Sync `AGENTS.md`, `.github/workflows/quality.yml`, and `docs/RELEASE-CHECKLIST.md`**

- Update `AGENTS.md` Numbering line to `DR-154` (preserving reserved `DR-048`, `DR-049`, `CC-23` note) and `CC-49`; update deployment section noting `.env.prod.local` targets `PRODUCTION` (`main`) while `.env.staging.local` targets isolated `STAGING` (`staging`).
- Update `.github/workflows/quality.yml` triggers so `pull_request` and `push` run for `branches: [main, staging]`.
- Add a **`## Phase 2 – Multi-Vendor Marketplace Gates (P2-G0 to P2-G4)`** table to `docs/RELEASE-CHECKLIST.md` tracking `P2-G0` (M0 compat + Staging split), `P2-G1` (M1 external gates: RRA tax/EBM review, NCSA notice update, Staging/Auth/Resend/Turnstile + M1 IDOR gate), `P2-G2` (M2 isolated `/vendor/sw.js` + moderation), `P2-G3` (M3a/b pawaPay/BNR marketplace confirmation + M3 financial suite), and `P2-G4` (M4 shopper care + real device checks).

- [ ] **Step 5: Verify formatting/markdown consistency and commit**

Run in PowerShell:
```powershell
git diff --stat
git add GLOSSARY.md docs/agents/domain.md docs/DECISION-LOG.md AGENTS.md .github/workflows/quality.yml docs/RELEASE-CHECKLIST.md
git commit -m "docs: record Phase 2 decisions DR-145 to DR-153 and glossary"
```
Expected: Clean commit on synced branch; zero unintended edits.

---

### Task 2: Split `.env.prod.local` vs `.env.staging.local` Safely (`ops-env-safety`)

**Files:**
- Create: `.env.prod.example`
- Create: `scripts/lib/ops-target.ts`
- Create: `tests/unit/ops-env-safety.test.ts`
- Modify: `.gitignore`
- Modify: `scripts/ops/hosted-migrate.ts`
- Modify: `scripts/ops/vercel-env-push.ts`
- Modify: `package.json`
- Modify: `docs/DEPLOYMENT.md`

**Interfaces:**
- Produces in `scripts/lib/ops-target.ts`:
  - `export type OpsEnvTarget = "PRODUCTION" | "STAGING";`
  - `export function resolveHostedMigrateTarget(opts: { envFilePath?: string; confirm?: string; legacyProdStagingFile?: boolean }): { target: OpsEnvTarget; defaultEnvFile: string; ownerUrlKeys: readonly string[] }`
  - `export function assertVercelPushTargetSafe(input: { appEnv?: string; appOrigin?: string; confirm?: string; envFilePath: string; keysPresent: readonly string[]; legacyProdStagingFile?: boolean }): void`

- [ ] **Step 1: Write the failing unit tests in `tests/unit/ops-env-safety.test.ts`**

Write tests covering `Review Focus #3`:
1. `resolveHostedMigrateTarget({ envFilePath: ".env.prod.local" })` expects `target: "PRODUCTION"` and checks `PRODUCTION_OWNER_DATABASE_URL` before `STAGING_OWNER_DATABASE_URL`.
2. `resolveHostedMigrateTarget({ envFilePath: ".env.staging.local" })` expects `target: "STAGING"` and refuses `--confirm PRODUCTION` unless explicit `--legacy-prod-staging-file` opt-in is passed (preventing accidental live DB writes once Staging separates!).
3. `assertVercelPushTargetSafe()` allows `APP_ENV=staging` + `APP_ORIGIN=https://staging.beautyboxmarket.com` with `confirm: "STAGING"` (supporting a dedicated Staging Vercel project's `production` target slot!), refuses `APP_ENV=staging` when `APP_ORIGIN` is `https://beautyboxmarket.com` or `confirm === "PRODUCTION"`, refuses `.env.prod.local` unless `confirm === "PRODUCTION"`, and refuses any owner URL key (`PRODUCTION_OWNER_DATABASE_URL`, `STAGING_OWNER_DATABASE_URL`, `MIGRATION_DATABASE_URL`) in `keysPresent`.
4. Add parameterized unit tests requiring both `resolveHostedMigrateTarget` and `assertVercelPushTargetSafe` to reject Next.js auto-loaded filenames even with matching confirmation or the legacy override. Cover `.env`, `.env.local`, `.env.production`, `.env.production.local`, `.env.development*` and `.env.test*`, including the base and `.local` variants for development and test.

- [ ] **Step 2: Run unit test to verify failure**

Run: `npx vitest run --project unit tests/unit/ops-env-safety.test.ts`
Expected: FAIL with module not found (`scripts/lib/ops-target.ts`).

- [ ] **Step 3: Implement `scripts/lib/ops-target.ts`, templates, and wire `hosted-migrate.ts` + `vercel-env-push.ts`**

- Enforce the filename checks in both helpers before loading credentials or contacting a provider.
- Create `.env.prod.example` (mirroring live `APP_ENV=production`, `APP_ORIGIN=https://beautyboxmarket.com`, `PRODUCTION_OWNER_DATABASE_URL=` with zero secrets, `PAWAPAY_MODE=production`, `SITE_GATE=off`) and add `!.env.prod.example` cleanly in `.gitignore` alongside `!.env.staging.example`. Notice `.gitignore:26` has `.env*` after line 16 — place `!.env.prod.example` and `!.env.staging.example` *after* `.env*` (verify `git check-ignore -v .env.prod.example` says *not ignored* while `.env.prod.local` IS ignored!).
- Update `.env.staging.example` header note so it cleanly documents `APP_ENV=staging`, `APP_ORIGIN=https://staging.beautyboxmarket.com`, `PAWAPAY_MODE=sandbox`.
- Implement `scripts/lib/ops-target.ts` with `resolveHostedMigrateTarget` and `assertVercelPushTargetSafe`, plus clean errors without ever printing secrets.
- Update `scripts/ops/hosted-migrate.ts` (`readEnvFile`, reading `PRODUCTION_OWNER_DATABASE_URL` or `STAGING_OWNER_DATABASE_URL`, validating `--confirm` matches DB `commerce.deployment_profile` AND refuses `.env.staging.local` if its DB says `PRODUCTION` unless `--legacy-prod-staging-file` is passed, preventing silent cross-env mistakes once isolated Staging exists).
- Update `scripts/ops/vercel-env-push.ts` (`NEVER` set includes `PRODUCTION_OWNER_DATABASE_URL` and `PRODUCTION_RUNTIME_DB_PASSWORD`, parses optional `--confirm PRODUCTION|STAGING` & `--legacy-prod-staging-file`, calls `assertVercelPushTargetSafe`).
- Add npm scripts in `package.json`: `"prod:migrate": "tsx scripts/ops/hosted-migrate.ts --env-file .env.prod.local"`, `"staging:migrate": "tsx scripts/ops/hosted-migrate.ts --env-file .env.staging.local"`, `"prod:env-push": "tsx scripts/ops/vercel-env-push.ts --env-file .env.prod.local --target production"`.
- Update `docs/DEPLOYMENT.md` to document `.env.prod.local` vs `.env.staging.local` and list M0 migration `20261215000000_phase2_m0_foundation`.

- [ ] **Step 4: Run unit test and gitignore check to verify pass**

Run:
```powershell
npx vitest run --project unit tests/unit/ops-env-safety.test.ts
git check-ignore -v .env.prod.local .env.staging.local
git check-ignore .env.prod.example .env.staging.example
```
Expected: `ops-env-safety.test.ts` PASS (3/3+); `.env.*.local` ignored (`LASTEXITCODE=0`); `.env.*.example` NOT ignored (`LASTEXITCODE=1`).

- [ ] **Step 5: Commit**

```powershell
git add .gitignore .env.prod.example .env.staging.example scripts/lib/ops-target.ts scripts/ops/hosted-migrate.ts scripts/ops/vercel-env-push.ts package.json docs/DEPLOYMENT.md tests/unit/ops-env-safety.test.ts
git commit -m "ops: split production and staging env safety checks (DR-153)"
```

---

### Task 3: Additive M0/M1 `EXPAND` Schema & Backfill Migration (`phase2_m0_foundation`)

**Files:**
- Modify: `prisma/schema.prisma`
- Create: `prisma/migrations/20261215000000_phase2_m0_foundation/migration.sql`
- Create: `tests/integration/phase2-m0-schema.test.ts`

**Interfaces:**
- Produces Prisma models & enums (`SellerType`, `SellerStatus`, `SellerEntityType`, `VendorMfaState`, `ProductModerationState`, `SellerMembership`, `SellerKycDocument`, `StepUpChallenge`, `VendorNotification`; additive columns on `Seller`, `Product`, `Fulfillment`, `Order`, `MediaUpload`, `SettingsVersion`, plus `ActorType.VENDOR` & `MediaPurpose.{VENDOR_KYC, SHOP_BRANDING}`).
- Preserves ALL legacy indexes (`sellers_one_active`, `dispatch_locations_one_active`, `fulfillments_order_id_key`) so existing builds stay 100% intact.

- [ ] **Step 1: Write failing integration test `tests/integration/phase2-m0-schema.test.ts`**

Using `tests/integration/harness.ts` (`resetDatabase`, `seedShop`, `ownerQuery`, `db()`), write assertions that:
1. After `seedShop()`, `Seller` #1 defaults (`type = 'FIRST_PARTY'`, `status = 'APPROVED'`, `isPaused = false`, `trustedAutoPublish = false`) and `SettingsVersion` Phase 2 safe defaults (`marketplaceEnabled = false`, `vendorSignupEnabled = false`, `defaultCommissionBps = 1000`, `extraStopDeliveryRwf = 1000`, `maxVendorsPerOrder = 4`, `vendorAcceptSlaMinutes = 30`, `trustedPayoutHoldHours = 48`, `newVendorPayoutHoldHours = 168`, `minPayoutRwf = 5000`, `sameDayCutoffKigali = "16:30"`, `shopClosingBufferMinutes = 60`) match spec values.
2. Under `db()` (`beautybox_runtime`), attempting to insert a `MediaUpload` row with BOTH `createdByStaffId` AND `sellerId` non-null, OR BOTH null, fails with Postgres `check_violation` (`23514`, **Review Focus #4**).
3. Inserting a `StepUpChallenge` succeeds under `beautybox_runtime`, while `DELETE` on `seller_memberships` / `seller_kyc_documents` / `step_up_challenges` / `vendor_notifications` is denied by Postgres `insufficient_privilege` (`42501`, `DR-009`).
4. Both `fulfillments_order_id_key` (`unique(order_id)`) AND `fulfillments_order_id_sequence_key` (`unique(order_id, sequence)`) exist simultaneously, and `orders.primary_seller_id` is populated when an order exists.

- [ ] **Step 2: Run integration test to verify failure**

Run: `npx vitest run --project integration tests/integration/phase2-m0-schema.test.ts`
Expected: FAIL because Phase 2 Prisma fields/models and migration do not exist yet.

- [ ] **Step 3: Update `prisma/schema.prisma` and create reviewed transactional migration**

1. Add to `prisma/schema.prisma` (strictly additive/nullable):
   - Add `VENDOR` to `ActorType`; add `VENDOR_KYC`, `SHOP_BRANDING` to `MediaPurpose`.
   - New enums: `SellerType` (`FIRST_PARTY`, `THIRD_PARTY`), `SellerStatus` (`DRAFT`, `PENDING_APPROVAL`, `APPROVED`, `REJECTED`, `SUSPENDED`, `CLOSED`), `SellerEntityType` (`REGISTERED_BUSINESS`, `INDIVIDUAL`), `SellerRole` (`OWNER`), `VendorMfaState` (`OPTIONAL`, `VERIFIED_REQUIRED`, `RECOVERY_PENDING`), `ProductModerationState` (`NOT_REQUIRED`, `PENDING_REVIEW`, `APPROVED`, `REJECTED`, `SUSPENDED`), `KycDocType` (`RDB_CERTIFICATE`, `TIN_CERTIFICATE`, `NATIONAL_ID`, `PASSPORT`), `KycDocStatus` (`QUARANTINED`, `REVIEW_READY`, `APPROVED`, `REJECTED`, `SUPERSEDED`, `PURGED`).
   - Expand `Seller` (additive columns matching Spec §4.3.A: `type @default(FIRST_PARTY)`, nullable `slug @unique`, `status @default(APPROVED)`, nullable `entityType`/`bio`/`neighborhood`/`logoStorageKey`/`bannerStorageKey`/`pauseReason`/`commissionBpsOverride`/`payoutMethod`/`payoutDestinationEncrypted`/`payoutDestinationMasked`/`payoutAccountHolderName`/`payoutAccountUpdatedAt`/`payoutDestinationVerifiedAt`/`businessTinEncrypted`/`contactPhoneEncrypted`/`contactPhoneMasked`/`contactEmail`/`agreementVersion`/`agreementAcceptedAt`/`agreementAcceptedByAuthUserId`/`reviewedByStaffId`/`reviewedAt`/`reviewNote`, `isPaused @default(false)`, `trustedAutoPublish @default(false)`, `payoutHoldActive @default(false)`, `payoutDestinationVersion Int @default(1)`, `shopRatingSum Int @default(0)`, `shopRatingCount Int @default(0)`, `version Int @default(1)`, `updatedAt DateTime @default(now()) @updatedAt`).
   - Expand `Product`: `moderationState ProductModerationState @default(NOT_REQUIRED)`, `moderationNote String?`, `moderatedByStaffId String?`, `moderatedAt DateTime?`, `productRatingSum Int @default(0)`, `productRatingCount Int @default(0)`, plus `@@index([sellerId, publishState, moderationState, updatedAt(sort: Desc), id])`.
   - Expand `MediaUpload`: make `createdByStaffId` nullable; add nullable `createdByAuthUserId String? @db.Uuid` and `sellerId String? @db.Uuid` (`@@index([sellerId])`).
   - Expand `Order`: add nullable `primarySellerId String? @map("primary_seller_id") @db.Uuid` (keep `Order.sellerId` non-null in M0; drop not-null only in M3b!).
   - Expand `Fulfillment`: add `sequence Int @default(1)`, nullable `deliveredConfirmedAt DateTime? @db.Timestamptz(3)`, keep `orderId @unique` in M0 AND add `@@unique([orderId, sequence])`!
   - Expand `SettingsVersion`: add non-nullable columns with M0 safe defaults: `marketplaceEnabled Boolean @default(false)`, `vendorSignupEnabled Boolean @default(false)`, `defaultCommissionBps Int @default(1000)`, `extraStopDeliveryRwf BigInt @default(1000)`, `maxVendorsPerOrder Int @default(4)`, `vendorAcceptSlaMinutes Int @default(30)`, `trustedPayoutHoldHours Int @default(48)`, `newVendorPayoutHoldHours Int @default(168)`, `minPayoutRwf BigInt @default(5000)`, `sameDayCutoffKigali String @default("16:30")`, `shopClosingBufferMinutes Int @default(60)`.
   - Add models: `SellerMembership`, `SellerKycDocument`, `StepUpChallenge` (mapped to `seller_memberships`, `seller_kyc_documents`, `step_up_challenges`), and `VendorNotification` (`vendor_notifications`).
2. Generate draft SQL with `npx prisma migrate dev --create-only --name phase2_m0_foundation` (NEVER `--skip-seed` against live), inspect every line, and append reviewed SQL invariants inside `prisma/migrations/20261215000000_phase2_m0_foundation/migration.sql` (ZERO `CONCURRENTLY`, ZERO `VACUUM`):
   - Backfill Seller #1 `slug = 'beautybox'` when null & count = 1 (`UPDATE commerce.sellers SET slug = 'beautybox', type = 'FIRST_PARTY', status = 'APPROVED' WHERE slug IS NULL AND id = (SELECT seller_id FROM commerce.dispatch_locations ORDER BY created_at ASC LIMIT 1)`), and backfill `orders.primary_seller_id = seller_id WHERE primary_seller_id IS NULL`.
   - Create per-seller `dispatch_locations_one_active_per_seller ON "commerce"."dispatch_locations" (seller_id) WHERE is_active` **WITHOUT dropping** `dispatch_locations_one_active` or `sellers_one_active`.
   - Create partial index `step_up_challenges_active_idx ON "commerce"."step_up_challenges" (actor_auth_user_id, action, expires_at) WHERE consumed_at IS NULL`.
   - Add SQL `CHECK` constraints: `media_uploads_exclusive_actor` (`(created_by_staff_id IS NOT NULL AND seller_id IS NULL) OR (created_by_staff_id IS NULL AND created_by_auth_user_id IS NOT NULL AND seller_id IS NOT NULL)`), `sellers_commission_range` (`commission_bps_override IS NULL OR commission_bps_override BETWEEN 0 AND 5000`), `sellers_rating_nonnegative`, `products_rating_nonnegative`, `settings_marketplace_bounds` (`default_commission_bps BETWEEN 0 AND 5000 AND extra_stop_delivery_rwf >= 0 AND max_vendors_per_order BETWEEN 1 AND 8 AND vendor_accept_sla_minutes BETWEEN 5 AND 240 AND trusted_payout_hold_hours BETWEEN 0 AND 720 AND new_vendor_payout_hold_hours BETWEEN trusted_payout_hold_hours AND 720 AND min_payout_rwf >= 1000 AND shop_closing_buffer_minutes BETWEEN 15 AND 240`).
   - Add `beautybox_runtime` least-privilege `DO $$` block granting `SELECT, INSERT, UPDATE` (no `DELETE`) on `seller_memberships`, `seller_kyc_documents`, `step_up_challenges`, `vendor_notifications` and keeping `ALTER DEFAULT PRIVILEGES` intact.
3. Apply locally (`npm run setup:local` or `npx prisma migrate deploy` + `npx prisma generate`).

- [ ] **Step 4: Run schema integration test & typegen to verify pass**

Run:
```powershell
npx prisma generate
npx vitest run --project integration tests/integration/phase2-m0-schema.test.ts
```
Expected: All assertions in `phase2-m0-schema.test.ts` PASS (incl. `MediaUpload` `CHECK` violation under `beautybox_runtime`).

- [ ] **Step 5: Commit**

```powershell
git add prisma/schema.prisma prisma/migrations/20261215000000_phase2_m0_foundation tests/integration/phase2-m0-schema.test.ts
git commit -m "db(expand): add M0 Phase 2 foundation tables, columns, and invariants (DR-037)"
```

---

### Task 4: Canonical `isSellerSellable()` Visibility Gate Across Storefront, Cart, Promotions & `/media/[...key]`

**Files:**
- Modify: `src/modules/inventory/eligibility.ts`
- Modify: `src/modules/catalog/catalog.ts`
- Modify: `src/modules/cart/basket.ts`
- Modify: `src/modules/catalog/offers.ts`
- Modify: `src/modules/catalog/bundles.ts`
- Modify: `src/modules/catalog/season-offers.ts`
- Modify: `src/modules/media/publication.ts`
- Modify: `src/modules/media/uploads.ts`
- Create: `tests/unit/seller-eligibility.test.ts`
- Create: `tests/integration/phase2-m0-visibility-isolation.test.ts`

**Interfaces:**
- Produces in `src/modules/inventory/eligibility.ts`:
  - `export type SellerVisibilitySubject = { type: SellerType; status: SellerStatus; isActive: boolean; isPaused: boolean };`
  - `export type MarketplaceVisibilitySettings = { marketplaceEnabled: boolean };`
  - `export function isSellerSellable(seller: SellerVisibilitySubject, settings: MarketplaceVisibilitySettings): boolean`
  - `export function isProductModerationVisible(state: ProductModerationState): boolean` (true iff `"NOT_REQUIRED"` or `"APPROVED"`)
  - `export function visibleProductCondition(alias: string, settings: MarketplaceVisibilitySettings): Prisma.Sql` (adds `AND ${p}.moderation_state IN ('NOT_REQUIRED', 'APPROVED') AND EXISTS (SELECT 1 FROM commerce.sellers s WHERE s.id = ${p}.seller_id AND ${sellableSellerCondition("s", settings)})`)

- [ ] **Step 1: Write failing unit & integration tests (`Review Focus #1`)**

- In `tests/unit/seller-eligibility.test.ts`: exhaustively test `isSellerSellable()` across all permutations of `FIRST_PARTY`/`THIRD_PARTY`, `status` (`DRAFT`, `PENDING_APPROVAL`, `APPROVED`, `REJECTED`, `SUSPENDED`, `CLOSED`), `isActive` (`true`/`false`), `isPaused` (`true`/`false`), and `marketplaceEnabled` (`true`/`false`), plus `isProductModerationVisible()` for every `ProductModerationState`.
- In `tests/integration/phase2-m0-visibility-isolation.test.ts`: seed `shop`, create a second `THIRD_PARTY` vendor via `ownerQuery` (`status = 'APPROVED'`, `isActive = true`, `isPaused = false`, own `DispatchLocation`, published `VERIFIED` product `third-party-cream` with counted lot and finalized `APPROVED` photo `storageKey`, plus a `PUBLISHED` `PENDING_REVIEW` 3P product):
  1. While `marketplaceEnabled = false`: `listProducts()`, `getProductBySlug("third-party-cream")`, `listCategories()`, `liveOffers()`, `liveBundles()`, `evaluateBasket()`, `wantsPublic` (`reconcilePublicCopy`), AND anonymous `GET /media/[...key]` (`src/app/media/[...key]/route.ts`) ALL hide/deny (`401` on `GET /media`, `false` on `wantsPublic`, `null` on `getProductBySlug`, `UNAVAILABLE` in `evaluateBasket`) the 3P item! Signed-in Staff (`OPERATIONS`) CAN still preview `/media/[...key]` with `Cache-Control: private, no-store`.
  2. When a test settings row enables `marketplaceEnabled = true` and `status = 'APPROVED'` (`moderationState = 'APPROVED'`): `getProductBySlug` sees it only when `seller.isPaused = false` & `status = 'APPROVED'`; flipping `isPaused = true` or `status = 'SUSPENDED'` hides it again from `/products/[slug]`, `/media/[...key]` (`401` anon), and `wantsPublic()`!

- [ ] **Step 2: Run unit and integration tests to verify failure**

Run:
```powershell
npx vitest run --project unit tests/unit/seller-eligibility.test.ts
npx vitest run --project integration tests/integration/phase2-m0-visibility-isolation.test.ts
```
Expected: FAIL (`isSellerSellable` not exported, 3P product leaks into public reads).

- [ ] **Step 3: Implement `isSellerSellable()` & wire every read/sync path**

1. Implement `isSellerSellable`, `isProductModerationVisible`, `sellableSellerCondition`, and updated `visibleProductCondition` in `src/modules/inventory/eligibility.ts`. Also tighten `sellableLotCondition` when multiple locations exist (`scope.locationId` filter stays compatible with Phase 1; optionally accept `sellerId` matching cleanly).
2. Update `src/modules/catalog/catalog.ts` (`listProducts`, `getProductBySlug`, `readShelfSnapshot`, `listCategories`) to load `settings` via `currentSettings(client)` and pass `settings` into `visibleProductCondition("p", settings)`.
3. Update `src/modules/cart/basket.ts` (`evaluateBasket`) to include `seller: true` on `product`, read `currentSettings(client)`, and require `isSellerSellable(product.seller, settings) && isProductModerationVisible(product.moderationState)` inside `visible`.
4. Update `src/modules/catalog/offers.ts` (`liveOffers`, `livePercentSql`) and `src/modules/catalog/bundles.ts` (`liveBundles`, `planBundles`) and `src/modules/catalog/season-offers.ts` (`planSeasonOffers`) to filter strictly by `isSellerSellable(product.seller, settings) && isProductModerationVisible(product.moderationState)`.
5. Update `src/modules/media/publication.ts` (`wantsPublic`) and `src/modules/media/uploads.ts` (`readProductMedia`) to read `currentSettings(db())` + `product.seller` + `product.publishState` + `product.moderationState`: only mark `approved: true` (for anonymous `/media/[...key]` reads and `wantsPublic`) when `record.reviewState === "APPROVED"`, `product.publishState !== "ARCHIVED"`, `isProductModerationVisible(product.moderationState)`, AND `isSellerSellable(product.seller, settings)`.

- [ ] **Step 4: Run unit, new visibility integration tests, and existing `media` / `catalog` / `basket` / `offers` tests**

Run:
```powershell
npx vitest run --project unit tests/unit/seller-eligibility.test.ts
npx vitest run --project integration tests/integration/phase2-m0-visibility-isolation.test.ts tests/integration/media.test.ts tests/integration/media-publication.test.ts tests/integration/offers.test.ts
```
Expected: All PASS cleanly.

- [ ] **Step 5: Commit**

```powershell
git add src/modules/inventory/eligibility.ts src/modules/catalog/catalog.ts src/modules/cart/basket.ts src/modules/catalog/offers.ts src/modules/catalog/bundles.ts src/modules/catalog/season-offers.ts src/modules/media/publication.ts src/modules/media/uploads.ts tests/unit/seller-eligibility.test.ts tests/integration/phase2-m0-visibility-isolation.test.ts
git commit -m "feat(catalog): enforce canonical isSellerSellable across storefront, promotions, CDN sync, and /media"
```

---

### Task 5: Composite `(orderId, sequence = 1)` Fulfillment Compatibility Refactor & Server `deliveredConfirmedAt`

**Files:**
- Create: `src/modules/fulfillment/primary.ts`
- Modify: `src/modules/fulfillment/commands.ts`
- Create: `tests/integration/phase2-m0-fulfillment-compat.test.ts`

**Interfaces:**
- Produces in `src/modules/fulfillment/primary.ts`:
  - `export const PRIMARY_FULFILLMENT_SEQUENCE = 1;`
  - `export async function findPrimaryFulfillment(tx: Tx, orderId: string): Promise<Fulfillment | null>`
  - `export async function ensurePrimaryFulfillment(tx: Tx, orderId: string): Promise<Fulfillment>`
  - `export async function updatePrimaryFulfillment(tx: Tx, orderId: string, data: Prisma.FulfillmentUpdateInput): Promise<Fulfillment>`
  - *(All three MUST address rows via `{ orderId_sequence: { orderId, sequence: PRIMARY_FULFILLMENT_SEQUENCE } }` — NEVER `{ orderId }`!)*

- [ ] **Step 1: Write failing integration test `tests/integration/phase2-m0-fulfillment-compat.test.ts` (`Review Focus #2`)**

1. Create a paid order via `seedShop()` + `pay()` + `settleAndDrain()`, and test full fulfillment progression (`START_PREPARATION` -> `ASSIGN_RIDER` -> `HAND_OVER` -> `CONFIRM_DELIVERY` with an explicit past `occurredAt` e.g. `-72 hours`). Assert `fulfillment.sequence === 1`, `fulfillment.deliveredAt` records `occurredAt`, AND **`fulfillment.deliveredConfirmedAt`** records trusted server `now()` (within 5s of `clock`, NOT the `-72 hours` backdated `occurredAt`!).
2. Verify in a second test using `transaction()` (with temporary constraint drop / `DROP INDEX commerce.fulfillments_order_id_key` rolled back via savepoint or fresh isolated test DB state reset cleanly afterward, OR verifying via `EXPLAIN` / SQL inspection + temporary drop & restore inside test helper using `ownerQuery`): run `START_PREPARATION`, `ASSIGN_RIDER`, `HAND_OVER`, `CONFIRM_DELIVERY` cleanly with **zero `42P10` Postgres errors** even without `fulfillments_order_id_key`! *(Restore the index in `finally` if dropped via `ownerQuery` so `resetDatabase` keeps schema identical for subsequent tests!)*

- [ ] **Step 2: Run integration test to verify failure**

Run: `npx vitest run --project integration tests/integration/phase2-m0-fulfillment-compat.test.ts`
Expected: FAIL (`deliveredConfirmedAt` not set; `tx.fulfillment.upsert({ where: { orderId } })` throws `42P10` when `fulfillments_order_id_key` is absent!).

- [ ] **Step 3: Implement `src/modules/fulfillment/primary.ts` & refactor `src/modules/fulfillment/commands.ts`**

1. Create `src/modules/fulfillment/primary.ts` exporting `PRIMARY_FULFILLMENT_SEQUENCE`, `findPrimaryFulfillment`, `ensurePrimaryFulfillment`, `updatePrimaryFulfillment` strictly keyed by `orderId_sequence: { orderId, sequence: PRIMARY_FULFILLMENT_SEQUENCE }`.
2. In `src/modules/fulfillment/commands.ts`: replace every `tx.fulfillment.{findUnique,upsert,update}` keyed on `{ orderId: order.id }` (lines 65, 151, 159, 165, 171, 193, 209, 218, 363) with calls to `primary.ts` (and `updateMany({ where: { orderId: order.id, sequence: PRIMARY_FULFILLMENT_SEQUENCE }, ... })` where appropriate), and inside `CONFIRM_DELIVERY` set `deliveredConfirmedAt: now()` alongside `deliveredAt: occurred(command.occurredAt)`. *(Keep order locking and state transitions unchanged; verify read-only `customer-views.ts`, `staff-views.ts`, and `overview.ts` `include: { fulfillment: true }` queries continue passing with `sequence = 1` rows prior to M3b's `Fulfillment[]` transition.)*

- [ ] **Step 4: Run fulfillment compatibility & staff order queue integration tests**

Run:
```powershell
npx vitest run --project integration tests/integration/phase2-m0-fulfillment-compat.test.ts tests/integration/staff-orders-queue.test.ts tests/integration/ops.test.ts
```
Expected: All PASS with zero `42P10` errors.

- [ ] **Step 5: Commit**

```powershell
git add src/modules/fulfillment/primary.ts src/modules/fulfillment/commands.ts tests/integration/phase2-m0-fulfillment-compat.test.ts
git commit -m "refactor(fulfillment): use composite (orderId, sequence=1) queries and record server deliveredConfirmedAt (DR-037)"
```

---

### Task 6: Staff RBAC Capabilities, Settings Preservation & `"Same-Day Delivery in Kigali"` Copy Alignment (`F2`)

**Files:**
- Modify: `src/modules/staff/capabilities.ts`
- Modify: `src/lib/delivery-promise.ts`
- Modify: `src/modules/dev/fixtures.ts`
- Create: `tests/unit/phase2-m0-capabilities-and-promise.test.ts`

**Interfaces:**
- Produces in `src/modules/staff/capabilities.ts` additional `Capability` union members: `"vendors.read"`, `"vendors.readKyc"`, `"vendors.approve"`, `"vendors.configureCommercial"`, `"catalog.moderate"`, `"payouts.read"`, `"payouts.execute"`, `"payouts.hold"`, `"reviews.moderate"`, `"neza.knowledgeWrite"`.
- Role matrix assignment:
  - `ADMIN`: all capabilities.
  - `OPERATIONS`: `"vendors.read"`, `"vendors.readKyc"`, `"vendors.approve"`, `"catalog.moderate"`, `"reviews.moderate"`, `"neza.knowledgeWrite"` (NO `vendors.configureCommercial`, NO `payouts.*`).
  - `FINANCE`: `"vendors.read"`, `"payouts.read"`, `"payouts.execute"`, `"payouts.hold"` (NO `vendors.readKyc`, NO `vendors.approve`, NO `vendors.configureCommercial`, NO `catalog.moderate`, NO `neza.knowledgeWrite`).
  - `SUPPORT`: `"vendors.read"`, `"reviews.moderate"` (NO `vendors.readKyc`, NO `vendors.approve`, NO `vendors.configureCommercial`, NO `payouts.*`).
- Produces in `src/lib/delivery-promise.ts`: `export const DEFAULT_KIGALI_DELIVERY_PROMISE = "Same-day delivery in Kigali";` (used by `seedBaseConfiguration({ kigaliDelivery: true })` in `src/modules/dev/fixtures.ts` and `scripts/seed-staging.ts`, while keeping `promiseSentence(null) === null`).

- [ ] **Step 1: Write failing unit test `tests/unit/phase2-m0-capabilities-and-promise.test.ts` (`Review Focus #5` + `F2` copy guard)**

Write tests asserting:
1. Exact capability matrix for `ADMIN`, `OPERATIONS`, `FINANCE`, `SUPPORT` (`FINANCE` cannot call `vendors.readKyc`; `OPERATIONS` cannot call `vendors.configureCommercial` or `payouts.execute`; `SUPPORT` cannot call `vendors.readKyc` or `payouts.read`).
2. `DEFAULT_KIGALI_DELIVERY_PROMISE` equals `"Same-day delivery in Kigali"`, `promiseSentence(DEFAULT_KIGALI_DELIVERY_PROMISE)` returns `"Same-day delivery in Kigali."`, and scanning all files under `src/content/` and `src/app/(shop)/` confirms zero hardcoded `"3 hours"` / `"3-hour"` / `"three hours"` strings exist.
3. Verify existing `SettingsVersion` admin update logic (`src/modules/settings/admin.ts`) retains new Phase 2 scalar fields via Prisma `...rest` spread without dropping `marketplaceEnabled` / `newVendorPayoutHoldHours` / `trustedPayoutHoldHours` (`src/modules/settings/admin.ts:467-491` structural/behavioral check).

- [ ] **Step 2: Run unit test to verify failure**

Run: `npx vitest run --project unit tests/unit/phase2-m0-capabilities-and-promise.test.ts`
Expected: FAIL (`vendors.*` capabilities and `DEFAULT_KIGALI_DELIVERY_PROMISE` not defined).

- [ ] **Step 3: Implement capabilities, `DEFAULT_KIGALI_DELIVERY_PROMISE`, and staging/dev fixture default**

- Add the 10 capabilities and exact `MATRIX` entries in `src/modules/staff/capabilities.ts`.
- Export `DEFAULT_KIGALI_DELIVERY_PROMISE = "Same-day delivery in Kigali"` in `src/lib/delivery-promise.ts`.
- In `src/modules/dev/fixtures.ts`, add optional `deliveryPromise?: string | null` to `seedBaseConfiguration`'s `opts` parameter type and default `deliveryPromise: opts.deliveryPromise === undefined ? (opts.kigaliDelivery ? DEFAULT_KIGALI_DELIVERY_PROMISE : null) : opts.deliveryPromise` (preserving `deliveryPromise: null` for local tests that don't set `kigaliDelivery`).

- [ ] **Step 4: Run unit & suppliers-settings integration tests**

Run:
```powershell
npx vitest run --project unit tests/unit/phase2-m0-capabilities-and-promise.test.ts tests/unit/delivery-promise.test.ts
npx vitest run --project integration tests/integration/suppliers-settings.test.ts tests/integration/staging-seed.test.ts
```
Expected: All PASS cleanly.

- [ ] **Step 5: Commit**

```powershell
git add src/modules/staff/capabilities.ts src/lib/delivery-promise.ts src/modules/dev/fixtures.ts tests/unit/phase2-m0-capabilities-and-promise.test.ts
git commit -m "feat(governance): add Phase 2 staff capabilities and same-day Kigali delivery promise default (F2)"
```

---

### Task 7: Full Milestone 0 Verification Suite & Live Docs Sync

**Files:**
- Modify: `docs/TEST-EVIDENCE.md`
- Modify: `docs/PROGRESS.md`
- Modify: `docs/RELEASE-CHECKLIST.md`

- [ ] **Step 1: Run the full repository verification gates**

Run sequentially in PowerShell:
```powershell
npm run verify
npm run test:integration
npm run audit:optional
npm run test:e2e
```
Expected: All unit tests, token/contract/image checks, `tsc --noEmit`, ESLint (`DR-039`), full real-PostgreSQL integration suite, and Playwright E2E suite (`0` console/CSP/axe errors) pass cleanly against the latest commit.

- [ ] **Step 2: Update `docs/TEST-EVIDENCE.md`, `docs/PROGRESS.md`, and `docs/RELEASE-CHECKLIST.md`**

- Append a dated M0 entry (`15 December 2026` or actual execution date) to `docs/TEST-EVIDENCE.md` recording source commit SHA, exact commands executed + pass counts, and **explicitly what was not run here** (hosted `PRODUCTION` migration, isolated `STAGING` Supabase/Vercel provisioning — operator/founder tasks).
- Update `docs/PROGRESS.md` current state & next actions: M0 code verified locally/CI, operator pre-flight tracks (`prod:migrate` dry-run & apply before merge to `main`, live `SettingsVersion.deliveryPromise` update to `"Same-day delivery in Kigali"`, provision isolated `STAGING` Supabase + `staging` Vercel project, begin RRA Seller Agreement & NCSA notice tracks).
- Mark `P2-G0` code items done in `docs/RELEASE-CHECKLIST.md` and record migration `20261215000000_phase2_m0_foundation` rollback-compatibility statement (`DR-037`: strictly additive/nullable `EXPAND`; prior build runs safely without changes).

- [ ] **Step 3: Commit docs update & verify branch readiness**

```powershell
git add docs/TEST-EVIDENCE.md docs/PROGRESS.md docs/RELEASE-CHECKLIST.md
git commit -m "docs: record Milestone 0 verification evidence and Phase 2 readiness"
git status --short
```
Expected: Clean working tree ready for draft PR into `main` -> pre-merge `npm run prod:migrate -- --apply --confirm PRODUCTION` -> CI green -> merge -> live `deliveryPromise` update via **Staff → Settings** -> then author `Milestone 1` plan!
