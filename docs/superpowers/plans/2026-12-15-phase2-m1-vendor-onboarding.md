# BeautyBOX Phase 2 — Milestone 1 (Vendor Onboarding, Auth, KYC & Staff Queue) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver end-to-end vendor onboarding (`/sell`), hardened multi-persona authentication (`STAFF` vs `VENDOR` isolation, JWT `amr` enforcement, Turnstile verification, session-bound Step-Up OTP, app-owned Vendor MFA), quarantined immutable KYC ingestion with isolated external PDF flattening and `KYC_PURGE`, `VENDOR_NOTIFICATION_SEND` transactional email delivery, Staff → Vendors review/suspension console (`MEDIA_PUBLIC_SYNC` handoff), mobile-native CSS baseline fixes, mandatory two-tenant IDOR tests, and full Playwright/axe/CSP verification while keeping `marketplaceEnabled = false`.

**Architecture:** All vendor routes operate strictly on `VendorContext` minted server-side from `SellerMembership` (`requireEligibleVendorContext()`), completely isolated from `StaffIdentity` (`StaffMember`). Vendor onboarding drafts and submissions write to existing M0 `commerce.sellers`, `commerce.seller_memberships`, `commerce.seller_kyc_documents`, and `commerce.dispatch_locations` inside `transaction()`, guarded by session-bound `StepUpChallenge` records and idempotency keys. KYC binaries enter a private `kyc-quarantine` store, pass sharp raster sanitization or an isolated HTTP `PdfFlattenerAdapter` (`<= 10` pages, `<= 15 s`), promote immutably (`upsert: false` / `wx`) into `kyc-reviewed` keyed by server UUID + SHA-256 digest, and purge via durable outbox `KYC_PURGE` jobs.

**Tech Stack:** Next.js 16.4.6, React 19.3.1, TypeScript 6.0.3, Prisma 7.10.1 (`@prisma/adapter-pg`), PostgreSQL 16 (local/CI) / Supabase PostgreSQL 17 (hosted), Supabase Auth (`@supabase/ssr`), Supabase Storage (`kyc-quarantine`, `kyc-reviewed`), `sharp` 0.35.5, Cloudflare Turnstile, Resend (`emailAdapter()`), Vitest 4.1.12, Playwright 1.64.1 + `@axe-core/playwright`.

**Spec:** [docs/superpowers/specs/2026-12-14-phase2-marketplace-design.md](../specs/2026-12-14-phase2-marketplace-design.md) (`Founder-approved 15 December 2026`) and [docs/PROGRESS.md](../../PROGRESS.md) (`M0 -> M1 Handoff`, lines 183–196).

---

## Global Constraints

- **Node & Tooling:** Node `>=22.12.0 <23`; Prisma `7.10.1`; local Postgres port `55346` (`npm run db:local`). Windows PowerShell syntax in examples (`;` never `&&`).
- **`CONTRACT #1` & Transactional Migration Safety (`hosted-migrate.ts`):** M1 migration `20261215120000_phase2_m1_vendor_onboarding` runs inside one Postgres transaction (`lock_timeout = '5s'`, `statement_timeout = '60s'`). It drops `sellers_one_active` and `dispatch_locations_one_active` (`CONTRACT #1`, keeping `dispatch_locations_one_active_per_seller`), adds enum values `'VENDOR_NOTIFICATION_SEND'` and `'KYC_PURGE'` to `commerce."JobType"`, and MUST NOT reference those new enum values in SQL DML/CHECK statements inside the same transaction (PostgreSQL `55P04` rule).
- **Feature Flags Default Off:** `marketplaceEnabled` MUST stay `false` by default in seed/production until M3b; `vendorSignupEnabled` starts `false` and toggles `/sell` pilot signup via Staff → Settings (`settings.write`). Never call hosted `PRODUCTION`/`STAGING` databases or external providers in tests.
- **Disjoint Personas & Tenant Isolation:** Staff emails/auth user IDs (`StaffMember`) and Vendor emails/auth user IDs (`SellerMembership`) MUST remain strictly disjoint in both grant/onboarding directions. Every `/api/v1/vendor/**` handler MUST call `requireEligibleVendorContext()` and derive `sellerId` solely from `ctx.sellerId`.
- **No In-Process PDF Parsing:** Never add `pdfjs-dist`, `pdf-parse`, `pdf-lib`, or similar parsers inside Next.js routes or workers. PDFs pass strictly through `PdfFlattenerAdapter` over HTTPS + HMAC/bearer secret (`timeoutMs: 15_000`, `maxPages: 10`).
- **Strict CSP (`DR-039`) & Tokens (`DR-070`):** Zero `'unsafe-inline'`, zero inline `style=""` attributes, zero `next/image`. Add Turnstile origins (`https://challenges.cloudflare.com`) to `script-src`, `frame-src`, and `connect-src` ONLY on `/sell*` and `/vendor*` routes so `/` and `/staff*` CSP policies remain unchanged.
- **Mobile-Native Baseline & Playwright Standards:** Apply `env(safe-area-inset-*)` unconditionally in `globals.css` (not gated behind `@media (display-mode: standalone)`), replace `100vh` with `100dvh` (`min-height: 100dvh`, `max-height: 100dvh`), remove `"Swipe sideways..."` pseudos, ensure `>= 44px` interactive controls and `>= 16px` inputs, resize KYC/branding images client-side sequentially 1-by-1 via Canvas, and write `.filter({ visible: true })` in all Playwright locators.
- **Governance Numbering & Dates:** Next free decision is `DR-154` (`DR-048`/`DR-049` reserved for PR #3); M1 API additions take contract change **`CC-49`** (`CC-23` reserved for PR #3; next free becomes `CC-50`). Always write absolute dates (e.g. `15 December 2026`).

---

## Review Focus

Every listed defect mode MUST be verified by explicit automated tests in its owning task:

1. **Cross-Tenant IDOR & Self-Approval Privilege Escalation (`Task 5`, `Task 7`):** Vendor B attempting to read/upload/finalize/delete/submit Vendor A's seller record, KYC document, or upload intent — via URL params, query strings, headers, or JSON body — MUST receive `403`/`404`, and vendor payloads supplying `status: "APPROVED"`, `commissionBpsOverride`, or `trustedAutoPublish` MUST be rejected (`422` `strictObject`).
2. **Non-Rolling-Back Step-Up OTP Attempt Persistence (`Task 3`):** 5 wrong OTP submissions on a `StepUpChallenge` MUST commit `attempts = 5` in DB across failures and reject the 6th guess even with the right OTP; cross-session, bumped `credentialEpoch`, mutated `boundPayloadHash`, mismatched `action`, or expired (`+601 s`) submissions MUST reject.
3. **Auth `amr`, Staff/Vendor Persona Overlap & Turnstile Binding (`Task 2`):** Staff routes MUST reject `aal2` tokens lacking `["password", "totp"]` in `amr`; Vendor routes MUST reject OAuth/anon tokens (`"password"` minimum, `"aal2"` + `"totp"` once `VERIFIED_REQUIRED`, blocked on `"RECOVERY_PENDING"`); `grantStaffMembership` and Vendor onboarding MUST mutually reject shared email or `authUserId`; `CloudflareTurnstileVerifier` MUST reject `hostname` or `action` mismatches.
4. **Quarantined Immutable KYC Pipeline & `KYC_PURGE` (`Task 4`):** SVG, HTML, polyglot `%PDF-`-inside-JPEG, corrupt magic bytes, and pixel bombs (`> 40,000,000` px) MUST reject without writing `kyc-reviewed`; `kyc-reviewed` writes MUST fail if key already exists (`upsert: false` / `wx`); staff KYC artifact downloads MUST gate on `vendors.readKyc` (`SUPPORT`/`FINANCE` receive `403`), send `X-Content-Type-Options: nosniff` + `Content-Security-Policy: sandbox; default-src 'none'`, and match stored `artifactDigestSha256`; `KYC_PURGE` MUST physically delete quarantined & reviewed files at `+30d` / `+90d` and set `status = "PURGED"`.
5. **`MEDIA_PUBLIC_SYNC` M0 Handoff, 96-Combo SQL/TS Visibility Parity & Mobile-Native Cleanliness (`Task 1`, `Task 6`, `Task 8`, `Task 9`):** All 96 `(type × status × isActive × isPaused × marketplaceEnabled)` seller states MUST match between `isSellerSellable()` and `sellableSellerCondition()` in PostgreSQL (`Task 1`); staff seller status/pause writes and `updateSettings` `marketplaceEnabled` flips MUST enqueue `MEDIA_PUBLIC_SYNC` (`Task 6`); `/sell`, `/vendor`, and `/staff/vendors` MUST render at `320px` and `360px` with zero horizontal overflow, zero CSP errors, zero axe critical/serious violations, and zero `"3 hours"` copy leaks (`Task 8`, `Task 9`).

---

## File Structure

| File | Responsibility | Task |
| --- | --- | --- |
| `prisma/schema.prisma`, `prisma/migrations/20261215120000_phase2_m1_vendor_onboarding/migration.sql` | `CONTRACT #1` drops (`sellers_one_active`, `dispatch_locations_one_active`), `JobType` (`VENDOR_NOTIFICATION_SEND`, `KYC_PURGE`), M1 onboarding/KYC columns, CHECKs, `REVOKE TRUNCATE` | 1 |
| `tests/integration/phase2-m0-schema.test.ts`, `tests/integration/phase2-m1-visibility-parity.test.ts` | Update index assertions post-`CONTRACT #1`; assert multi-seller writes & `dispatch_locations_one_active_per_seller`; exhaustively test 96-combo SQL/TS parity | 1 |
| `src/server/env.ts`, `src/adapters/registry.ts`, `src/adapters/auth/*`, `src/adapters/turnstile/*` | Turnstile verifier (`cloudflare`, `fake`), PDF flattener config/registry, Supabase Admin MFA adapter seam, `VerifiedAuthClaims` + `amrMethods` | 2, 4 |
| `src/modules/staff/identity.ts`, `src/modules/staff/members.ts`, `src/modules/vendors/identity.ts`, `src/server/http/vendor.ts`, `src/server/vendor-page.ts` | Staff `amr` (`password` + `totp`) enforcement, mutual Staff/Vendor email & `authUserId` exclusivity, `VendorContext` & `requireEligibleVendorContext()` | 2 |
| `src/proxy.ts`, `src/app/robots.ts`, `tests/unit/proxy-csp.test.ts`, `tests/unit/turnstile-and-auth-amr.test.ts` | Refresh auth cookies & CSP for `/vendor*`/`/sell*` with route-scoped Turnstile CSP; disallow `/vendor` in `robots.ts`; unit tests | 2 |
| `src/modules/vendors/step-up.ts`, `src/modules/vendors/mfa.ts`, `src/modules/vendors/notifications.ts`, `src/modules/jobs/worker.ts`, `src/server/http/rate-limit.ts` | Session-bound Step-Up OTP (`attempts <= 5`, 10-min TTL, HMAC), app-owned Vendor MFA transitions + Admin reset, `VENDOR_NOTIFICATION_SEND` worker, vendor rate limits | 3 |
| `tests/integration/phase2-m1-step-up-and-mfa.test.ts` | Integration tests for non-rolling-back OTP attempts, binding tamper checks, MFA recovery reset, and notification outbox states | 3 |
| `src/adapters/storage/kyc-types.ts`, `local-kyc.ts`, `supabase-kyc.ts`, `src/adapters/pdf/*`, `src/modules/vendors/kyc.ts`, `kyc-purge.ts` | `kyc-quarantine` / immutable `kyc-reviewed` adapters, sharp raster check, HTTP `PdfFlattenerAdapter`, SHA-256 verification, `KYC_PURGE` worker | 4 |
| `tests/integration/phase2-m1-kyc-pipeline.test.ts` | Real-Postgres & local-storage tests rejecting polyglot/SVG/pixel-bombs, testing PDF flattening, immutability, and `+30d`/`+90d` purge | 4 |
| `src/modules/vendors/onboarding.ts`, `src/server/http/vendor-schemas.ts`, `src/app/api/v1/vendor/**` | Vendor signup & onboarding draft/submit, TIN/phone/MoMo encryption, Kigali dispatch setup, shop branding upload, step-up & MFA routes | 5 |
| `scripts/contract/build-contract.mjs`, `docs/api/API-Contract-v1.2.openapi.json`, `docs/CONTRACT-CHANGES.md` | `CC-49` OpenAPI specification for M1 vendor + staff-vendor endpoints and settings (`vendorSignupEnabled`, `marketplaceEnabled`) | 5 |
| `src/modules/staff/vendors.ts`, `src/modules/settings/admin.ts`, `src/server/http/staff-schemas.ts`, `src/app/api/v1/staff/vendors/**` | Staff vendor queue/review/approve/reject/suspend/resume/KYC/commercial/MFA-reset APIs; `MEDIA_PUBLIC_SYNC` handoff on seller/flag writes | 6 |
| `tests/integration/phase2-m1-workflows.test.ts`, `tests/integration/phase2-m1-idor.test.ts` | Full onboarding-to-approval + suspension workflows, M0 `MEDIA_PUBLIC_SYNC` trigger assertions, and mandatory two-tenant IDOR denial suite | 6, 7 |
| `src/app/globals.css`, `src/components/staff/Staff.module.css`, `StaffShell.tsx`, `SettingsEditor.tsx` | Unconditional `env(safe-area-inset-*)`, `100dvh`, >= 44px controls, remove `"Swipe sideways..."`, Staff → Vendors nav, Settings switches | 8 |
| `src/lib/image-resize.ts`, `src/components/vendor/*`, `src/app/sell/**`, `src/app/vendor/**`, `src/app/staff/(workspace)/vendors/**` | 4-step progressive `/sell` wizard, Turnstile widget, 1-by-1 Canvas resizer, `/vendor` sign-in/MFA/kyc/settings pages, Staff Vendors UI | 8 |
| `tests/unit/phase2-m0-capabilities-and-promise.test.ts`, `tests/e2e/phase2-m1-onboarding.spec.ts`, `tests/e2e/csp.spec.ts`, `docs/*.md` | Expand copy guard, desktop + `360px`/`320px` + axe + CSP Playwright tests, release docs sync (`P2-G1`, `TEST-EVIDENCE`, `PROGRESS`, `DEPLOYMENT`) | 8, 9 |

---

### Task 1: `CONTRACT #1` Migration, M1 Schema Additions, DB Hardening & 96-Combo Visibility Parity

**Files:**
- Modify: `prisma/schema.prisma`
- Create: `prisma/migrations/20261215120000_phase2_m1_vendor_onboarding/migration.sql`
- Modify: `tests/integration/phase2-m0-schema.test.ts`
- Create: `tests/integration/phase2-m1-visibility-parity.test.ts`

**Interfaces:**
- Consumes: M0 `commerce.sellers`, `commerce.dispatch_locations`, `commerce.settings_versions`, `commerce.seller_kyc_documents`, `commerce."JobType"`, `isSellerSellable()` & `sellableSellerCondition()` & `isPublicProduct()` & `visibleProductCondition()` from [src/modules/inventory/eligibility.ts](../../../src/modules/inventory/eligibility.ts).
- Produces: Multi-seller capable `commerce.sellers` and `commerce.dispatch_locations` (`CONTRACT #1` indexes dropped, `dispatch_locations_one_active_per_seller` retained), `JobType` enum values `VENDOR_NOTIFICATION_SEND` and `KYC_PURGE`, `Seller.onboardingStep` / `resubmitCount` / `lastSubmittedAt` / `draftDispatch`, `SellerKycDocument.artifactPages`, strict regex CHECKs, and `REVOKE TRUNCATE` on M0/M1 tables.

- [ ] **Step 1: Write failing schema and 96-combo visibility parity tests**

Modify `tests/integration/phase2-m0-schema.test.ts` to expect `sellers_one_active` and `dispatch_locations_one_active` are **dropped**, assert `dispatch_locations_one_active_per_seller` still prevents two active dispatch locations for the same seller while allowing two active `Seller` rows each with one active `DispatchLocation`, and verify `Seller.onboardingStep`, `resubmitCount`, `SellerKycDocument.artifactPages`, `sellers_slug_format`, `settings_same_day_cutoff_format`, `vendor_notifications` CHECKs, and `beautybox_runtime` `TRUNCATE` denial.
Create `tests/integration/phase2-m1-visibility-parity.test.ts` to materialize all **96** `(SellerType[2] × SellerStatus[6] × isActive[2] × isPaused[2] × marketplaceEnabled[2])` combinations and compare `isSellerSellable()` directly against `sellableSellerCondition()` executed against PostgreSQL, plus cross-check `isPublicProduct()` against `visibleProductCondition()` across all `ProductModerationState[5] × PublishState[3]` variants.

- [ ] **Step 2: Run the schema test to verify expected failure**

Run:
```powershell
npm run test:integration -- tests/integration/phase2-m0-schema.test.ts tests/integration/phase2-m1-visibility-parity.test.ts
```
Expected: `phase2-m0-schema.test.ts` fails because `sellers_one_active` and `dispatch_locations_one_active` still exist and M1 columns/constraints are missing (`phase2-m1-visibility-parity.test.ts` passes or validates against current baseline).

- [ ] **Step 3: Update `prisma/schema.prisma` and author `20261215120000_phase2_m1_vendor_onboarding/migration.sql`**

1. In `prisma/schema.prisma`:
   - Add `VENDOR_NOTIFICATION_SEND` and `KYC_PURGE` to `enum JobType`.
   - Add to `model Seller`: `onboardingStep Int @default(1) @map("onboarding_step")`, `resubmitCount Int @default(0) @map("resubmit_count")`, `lastSubmittedAt DateTime? @map("last_submitted_at") @db.Timestamptz(3)`, `draftDispatch Json? @map("draft_dispatch")`.
   - Add to `model SellerKycDocument`: `artifactPages Int? @map("artifact_pages")`.
2. In `prisma/migrations/20261215120000_phase2_m1_vendor_onboarding/migration.sql` (single-transaction compatible):
   - `ALTER TYPE "commerce"."JobType" ADD VALUE IF NOT EXISTS 'VENDOR_NOTIFICATION_SEND';`
   - `ALTER TYPE "commerce"."JobType" ADD VALUE IF NOT EXISTS 'KYC_PURGE';`
   - `DROP INDEX IF EXISTS "commerce"."sellers_one_active";`
   - `DROP INDEX IF EXISTS "commerce"."dispatch_locations_one_active";`
   - `ALTER TABLE "commerce"."sellers" ADD COLUMN "onboarding_step" INTEGER NOT NULL DEFAULT 1, ADD COLUMN "resubmit_count" INTEGER NOT NULL DEFAULT 0, ADD COLUMN "last_submitted_at" TIMESTAMPTZ(3), ADD COLUMN "draft_dispatch" JSONB;`
   - `ALTER TABLE "commerce"."seller_kyc_documents" ADD COLUMN "artifact_pages" INTEGER;`
   - Add CHECK constraints: `sellers_slug_format`, `sellers_onboarding_step` (`BETWEEN 1 AND 4`), `sellers_resubmit_nonnegative` (`>= 0`), `settings_same_day_cutoff_format`, `vendor_notifications_state_check`, `vendor_notifications_channel_check`, `seller_kyc_documents_pages` (`artifact_pages IS NULL OR artifact_pages BETWEEN 1 AND 10`).
   - Inside `IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'beautybox_runtime')`, execute `REVOKE TRUNCATE ON commerce.sellers, commerce.dispatch_locations, commerce.seller_memberships, commerce.seller_kyc_documents, commerce.step_up_challenges, commerce.vendor_notifications FROM beautybox_runtime;`
3. Regenerate Prisma client and deploy locally:
   ```powershell
   npx prisma validate; npm run db:generate; npm run db:migrate
   ```

- [ ] **Step 4: Run schema and visibility parity integration tests**

Run:
```powershell
npm run test:integration -- tests/integration/phase2-m0-schema.test.ts tests/integration/phase2-m1-visibility-parity.test.ts
```
Expected: All assertions pass (96/96 seller visibility combinations + product visibility combinations identical between TS and SQL; multi-seller active rows allowed; per-seller active dispatch index intact).

- [ ] **Step 5: Commit Task 1**

```powershell
git add prisma/schema.prisma prisma/migrations/20261215120000_phase2_m1_vendor_onboarding tests/integration/phase2-m0-schema.test.ts tests/integration/phase2-m1-visibility-parity.test.ts
git commit -m "db(phase2-m1): contract #1 drop single-seller indexes and add M1 schema hardening"
```

---

### Task 2: Multi-Persona Auth (`amr`), Staff/Vendor Mutual Isolation, `VendorContext`, Turnstile & `proxy.ts` Boundaries

**Files:**
- Modify: `src/server/env.ts`
- Modify: `src/adapters/auth/types.ts`, `src/adapters/auth/supabase.ts`, `src/adapters/auth/test.ts`
- Create: `src/adapters/turnstile/types.ts`, `src/adapters/turnstile/cloudflare.ts`, `src/adapters/turnstile/fake.ts`
- Modify: `src/adapters/registry.ts`
- Modify: `src/modules/staff/identity.ts`, `src/modules/staff/members.ts`
- Create: `src/modules/vendors/identity.ts`, `src/server/http/vendor.ts`, `src/server/vendor-page.ts`
- Modify: `src/proxy.ts`, `src/app/robots.ts`
- Modify: `tests/unit/proxy-csp.test.ts`
- Create: `tests/unit/turnstile-and-auth-amr.test.ts`

**Interfaces:**
- Consumes: `serverEnv()`, `createSupabaseServerClient` / `getClaims()`, `rateLimit()`, `sha256Hex()`, `db().staffMember`, `db().sellerMembership`.
- Produces:
  - `VerifiedStaffClaims` (adds `readonly amrMethods: readonly string[]` extracted from Supabase JWT `claims.amr` entries `{ method: string }` or test header `uuid:aal:amrCsv`).
  - `VendorContext`: `{ authUserId, email, membershipId, sellerId, role, mfaState, sellerStatus, sellerSlug, sessionId, credentialEpoch, aal, amrMethods, ipHash, userAgentHash }`.
  - `requireEligibleVendorContext(auth, opts?: { allowDraft?: boolean; allowPending?: boolean; ip?: string; userAgent?: string }): Promise<VendorContext>` & `vendorFrom(request, requestId)`.
  - `TurnstileVerifier.verify({ token, expectedAction, remoteIp })` enforcing `success === true`, `hostname === new URL(APP_ORIGIN).hostname`, `action === expectedAction`.

- [ ] **Step 1: Write failing unit tests for `amr`, persona mutual exclusion, Turnstile, and `proxy.ts` CSP**

Update `tests/unit/proxy-csp.test.ts` to keep `/` and `/staff/*` expectations identical while asserting `/sell`, `/sell/onboarding`, and `/vendor/sign-in` include `https://challenges.cloudflare.com` in `script-src`, `frame-src`, and `connect-src`, and Supabase SSR origin in `connect-src` when `NEXT_PUBLIC_SUPABASE_URL` is configured.
Create `tests/unit/turnstile-and-auth-amr.test.ts` verifying:
1. `requireStaff()` accepts `aal2` + `["password", "totp"]` and rejects `aal1` or `aal2` with `["recovery"]` or `["oauth"]` `amr`.
2. `resolveVendor()` / `requireEligibleVendorContext()` rejects `"oauth"` `amr`, allows `"OPTIONAL"` + `["password"]`, rejects `"VERIFIED_REQUIRED"` without `aal2` + `"totp"`, rejects `"RECOVERY_PENDING"`, and rejects when an active `StaffMember` shares `authUserId` or lowercase `email`.
3. `grantStaffMembership()` throws `ACTION_NOT_ALLOWED` / `VALIDATION_ERROR` if `email` or `authUserId` already exists in `SellerMembership`.
4. `CloudflareTurnstileVerifier` (with mocked `fetch`) rejects `hostname` mismatch (`evil.example` vs `shop.example`), rejects `action` mismatch (`login` vs `vendor_signup`), and accepts exact match.

- [ ] **Step 2: Run unit tests to verify expected failure**

Run:
```powershell
npm run test:unit -- tests/unit/proxy-csp.test.ts tests/unit/turnstile-and-auth-amr.test.ts
```
Expected: Failures due to missing `amrMethods`, missing `VendorContext` & Turnstile adapter, missing `proxy.ts` `/sell`+`/vendor` rules, and missing mutual Staff/Vendor email guard.

- [ ] **Step 3: Implement auth `amr`, Staff/Vendor mutual guard, `VendorContext`, Turnstile adapter & `proxy.ts`**

1. Extend `src/server/env.ts` with optional `TURNSTILE_PROVIDER` (`z.enum(["fake", "cloudflare"]).default("fake")`), `TURNSTILE_SECRET_KEY`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY` (validating secret+siteKey present whenever `TURNSTILE_PROVIDER === "cloudflare"`).
2. Update `src/adapters/auth/types.ts`, `supabase.ts`, and `test.ts`: extract normalized lowercase `amrMethods` from JWT `claims.amr` in `SupabaseStaffVerifier` (shared claim extractor for both Staff and Vendor verifiers) and parse optional 3rd segment `uuid:aal:method1,method2` in `TestStaffVerifier` (defaulting `aal2` -> `["password", "totp"]`, `aal1` -> `["password"]`).
3. Update `src/modules/staff/identity.ts`: require `claims.aal === "aal2" && claims.amrMethods.includes("password") && claims.amrMethods.includes("totp")` for `OK`. Update `src/modules/staff/members.ts`: before creating/updating a `StaffMember`, fail cleanly if any `SellerMembership` matches `authUserId` or case-insensitive `email`.
4. Implement `src/adapters/turnstile/*` and wire `turnstileAdapter()` into `src/adapters/registry.ts` (blocking `"fake"` at runtime if `APP_ENV === "production"` unless test overrides explicitly set).
5. Implement `src/modules/vendors/identity.ts`, `src/server/http/vendor.ts`, and `src/server/vendor-page.ts`: enforce `"password"` minimum in `amrMethods`, require `"aal2"` + `"totp"` when `mfaState === "VERIFIED_REQUIRED"`, return `"MFA_REQUIRED"` when `mfaState === "RECOVERY_PENDING"`, check Staff overlap by `authUserId` OR email, hash client IP + UA with `TOKEN_HASH_SECRET` / `sha256Hex`, and export `requireEligibleVendorContext()` + `vendorFrom()`.
6. Update `src/proxy.ts` (`authSurface` includes `/vendor` & `/sell`; `turnstileSurface` `/sell` & `/vendor` gets `https://challenges.cloudflare.com` in `script-src`, `frame-src`, `connect-src`) and `src/app/robots.ts` (`disallow: ["/staff", "/vendor", "/api/"]`).

- [ ] **Step 4: Run unit tests + existing CSP tests**

Run:
```powershell
npm run test:unit -- tests/unit/proxy-csp.test.ts tests/unit/turnstile-and-auth-amr.test.ts
npm run typecheck
```
Expected: All unit tests and `typecheck` pass with zero regressions on existing staff/shop CSP assertions.

- [ ] **Step 5: Commit Task 2**

```powershell
git add src/server/env.ts src/adapters/auth src/adapters/turnstile src/adapters/registry.ts src/modules/staff/identity.ts src/modules/staff/members.ts src/modules/vendors/identity.ts src/server/http/vendor.ts src/server/vendor-page.ts src/proxy.ts src/app/robots.ts tests/unit/proxy-csp.test.ts tests/unit/turnstile-and-auth-amr.test.ts
git commit -m "feat(phase2-m1): enforce strict amr, mutual staff/vendor isolation, VendorContext and Turnstile"
```

---

### Task 3: Session-Bound Step-Up OTP, App-Owned Vendor MFA & `VENDOR_NOTIFICATION_SEND` Worker

**Files:**
- Create: `src/adapters/auth/admin.ts` (injectable Supabase Auth Admin user/factor/session seam + fake)
- Modify: `src/adapters/registry.ts`, `src/server/http/rate-limit.ts`
- Create: `src/modules/vendors/step-up.ts`
- Create: `src/modules/vendors/mfa.ts`
- Create: `src/modules/vendors/notifications.ts`
- Modify: `src/modules/jobs/worker.ts`
- Create: `tests/integration/phase2-m1-step-up-and-mfa.test.ts`

**Interfaces:**
- Consumes: `VendorContext`, `StaffIdentity`, `transaction()`, `db()`, `newOpaqueToken()`, `hashToken()`, `sha256Hex()`, `constantTimeEqual()`, `canonicalJson()`, `encryptField()`, `decryptField()`, `emailAdapter()`, `enqueueJob()`, `audit()`, `rateLimit()`.
- Produces:
  - `LIMITS` additions in `src/server/http/rate-limit.ts` (`vendorSignup`, `vendorStepUpIssue`, `vendorStepUpVerify`, `vendorKycUpload`).
  - `AuthAdminAdapter`: `createVendorUser({ email, password })` & `revokeUserMfaAndSessions(authUserId)` in `src/adapters/auth/admin.ts`.
  - `issueStepUpChallenge(ctx, input)` & `verifyAndConsumeStepUpChallenge(tx, ctx, input)` & `getActiveStepUpChallenge(ctx, challengeId)`.
  - `markVendorMfaVerified(ctx, requestId)` & `resetVendorMfaByAdmin(staff, sellerId, input)` (requires `"staff.manage"`).
  - `enqueueVendorNotification(tx, input)` & `handleVendorNotificationSend(job)` registered under `HANDLERS.VENDOR_NOTIFICATION_SEND` in `src/modules/jobs/worker.ts`.

- [ ] **Step 1: Write failing integration tests for Step-Up OTP, MFA state transitions & vendor notifications**

Create `tests/integration/phase2-m1-step-up-and-mfa.test.ts` covering:
1. Issuing an OTP binds `actorAuthUserId`, `sessionId`, `credentialEpoch`, `sellerId`, `action`, `resourceId`, `expectedVersion`, `boundPayloadHash` and enqueues `VENDOR_NOTIFICATION_SEND`.
2. **Review Focus #2:** Submitting 5 wrong OTP guesses inside service calls persists `attempts = 5` in DB across failures and rejects the 6th guess (even with the true code!); differing `sessionId`, modified `boundPayloadHash`, different `action`, bumped `credentialEpoch`, or `+601 s` expired TTL all fail closed.
3. Valid OTP marks `consumedAt`, prevents replay, and executes cleanly.
4. Vendor TOTP enrollment sets `mfaState = "VERIFIED_REQUIRED"`; `ADMIN` MFA reset (`staff.manage`) calls `authAdminAdapter().revokeMfaAndSessions()`, moves `mfaState -> "RECOVERY_PENDING"`, increments `credentialEpoch`, invalidates open `StepUpChallenge`s from the old epoch, writes `audit`, and enqueues `VENDOR_NOTIFICATION_SEND`; non-`ADMIN` staff calls reject (`403`).
5. `handleVendorNotificationSend` claims `QUEUED -> SENDING` before `emailAdapter()`, marks `SENT` & scrubs encrypted temporary OTP on `ACCEPTED`, retries with backoff on `FAILED`, and freezes at `UNKNOWN` (`NEEDS_REVIEW`) without resending on `UNKNOWN`.

- [ ] **Step 2: Run integration test to verify expected failure**

Run:
```powershell
npm run test:integration -- tests/integration/phase2-m1-step-up-and-mfa.test.ts
```
Expected: Fails because modules and handlers do not exist yet.

- [ ] **Step 3: Implement Step-Up OTP, Vendor MFA state machine, AuthAdminAdapter & `VENDOR_NOTIFICATION_SEND`**

1. Build `src/adapters/auth/admin.ts` (`AuthAdminAdapter`: `createVendorUser` + `revokeUserMfaAndSessions` using `@supabase/supabase-js` admin API in production/staging and deterministic in-memory store in test) and register `authAdminAdapter()` in `src/adapters/registry.ts`.
2. Add `vendorSignup`, `vendorStepUpIssue`, `vendorStepUpVerify`, and `vendorKycUpload` buckets to `LIMITS` in `src/server/http/rate-limit.ts`.
3. Build `src/modules/vendors/step-up.ts`:
   - Resend cooldown (`60 s`) + per-vendor rate limit check.
   - Generate 6-digit numeric OTP via `node:crypto` `randomInt(0, 1_000_000)`.
   - Compute `codeMac = hashToken(\`\${challengeId}:\${otp}:\${ctx.sessionId}:\${ctx.credentialEpoch}\`)` and `boundPayloadHash = sha256Hex(canonicalJson(input.payload))`.
   - Store encrypted temporary OTP inside `VendorNotification.payload` using `encryptField()` so plaintext OTP never rests unencrypted in JSONB or logs, and enqueue `VENDOR_NOTIFICATION_SEND` in the same tx.
   - **Critical Verification Flow:** First validate `attempts < 5` + bindings inside an atomic standalone `db().$queryRaw` `UPDATE commerce.step_up_challenges SET attempts = attempts + 1 WHERE ... AND attempts < 5 AND consumed_at IS NULL AND expires_at > now() RETURNING id, code_mac, attempts`. Compare MAC in constant time; if mismatch, `throw new DomainError("UNAUTHORIZED", "...")` (attempt increment stays committed!). If matched, caller passes `challengeId` into its business `transaction(tx)` which executes `UPDATE commerce.step_up_challenges SET consumed_at = now() WHERE id = ... AND consumed_at IS NULL AND bound_payload_hash = ...`!
3. Build `src/modules/vendors/mfa.ts` (`markVendorMfaVerified`, `resetVendorMfaByAdmin`).
4. Build `src/modules/vendors/notifications.ts` (email templates for `VENDOR_STEP_UP_OTP`, `VENDOR_ONBOARDING_SUBMITTED`, `VENDOR_APPROVED`, `VENDOR_REJECTED`, `VENDOR_SUSPENDED`, `VENDOR_RESUMED`, `VENDOR_MFA_RESET`) and `handleVendorNotificationSend`; register `VENDOR_NOTIFICATION_SEND: handleVendorNotificationSend` in `src/modules/jobs/worker.ts`.

- [ ] **Step 4: Run integration test**

Run:
```powershell
npm run test:integration -- tests/integration/phase2-m1-step-up-and-mfa.test.ts
```
Expected: All Step-Up OTP, non-rolling-back attempts, binding checks, MFA reset, and worker notification outcome tests pass.

- [ ] **Step 5: Commit Task 3**

```powershell
git add src/adapters/auth/admin.ts src/adapters/registry.ts src/modules/vendors/step-up.ts src/modules/vendors/mfa.ts src/modules/vendors/notifications.ts src/modules/jobs/worker.ts tests/integration/phase2-m1-step-up-and-mfa.test.ts
git commit -m "feat(phase2-m1): add session-bound Step-Up OTP, vendor MFA state machine and VENDOR_NOTIFICATION_SEND worker"
```

---

### Task 4: Quarantined Immutable KYC Storage Pipeline, Isolated `PdfFlattenerAdapter` & `KYC_PURGE`

**Files:**
- Modify: `src/server/env.ts`, `src/adapters/registry.ts`
- Create: `src/adapters/storage/kyc-types.ts`, `src/adapters/storage/local-kyc.ts`, `src/adapters/storage/supabase-kyc.ts`
- Create: `src/adapters/pdf/types.ts`, `src/adapters/pdf/http.ts`, `src/adapters/pdf/fake.ts`
- Create: `src/modules/vendors/kyc.ts`, `src/modules/vendors/kyc-purge.ts`
- Modify: `src/modules/jobs/worker.ts`
- Create: `tests/integration/phase2-m1-kyc-pipeline.test.ts`

**Interfaces:**
- Consumes: `sharp`, `sha256Hex()`, `serverEnv()`, `enqueueJob()`, `audit()`, `VendorContext`, `StaffIdentity`.
- Produces:
  - `KycStorage` interface: `quarantineUploadTarget(quarantineKey)`, `putQuarantine(key, bytes, contentType)`, `readQuarantine(key)`, `deleteQuarantine(key)`, `putReviewedImmutable(key, bytes, contentType)` (MUST use `upsert: false` / `{ flag: "wx" }`), `readReviewed(key)`, `deleteReviewed(key)`.
  - `PdfFlattenerAdapter`: `flattenPdf(input: { pdfBytes: Buffer; maxPages: number; maxPixelsPerPage: number; timeoutMs: number })`.
  - KYC pipeline functions: `createKycUploadIntent(ctx, input, idempotencyKey, requestId)`, `uploadLocalKycQuarantine(ctx, docId, bytes, contentType)`, `finalizeKycDocument(ctx, docId, requestId)`, `readReviewedKycArtifact(staff, sellerId, docId, page)`, `enqueueKycPurge(tx, input)`, `handleKycPurge(job)` registered under `HANDLERS.KYC_PURGE`.

- [ ] **Step 1: Write failing integration tests for KYC ingestion, PDF flattening, immutability & purge**

Create `tests/integration/phase2-m1-kyc-pipeline.test.ts` covering (**Review Focus #4**):
1. Upload intent validates allowed `KycDocType` (`RDB_CERTIFICATE | TIN_CERTIFICATE | NATIONAL_ID | PASSPORT`), `mimeType` (`image/jpeg | image/png | image/webp | application/pdf`), and `sizeBytes <= 10 MB`; creates `QUARANTINED` row with server-generated key.
2. Finalize rejects `<svg`, `<html>`, corrupt JPEG magic bytes, polyglot `%PDF-` appended or embedded in image bytes, image dimensions exceeding `MAX_PIXELS = 40_000_000`, and empty files — leaving `kyc-reviewed` empty and marking failure/rejection.
3. Valid JPEG/PNG/WebP re-encodes via `sharp` into stripped PNG/WebP, computes canonical `artifactDigestSha256`, writes immutably (`putReviewedImmutable`), deletes quarantine file, sets `status = "REVIEW_READY"` (`artifactPages = 1`), and supersedes any previous `REVIEW_READY` document of the same `docType` (scheduling `KYC_PURGE` for `+30 days`).
4. Valid PDF passes `%PDF-` check, invokes `pdfFlattenerAdapter()`, stores each sanitized flattened PNG page `1..N` (`maxPages <= 10`) immutably in `kyc-reviewed`, rejects flattener errors (`TOO_MANY_PAGES`, `ENCRYPTED_PDF`, `INVALID_PDF`, `TIMEOUT`), verifies `artifactDigestSha256` on read, and asserts `putReviewedImmutable` fails on overwrite (`upsert: false` / `EEXIST`).
5. `readReviewedKycArtifact()` denies `SUPPORT`/`FINANCE` (`403` missing `vendors.readKyc`), serves `ADMIN`/`OPERATIONS` verified bytes matching digest.
6. Advancing clock `+30 days + 1s` (`SUPERSEDED`/`REJECTED`) and `+90 days + 1s` (`CLOSED` seller) and executing `runDueJobs()` deletes all `kyc-reviewed` page files and sets `status = "PURGED"`, `purgedAt = now()`.

- [ ] **Step 2: Run integration test to verify expected failure**

Run:
```powershell
npm run test:integration -- tests/integration/phase2-m1-kyc-pipeline.test.ts
```
Expected: Fails because KYC adapters, flattener, pipeline, and purge handler do not exist yet.

- [ ] **Step 3: Implement `KycStorage`, `PdfFlattenerAdapter`, `kyc.ts` & `kyc-purge.ts`**

1. Add optional env vars in `src/server/env.ts`: `SUPABASE_KYC_QUARANTINE_BUCKET` (default `"kyc-quarantine"`), `SUPABASE_KYC_REVIEWED_BUCKET` (default `"kyc-reviewed"`), `PDF_FLATTENER_PROVIDER` (`"fake" | "http"` default `"fake"`), `PDF_FLATTENER_URL`, `PDF_FLATTENER_SECRET` (required together when `PDF_FLATTENER_PROVIDER === "http"`).
2. Implement `src/adapters/storage/kyc-types.ts`, `local-kyc.ts` (under `.local/media/<APP_ENV>/kyc` with `wx` flag on reviewed writes), and `supabase-kyc.ts` (separate buckets, `upsert: false` on `putReviewedImmutable`); export `kycStorage()` from `src/adapters/registry.ts`.
3. Implement `src/adapters/pdf/types.ts`, `http.ts` (`fetch` with `AbortSignal.timeout(timeoutMs)`, bearer/HMAC header, strict JSON `{ pages: string[] /* base64 PNG */ }` bounded to `maxPages = 10` and `<= 10 MB` per page), and `fake.ts`; export `pdfFlattenerAdapter()` from `src/adapters/registry.ts`.
4. Implement `src/modules/vendors/kyc.ts`:
   - Enforce per-mime magic byte sniff (never trust client extension/header), reject SVG/HTML/script signatures and `%PDF-` magic inside non-PDF uploads, normalize images cleanly through `sharp` (`MIN_EDGE = 300`, `MAX_EDGE = 10_000`, `MAX_PIXELS = 40_000_000`), flatten PDFs via `pdfFlattenerAdapter()` (`maxPages = 10`, `timeoutMs = 15_000`) then re-encode each returned page via `sharp().png()` to guarantee clean raster output with zero metadata.
   - Store sanitized pages immutably (`reviewed/${sellerId}/${docId}/p${i}.png` for `1..N`), hash ordered page digests into `artifactDigestSha256`, delete quarantine object, update document `status = "REVIEW_READY"`, supersede older non-terminal doc of same `docType` + enqueue `KYC_PURGE` (`dueAt = +30 days`), and on read re-hash bytes against `artifactDigestSha256` before returning.
5. Implement `src/modules/vendors/kyc-purge.ts` and wire `KYC_PURGE: handleKycPurge` into `src/modules/jobs/worker.ts`.

- [ ] **Step 4: Run KYC integration tests**

Run:
```powershell
npm run test:integration -- tests/integration/phase2-m1-kyc-pipeline.test.ts
```
Expected: All KYC validation, flattening, immutability, RBAC gating, and `+30d`/`+90d` purge tests pass.

- [ ] **Step 5: Commit Task 4**

```powershell
git add src/server/env.ts src/adapters/registry.ts src/adapters/storage/kyc-types.ts src/adapters/storage/local-kyc.ts src/adapters/storage/supabase-kyc.ts src/adapters/pdf src/modules/vendors/kyc.ts src/modules/vendors/kyc-purge.ts src/modules/jobs/worker.ts tests/integration/phase2-m1-kyc-pipeline.test.ts
git commit -m "feat(phase2-m1): add quarantined immutable KYC storage, isolated PDF flattener and KYC_PURGE worker"
```

---

### Task 5: Vendor Onboarding Domain, Auth/Onboarding/KYC/Step-Up APIs & `CC-49` OpenAPI Contract

**Files:**
- Create: `src/modules/vendors/onboarding.ts`, `src/server/http/vendor-schemas.ts`
- Create: `src/app/api/v1/vendor/signup/route.ts` (`POST` Turnstile + `vendorSignupEnabled` gated registration)
- Create: `src/app/api/v1/vendor/onboarding/route.ts` (`GET`, `PUT`)
- Create: `src/app/api/v1/vendor/onboarding/submit/route.ts` (`POST`)
- Create: `src/app/api/v1/vendor/media/upload-intents/route.ts` (`POST`), `src/app/api/v1/vendor/media/[uploadId]/content/route.ts` (`PUT`), `src/app/api/v1/vendor/media/[uploadId]/finalize/route.ts` (`POST`) (for `SHOP_BRANDING` logo/banner inside vendor's `sellerId`)
- Create: `src/app/api/v1/vendor/kyc/upload-intents/route.ts` (`POST`), `src/app/api/v1/vendor/kyc/[docId]/content/route.ts` (`PUT`), `src/app/api/v1/vendor/kyc/[docId]/finalize/route.ts` (`POST`)
- Create: `src/app/api/v1/vendor/step-up/route.ts` (`POST` issue)
- Create: `src/app/api/v1/vendor/mfa/route.ts` (`GET` status, `POST` mark verified)
- Modify: `scripts/contract/build-contract.mjs`, `docs/api/API-Contract-v1.2.openapi.json`, `docs/CONTRACT-CHANGES.md`

**Interfaces:**
- Consumes: `vendorFrom()`, `turnstileAdapter()`, `authAdminAdapter()`, `assertSameOrigin()`, `validateIdempotencyKey()`, `readJson()`, `jsonResponse()`, `normalizeRwandaMobile()`, `maskPhone()`, `encryptField()`, `decryptField()`, `isInsideCoverage()` & `coverageRulesSchema` (`src/modules/delivery/coverage.ts`), `createKycUploadIntent()`, `finalizeKycDocument()`, `issueStepUpChallenge()`, `markVendorMfaVerified()`, `rateLimit()`, `audit()`.
- Produces: Server-gated `POST /api/v1/vendor/signup` (verifying Turnstile, `vendorSignupEnabled`, Staff email exclusion, and creating Auth user + initial `DRAFT` `Seller` & `SellerMembership`), complete `vendor` onboarding state machine (`DRAFT` <-> `PENDING_APPROVAL`, resubmissions after `REJECTED`), encrypted TIN / phone / payout number with masked read views, Kigali `DispatchLocation` validation inside coverage, strict Zod `z.strictObject` schemas rejecting mass-assignment (`status`, `commissionBpsOverride`, `trustedAutoPublish`), and OpenAPI **`CC-49`** contract entries + `VendorSession` security scheme.

- [ ] **Step 1: Add contract change `CC-49` schemas & paths in `build-contract.mjs` first (red test on `contract.test.ts` / `contract:check`)**

Define all M1 schemas (`VendorOnboardingState`, `VendorOnboardingDraftInput`, `VendorSubmitInput`, `VendorKycUploadIntentInput`, `VendorStepUpIssueInput`, `VendorMfaStatus`, `StaffVendorSummary`, `StaffVendorDetail`, `StaffVendorDecisionInput`, plus `Settings.vendorSignupEnabled` and `Settings.marketplaceEnabled`) and endpoints in `scripts/contract/build-contract.mjs`, regenerate `docs/api/API-Contract-v1.2.openapi.json`, and document **`CC-49`** in `docs/CONTRACT-CHANGES.md`.

- [ ] **Step 2: Run contract check & typecheck**

Run:
```powershell
node scripts/contract/build-contract.mjs; npm run contract:check
```
Expected: `npm run contract:check` passes cleanly on the updated OpenAPI v1.2 spec; routes not yet implemented cause typecheck/integration work in Step 3.

- [ ] **Step 3: Implement `onboarding.ts`, `vendor-schemas.ts`, and `/api/v1/vendor/**` route handlers**

1. Build `src/server/http/vendor-schemas.ts` using `z.strictObject` (`@/lib/validation`):
   - `vendorSignupInput`: `{ email, password, displayName, turnstileToken }` with strong password rules and normalized email.
   - Reserved slug blocklist (`shop`, `staff`, `vendor`, `sell`, `api`, `media`, `admin`, `beautybox`, `help`, `cart`, `checkout`, `orders`, `payment`, `order-access`, `launching-soon`), pattern `^[a-z0-9]+(?:-[a-z0-9]+)*$` (`3..60` chars).
   - `onboardingStep` `1..4`, Rwanda mobile via `normalizeRwandaMobile()`, Rwanda entity type (`REGISTERED_BUSINESS` requires RDB Cert + TIN Cert + TIN; `INDIVIDUAL` requires National ID or Passport), Kigali sector/coordinates verified inside active Rwanda bounds/Kigali coverage via `isInsideCoverage()`, payout method (`MTN_MOMO_RWA | AIRTEL_RWA | BANK_TRANSFER` with strict masked/encrypted storage), `turnstileToken` validated (`action: "vendor_signup"` on signup, `action: "vendor_onboarding"` on submit), terms `agreementVersion: "2026-12-v1"` & `agreementAccepted: true` recorded with `agreementAcceptedAt` and `agreementAcceptedByAuthUserId`.
2. Build `src/modules/vendors/onboarding.ts`:
   - `registerVendorAccount()`: check `settings.vendorSignupEnabled === true` (`PUBLICATION_BLOCKED` / `FORBIDDEN` if switched off), verify `turnstileAdapter().verify({ token, expectedAction: "vendor_signup", remoteIp })`, reject if email exists in `StaffMember` or `SellerMembership`, call `authAdminAdapter().createVendorUser({ email, password })`, and create `DRAFT` `Seller` (`THIRD_PARTY`) + `SellerMembership` (`OWNER`, `mfaState: "OPTIONAL"`) inside `transaction()`.
   - Store encrypted PII (`businessTinEncrypted`, `contactPhoneEncrypted`, `payoutDestinationEncrypted`) alongside masked read strings (`contactPhoneMasked`, `payoutDestinationMasked`) — NEVER return raw encrypted strings or plain TIN/MoMo numbers to client lists unless viewing own step draft appropriately masked, and redact PII in `audit()`.
   - `SHOP_BRANDING` upload/finalize reuses existing `sharp` sanitization under private/public rules keyed by `sellerId = ctx.sellerId` (writing `media_uploads` with `createdByAuthUserId = ctx.authUserId`, `sellerId = ctx.sellerId`, `createdByStaffId = null`).
   - Submitting requires Step-Up OTP verification (`action: "VENDOR_ONBOARDING_SUBMIT"`) OR password+Turnstile cleanly per spec: Spec §6.1 / §4.3.B states sensitive changes (`PAYOUT_UPDATE`, `MFA_CHANGE`, `CLOSURE_REQUEST`) mandate Step-Up OTP, and onboarding/payout submission uses `issueStepUpChallenge` + `verifyAndConsumeStepUpChallenge`. Require verified OTP for `SUBMIT_APPLICATION` / payout changes!
   - Transition `Seller.status`: `DRAFT` or `REJECTED` -> `PENDING_APPROVAL`, increments `resubmitCount` on resubmission, creates/updates the seller's single `DispatchLocation`, sets `lastSubmittedAt = now()`, enqueues `VENDOR_NOTIFICATION_SEND` (`VENDOR_ONBOARDING_SUBMITTED`), and writes `audit()`.
3. Create all `/api/v1/vendor/**` route handlers using `withApi`, `assertSameOrigin` on mutations, `vendorFrom()`, `readJson()`, `validateIdempotencyKey()`.

- [ ] **Step 4: Run contract, unit & type checks**

Run:
```powershell
npm run contract:check; npm run typecheck; npm run lint
npm run test:integration -- tests/integration/contract.test.ts
```
Expected: Contract checks, `contract.test.ts`, Next typegen + `tsc --noEmit`, and ESLint all pass with zero warnings/errors.

- [ ] **Step 5: Commit Task 5**

```powershell
git add src/modules/vendors/onboarding.ts src/server/http/vendor-schemas.ts src/app/api/v1/vendor scripts/contract/build-contract.mjs docs/api/API-Contract-v1.2.openapi.json docs/CONTRACT-CHANGES.md
git commit -m "feat(phase2-m1): implement vendor onboarding domain, /api/v1/vendor endpoints and CC-49 contract"
```

---

### Task 6: Staff → Vendors Queue/Review Console Domain, `MEDIA_PUBLIC_SYNC` Handoff & Settings Switches

**Files:**
- Create: `src/modules/staff/vendors.ts`
- Modify: `src/modules/settings/admin.ts`, `src/server/http/staff-schemas.ts`, `src/app/api/v1/staff/settings/route.ts`
- Create: `src/app/api/v1/staff/vendors/route.ts` (`GET`)
- Create: `src/app/api/v1/staff/vendors/[sellerId]/route.ts` (`GET`, `PATCH` commercial overrides)
- Create: `src/app/api/v1/staff/vendors/[sellerId]/decision/route.ts` (`POST` approve / reject / suspend / resume)
- Create: `src/app/api/v1/staff/vendors/[sellerId]/kyc/[docId]/route.ts` (`GET` artifact bytes or metadata)
- Create: `src/app/api/v1/staff/vendors/[sellerId]/mfa-reset/route.ts` (`POST`)

**Interfaces:**
- Consumes: `staffFrom(request, cap, requestId)`, `can()`, `SellerStatus`, `enqueuePublicSync()` (`src/modules/media/publication.ts`), `enqueueVendorNotification()`, `enqueueKycPurge()`, `resetVendorMfaByAdmin()`, `readReviewedKycArtifact()`, `audit()`, `claimIdempotencyKey()`, `completeIdempotencyKey()`.
- Produces:
  - `listStaffVendors(staff, query)` & `getStaffVendorDetail(staff, sellerId)` (gating `kycDocuments` array & artifact URLs cleanly when `!can(staff.role, "vendors.readKyc")`).
  - `applyVendorDecision(staff, sellerId, input, idempotencyKey, requestId)` (`APPROVE`, `REJECT`, `SUSPEND`, `RESUME`; transitions seller status + KYC docs `REVIEW_READY -> APPROVED | REJECTED`, schedules `KYC_PURGE` on rejection, toggles `isPaused` on suspend/resume, enqueues `VENDOR_NOTIFICATION_SEND`, and calls `enqueuePublicSync(tx, productId)` for every `PUBLISHED` product of `sellerId` whenever sellability changes!).
  - `updateVendorCommercial(staff, sellerId, input, idempotencyKey, requestId)` (requires `"vendors.configureCommercial"` -> `ADMIN` only; edits `commissionBpsOverride` `0..5000` & `trustedAutoPublish`).
  - `updateSettings()` updates in `src/modules/settings/admin.ts`: exposes `vendorSignupEnabled` and `marketplaceEnabled` in `SettingsView`/`SettingsInput`, preserves them cleanly across subsequent `updateSettings` versions, AND when `marketplaceEnabled` flips (`before !== after`), calls `enqueuePublicSync(tx, productId)` for all affected `THIRD_PARTY` `PUBLISHED` products (`M0 Handoff` requirement).

- [ ] **Step 1: Add Settings `vendorSignupEnabled` / `marketplaceEnabled` + `MEDIA_PUBLIC_SYNC` handoff hooks**

Update `src/server/http/staff-schemas.ts` (`settingsInput` adds `vendorSignupEnabled: z.boolean().optional()` and `marketplaceEnabled: z.boolean().optional()`), `src/modules/settings/admin.ts` (`SettingsView` + `updateSettings()` reads, validates, persists, and enqueues `MEDIA_PUBLIC_SYNC` inside the same `transaction()` for all `THIRD_PARTY` `PUBLISHED` products whenever `marketplaceEnabled` flips), and ensure `updateSettings()` preserves all 11 Phase 2 `SettingsVersion` columns on unrelated updates.

- [ ] **Step 2: Implement `src/modules/staff/vendors.ts` and `/api/v1/staff/vendors/**` routes**

1. Enforce exact capability mapping (`capabilities.ts` M0 matrix):
   - Queue/detail: `vendors.read` (`ADMIN`, `OPERATIONS`, `FINANCE`, `SUPPORT`; strip KYC artifact download links & sensitive doc metadata when `!can(staff.role, "vendors.readKyc")`).
   - KYC download (`GET /api/v1/staff/vendors/[sellerId]/kyc/[docId]`): `vendors.readKyc` (`ADMIN`, `OPERATIONS` only); responds with `Content-Type: image/png` (or `?meta=1` JSON), `Content-Length`, `Content-Disposition: inline`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox; default-src 'none'`, `Cache-Control: private, no-store`, and `ETag` = `artifactDigestSha256`.
   - Decision (`APPROVE | REJECT | SUSPEND | RESUME`): `vendors.approve` (`ADMIN`, `OPERATIONS`); `APPROVE` verifies at least 1 `REVIEW_READY` or `APPROVED` KYC doc set satisfying `entityType` + active Kigali `DispatchLocation` + payout method + `agreementAcceptedAt`; marks `REVIEW_READY` docs `APPROVED` (or `REJECTED` + `enqueueKycPurge(+30 days)`); sets `Seller.status` / `isPaused` / `pauseReason` / `reviewedAt` / `reviewedByStaffId`; enqueues `VENDOR_NOTIFICATION_SEND`; enqueues `MEDIA_PUBLIC_SYNC` for all seller's `PUBLISHED` products whenever `isSellerSellable()` outcome can change; writes `audit()`.
   - Commercial overrides (`PATCH /api/v1/staff/vendors/[sellerId]`): `vendors.configureCommercial` (`ADMIN` only!).
   - MFA recovery reset (`POST /api/v1/staff/vendors/[sellerId]/mfa-reset`): `staff.manage` (`ADMIN` only!).

- [ ] **Step 3: Run static & unit verification**

Run:
```powershell
npm run typecheck; npm run lint; npm run test:unit
```
Expected: All existing 557+ unit tests, typecheck, and lint pass cleanly.

- [ ] **Step 4: Commit Task 6**

```powershell
git add src/modules/settings/admin.ts src/server/http/staff-schemas.ts src/modules/staff/vendors.ts src/app/api/v1/staff/vendors
git commit -m "feat(phase2-m1): add Staff vendors review console, commercial gating and MEDIA_PUBLIC_SYNC triggers"
```

---

### Task 7: Mandatory Two-Tenant IDOR Denial & M1 Integration Workflow Suite

**Files:**
- Create: `tests/integration/phase2-m1-workflows.test.ts`
- Create: `tests/integration/phase2-m1-idor.test.ts`

**Interfaces:**
- Consumes: Real HTTP route handlers (`/api/v1/vendor/**`, `/api/v1/staff/vendors/**`, `/api/v1/staff/settings`), real PostgreSQL test DB (`resetDatabase()`, `seedShop()`), `TestStaffVerifier`, `TestVendorVerifier`, `runDueJobs()`.
- Produces: End-to-end DB + API integration verification of vendor lifecycle (`DRAFT -> PENDING_APPROVAL -> REJECTED -> resubmit -> APPROVED -> SUSPENDED -> RESUMED`), `MEDIA_PUBLIC_SYNC` outbox triggers, RBAC boundaries, and **Review Focus #1** two-tenant IDOR denial suite.

- [ ] **Step 1: Write `tests/integration/phase2-m1-workflows.test.ts`**

Test against real Next route handlers + real Postgres + `runDueJobs()`:
1. `vendorSignupEnabled = false` blocks new vendor onboarding signup (`409` / `403`); enabling via Staff Settings allows Vendor A onboarding.
2. Turnstile invalid token fails onboarding draft creation; valid token creates `DRAFT` with encrypted PII (`businessTinEncrypted`, `contactPhoneEncrypted`, `payoutDestinationEncrypted` not equal to raw text) and masked read views.
3. Vendor A uploads Shop logo + KYC doc (`REVIEW_READY`), obtains Step-Up OTP, submits application (`PENDING_APPROVAL`, enqueues `VENDOR_NOTIFICATION_SEND` -> `runDueJobs` marks `SENT`).
4. Operations rejects once (`REJECTED`, schedules `KYC_PURGE` +30d), Vendor A uploads replacement KYC doc (`resubmitCount = 1`) and resubmits (`PENDING_APPROVAL`), Operations approves (`APPROVED`).
5. `FINANCE` & `SUPPORT` receive `403` on KYC download & approve & commercial override; `OPERATIONS` receives `403` on commercial override & `mfa-reset`; `ADMIN` succeeds on commercial override (`commissionBpsOverride = 1200`, `trustedAutoPublish = true`) and `mfa-reset`.
6. **M0 Handoff Trigger Test:** Suspending/resuming an approved vendor with a `PUBLISHED` product enqueues `MEDIA_PUBLIC_SYNC` in `outbox_jobs`; toggling `marketplaceEnabled` via `/api/v1/staff/settings` enqueues `MEDIA_PUBLIC_SYNC` for `THIRD_PARTY` published products; `/media/[...key]` still obeys visibility (`isSellerSellable()`).

- [ ] **Step 2: Write `tests/integration/phase2-m1-idor.test.ts` (Review Focus #1)**

Seed Vendor A and Vendor B (distinct `authUserId`, `email`, `sellerId`, each with KYC docs and `SHOP_BRANDING` upload intents):
1. Vendor B calling Vendor A's KYC endpoints (`/api/v1/vendor/kyc/${docA}/content`, `.../finalize`) receives `403`/`404` and leaves `docA` untouched.
2. Vendor B calling Vendor A's branding media endpoints (`/api/v1/vendor/media/${uploadA}/content`, `.../finalize`) receives `403`/`404`.
3. Vendor B injecting `sellerId: sellerA`, `seller_id`, `?sellerId=`, or `x-seller-id` in onboarding `GET`/`PUT`/`POST` STILL operates strictly on Vendor B (or rejects `422` `strictObject` on unknown fields).
4. Vendor A submitting `{ status: "APPROVED" }`, `{ commissionBpsOverride: 0 }`, or `{ trustedAutoPublish: true }` to `/api/v1/vendor/onboarding` or `.../submit` is rejected (`422`), keeping `Seller.status` unchanged.
5. `TestVendorVerifier` spoofed with a `StaffMember`'s email or `authUserId` is denied (`401`/`403`), and `TestStaffVerifier` holding a vendor user receives `401`/`403`.

- [ ] **Step 3: Run both new integration suites (plus M0 suites) and fix any gaps**

Run:
```powershell
npm run test:integration -- tests/integration/phase2-m1-workflows.test.ts tests/integration/phase2-m1-idor.test.ts tests/integration/phase2-m0-schema.test.ts tests/integration/phase2-m0-visibility-isolation.test.ts
```
Expected: 100% pass across all cases, zero flaky timing issues.

- [ ] **Step 4: Commit Task 7**

```powershell
git add tests/integration/phase2-m1-workflows.test.ts tests/integration/phase2-m1-idor.test.ts
git commit -m "test(phase2-m1): add vendor lifecycle workflows, MEDIA_PUBLIC_SYNC triggers and two-tenant IDOR suite"
```

---

### Task 8: Mobile-Native CSS Baseline, Sequential Client Resizer, `/sell`, `/vendor`, Staff Vendors UI & Copy Guard

**Files:**
- Modify: `src/app/globals.css`, `src/components/staff/Staff.module.css`, `src/components/staff/StaffShell.tsx`, `src/app/staff/(workspace)/settings/SettingsEditor.tsx`
- Create: `src/lib/image-resize.ts` (sequential 1-by-1 Canvas resize `1600px` max edge JPEG/WebP; PDFs bypass Canvas and enforce `10 MB` cap directly)
- Create: `src/components/vendor/TurnstileWidget.tsx`, `src/components/vendor/StepUpDialog.tsx`, `src/components/vendor/VendorShell.tsx`, `src/components/vendor/Vendor.module.css`, `src/components/vendor/SellWizard.tsx`
- Create: `src/app/sell/page.tsx`, `src/app/sell/layout.tsx`
- Create: `src/app/vendor/(auth)/sign-in/page.tsx`, `src/app/vendor/(auth)/forgot-password/page.tsx`, `src/app/vendor/(auth)/mfa/page.tsx`
- Create: `src/app/vendor/(workspace)/layout.tsx`, `src/app/vendor/(workspace)/page.tsx`, `src/app/vendor/(workspace)/kyc/page.tsx`, `src/app/vendor/(workspace)/settings/page.tsx`
- Create: `src/app/staff/(workspace)/vendors/page.tsx`, `src/app/staff/(workspace)/vendors/VendorsQueueClient.tsx`, `src/app/staff/(workspace)/vendors/[sellerId]/page.tsx`, `src/app/staff/(workspace)/vendors/[sellerId]/VendorDetailClient.tsx`
- Modify: `src/lib/supabase-browser.ts` (`vendorAuthClient()`), `tests/unit/phase2-m0-capabilities-and-promise.test.ts`

**Interfaces:**
- Consumes: `@/components/ui/*` (`Button`, `TextField`, `TextAreaField`, `Notice`, `PageLoading`, `PageRecovery`), `@/lib/api-client`, `@/lib/supabase-browser`, `@/components/CspNonce`, `vendorPageAccess()` (`src/server/vendor-page.ts`), `staffPageAccess()` (`src/server/staff-page.ts`).
- Produces: Mobile-native CSS fixes (`globals.css`, `Staff.module.css`), responsive 4-step `/sell` progressive wizard (resuming across reloads), sequential 1-by-1 upload progress UX (`N / M`), Turnstile challenge with explicit fallback/retry feedback, Vendor workspace auth/MFA/KYC status/settings views, Staff → Vendors navigation item (`vendors.read`), Staff → Vendors queue & detail inspection UI (sandboxed `<img src="/api/v1/staff/vendors/[id]/kyc/[docId]">`, explicit approve/reject/suspend/resume + ADMIN-only commercial overrides & MFA reset), and SettingsEditor switch for `vendorSignupEnabled`.

- [ ] **Step 1: Expand Kigali promise & mobile-native unit guard first (`tests/unit/phase2-m0-capabilities-and-promise.test.ts`)**

Add unit checks scanning `src/app/sell/**`, `src/app/vendor/**`, `src/components/vendor/**`, and `src/components/staff/**` for zero `"3 hours"`/`"3 heures"` phrasing AND scanning CSS modules under `src/components/staff` & `src/components/vendor` & `src/app/globals.css` to assert no regressions back to `100vh` (outside fallbacks if any — enforce `100dvh`) or `display-mode: standalone` gated safe-area rules, plus `src/lib/image-resize.ts` unit tests with mocked canvas/image.

- [ ] **Step 2: Apply mobile-native CSS baseline fixes (`globals.css` + `Staff.module.css`)**

1. In `src/app/globals.css`:
   - Move `padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)` on `body` **outside** `@media (display-mode: standalone)` so Safari mobile tabs on `/sell` and `/vendor` receive unconditional notch/home-indicator safe areas.
   - Add `scroll-padding-block-start: calc(var(--header-height, 64px) + 1rem);` and `overscroll-behavior-y: contain;` cleanly where appropriate; ensure `touch-action: manipulation;` and `font-size: 16px` minimum on form inputs to prevent iOS auto-zoom.
2. In `src/components/staff/Staff.module.css`:
   - Convert `.shell`, `.authPage`, and `max-height: 100vh` to `100dvh`.
   - Remove `.tableRegion::before` (`"Swipe sideways..."`).
   - Raise `.compactBtn`, `.presetButton`, `.selectedChip`, `.ticketRefLink` touch targets to `min-height: 44px; min-width: 44px;`.

- [ ] **Step 3: Build sequential `image-resize.ts`, Turnstile widget, `/sell`, `/vendor`, and Staff → Vendors UI**

1. Build `src/lib/image-resize.ts`: sequentially (`for ... of`, NEVER `Promise.all`) decodes image uploads cleanly via HTMLCanvasElement (`maxEdge = 1600px`, JPEG quality `0.86`, fallback to original if smaller), leaves PDFs untouched (enforcing `<= 10 MB`), revokes `URL.createObjectURL` immediately in `finally` to avoid low-RAM mobile WebKit crashes.
2. Build `src/components/vendor/*`, `src/app/sell/**` (standalone route outside `(shop)` so `<NezaLauncher />` and shopper cart chrome never collide; loads Turnstile script with `CspNonce`!), and `src/app/vendor/**` (`/vendor/sign-in`, `/vendor/forgot-password`, `/vendor/mfa`, `/vendor`, `/vendor/kyc`, `/vendor/settings`), strictly avoiding any inline `style=""` (`DR-039`).
3. Update `StaffShell.tsx` (`NAV` adds `"Vendors"` -> `/staff/vendors` when `can(staff.role, "vendors.read")`), `SettingsEditor.tsx` (adds `vendorSignupEnabled` editable toggle + renders `marketplaceEnabled` as a read-only disabled indicator `"Locked off until M3b"` so staff clicks cannot prematurely enable public marketplace listings), and create `/staff/(workspace)/vendors/*` UI pages + `VendorDetailClient.tsx`.

- [ ] **Step 4: Run verification checks & unit tests**

Run:
```powershell
npm run design:tokens:check; npm run contract:check; npm run images:check; npm run typecheck; npm run lint; npm run test:unit
```
Expected: All checks and unit tests pass cleanly.

- [ ] **Step 5: Commit Task 8**

```powershell
git add src/app/globals.css src/components/staff src/app/staff src/lib/image-resize.ts src/lib/supabase-browser.ts src/components/vendor src/app/sell src/app/vendor tests/unit/phase2-m0-capabilities-and-promise.test.ts
git commit -m "feat(phase2-m1): add /sell onboarding wizard, /vendor workspace, Staff Vendors UI and mobile-native fixes"
```

---

### Task 9: Playwright E2E Suite (Desktop + `360px` + `320px` + axe + CSP), Full Verification & Live Docs Sync

**Files:**
- Modify: `tests/e2e/csp.spec.ts` (add `/sell`, `/vendor/sign-in`, `/staff/vendors` under CSP sweep if public/staff fixtures apply)
- Create: `tests/e2e/phase2-m1-onboarding.spec.ts`
- Modify: `docs/PROGRESS.md`, `docs/DEPLOYMENT.md`, `docs/RELEASE-CHECKLIST.md`, `docs/TEST-EVIDENCE.md`

**Interfaces:**
- Consumes: Built production app (`npm run build` / Playwright `webServer`), `tests/e2e/fixtures.ts`, `tests/e2e/helpers.ts`, `@axe-core/playwright`.
- Produces: Verified end-to-end desktop + mobile browser proof on clean commit, passing `verify`, `test:integration`, `audit:optional`, and `test:e2e`, and accurate Phase 2 M1 status docs (`P2-G1`, M1 migration documented in `DEPLOYMENT.md` & `RELEASE-CHECKLIST.md`).

- [ ] **Step 1: Write `tests/e2e/phase2-m1-onboarding.spec.ts`**

Use `.filter({ visible: true })` on every locator and include `cspGuard` from `./fixtures`:
1. Desktop & Mobile (`360×780` Android & `320×568` small mobile):
   - Toggle `vendorSignupEnabled = true` in Staff Settings (`360px` viewport verifies no overflow).
   - Walk `/sell` end-to-end: account/signup step with test Turnstile -> business/KYC upload (`png` + synthetic minimal `%PDF-1.4` payload) -> Kigali dispatch + payout -> Step-Up OTP from local dev/test capture -> submit (`PENDING_APPROVAL`).
   - Reload `/sell` mid-draft before submit and confirm server-persisted draft resumes cleanly.
   - Sign in as Operations (`aal2`) on `/staff/vendors` (`360px` & `1280px`), inspect flattened KYC preview image (verifying `naturalWidth > 0`), approve vendor (`APPROVED`).
   - Run `@axe-core/playwright` (`AxeBuilder`) on `/sell`, `/vendor`, and `/staff/vendors`, asserting zero `critical`/`serious` accessibility violations.
   - Verify `document.documentElement.scrollWidth <= window.innerWidth` at `320px` and `360px` across `/sell`, `/vendor`, and `/staff/vendors`.

- [ ] **Step 2: Run full pre-docs verification gates on latest build**

Run in order (all local Postgres; never target hosted DBs):
```powershell
npm run verify
npm run build
npm run test:integration
npm run audit:optional
npm run test:e2e -- tests/e2e/phase2-m1-onboarding.spec.ts tests/e2e/csp.spec.ts
```
Fix any issues revealed and re-run cleanly until every check exits `0`. Also run full `npm run test:e2e` (confirming `shopper-pwa.spec.ts` & existing staff mobile tests remain green).

- [ ] **Step 3: Sync Phase 2 M1 governance docs (`PROGRESS.md`, `DEPLOYMENT.md`, `RELEASE-CHECKLIST.md`, `TEST-EVIDENCE.md`)**

1. `docs/DEPLOYMENT.md`: document M1 migration `20261215120000_phase2_m1_vendor_onboarding` (`CONTRACT #1`) alongside staging Supabase buckets (`kyc-quarantine`, `kyc-reviewed`), Turnstile keys, and isolated PDF flattener URL/secret prerequisites for staging pilot.
2. `docs/RELEASE-CHECKLIST.md`: list `20261215120000_phase2_m1_vendor_onboarding` in migrations section and update `P2-G1` row status with exact verification evidence and remaining founder external setup items (Supabase Staging Auth email templates + Turnstile keys + `PDF_FLATTENER_URL` + RRA/NCSA/DPO sign-off before external pilot).
3. `docs/TEST-EVIDENCE.md`: add dated `15 December 2026` (or current absolute date) entry recording source commit SHA, exact commands run (`npm run verify`, `npm run test:integration`, `npm run audit:optional`, `npm run test:e2e`), exact pass counts, and explicitly what was NOT run against live hosted external providers and why.
4. `docs/PROGRESS.md`: update "Where Phase 1 / Phase 2 stands" reflecting M1 code complete locally (`marketplaceEnabled = false`, `vendorSignupEnabled = false`) and listing next actions (open M1 PR, apply M1 migration safely via staging/production runbook, provision external staging services, then start M2).

- [ ] **Step 4: Final post-docs verification & git hygiene check**

Run:
```powershell
npm run verify
git diff --check
```
Expected: Exits `0` with clean `git diff --check`.

- [ ] **Step 5: Commit Task 9**

```powershell
git add tests/e2e/csp.spec.ts tests/e2e/phase2-m1-onboarding.spec.ts docs/PROGRESS.md docs/DEPLOYMENT.md docs/RELEASE-CHECKLIST.md docs/TEST-EVIDENCE.md
git commit -m "test(phase2-m1): add E2E onboarding suite, full verification and sync M1 docs"
```

---

## Self-Review Checklist (Author Verified Before Handoff)

- [x] Every M1 spec section (`§3.2`, `§4.2`, `§4.3.A–C`, `§5`, `§6`, `§7.0–§7.3`, `§9.2–§9.3`, `§10`, `M0 -> M1 Handoff`) maps cleanly to tasks without gaps.
- [x] File paths and symbol names match verified current repository structure (`Origin: 6a225a5`).
- [x] Existing `capabilities.ts` M0 capability names (`vendors.read`, `vendors.readKyc`, `vendors.approve`, `vendors.configureCommercial`, `staff.manage`, `settings.write`) are respected with zero invented capability names.
- [x] All 5 Review Focus items map to explicit failing-then-passing automated tests.
- [x] M0 visibility isolation, CSP rules for `/` and `/staff*`, and `marketplaceEnabled = false` are preserved across all tasks.
