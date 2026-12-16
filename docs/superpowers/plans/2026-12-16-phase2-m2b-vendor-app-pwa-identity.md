# BeautyBOX Phase 2 — Milestone 2b (Vendor App Shell, Isolated Vendor PWA & Push, Seller Google Sign-In, `/sell` Autosave) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give sellers an installable `/vendor` app that is isolated from the shopper app (its own worker at `/vendor/sw.js` with scope `/vendor`, its own manifest, its own offline screen and its own push enrolments), the 5-tab vendor shell, Google sign-in that is inert until the founder adds keys, and a server-saved `/sell` draft — with `marketplaceEnabled = false`, all five shopper app switches `false`, and a new `vendorPushEnabled` switch `false` by default.

**Architecture:** `src/pwa/vendor-worker.ts` is bundled by the existing `buildPwa()` (`scripts/pwa-build.ts`) into `public/vendor/sw.js`, registered only from the `/vendor` layout with `scope: "/vendor"`. It uses the cache prefix `bb-vendor-`, never caches `/vendor/**` HTML, `/api/**` or RSC responses, and serves a static zero-PII offline screen. Vendor push has its own tables (`vendor_push_enrollments`, `vendor_push_deliveries`), its own config endpoint (`GET /api/v1/vendor/app`) and the real `VENDOR_PUSH_SEND` handler (replacing M2a's deferring one); it depends only on `vendorPushEnabled` and `vapid()`, never on the shopper `pwa*` switches. Google sign-in adds a provider check to `resolveVendor`/`hasVendorMfa`, a Turnstile-checked intent cookie, and a PKCE callback route; it is hidden unless `VENDOR_GOOGLE_SIGN_IN=on`.

**Tech Stack:** Next.js 16.4.6 (`proxy.ts`, route handlers, static `public/`), React 19.3.1, TypeScript 6.0.3, Prisma 7.10.1, PostgreSQL 16/17, esbuild (existing `buildPwa`), `web-push` 4.0.0 (existing `src/adapters/push/web.ts`), Supabase Auth (`@supabase/ssr`, PKCE `exchangeCodeForSession`), Cloudflare Turnstile, Vitest 4.1.12, Playwright 1.64.1 + `@axe-core/playwright`.

**Spec:** [phase2 design](../specs/2026-12-14-phase2-marketplace-design.md) §3.2 (vendor PWA, push tables, never cache `/vendor/**`), §6.1 auth table row "Marketplace Vendor" (PKCE, exact callback allowlist, `amr` rule), §7.0, §7.1 (5-tab shell, sub-screens, offline copy, tab-eviction resilience), §9.3 M2 exit gate ("Vendor Push works with Shopper PWA switches `false`"), §11.2 item 7; DR-151, DR-154. M1 deferred items from `.superpowers/sdd/2026-12-15-phase2-m1-vendor-onboarding/` (`final-review-2.md` N1, N5, N7, N8 and nits; `task-8-review-3.md` N1–N7; `progress.md` minors listed in Task 7).

**Plan family:** [M2a](2026-12-16-phase2-m2a-order-slices-and-jobs.md) (merged first) → **M2b (this plan)** → [M2c](2026-12-16-phase2-m2c-vendor-catalogue-moderation.md).

**Before you write Next.js code, read:** `node_modules/next/dist/docs/01-app/02-guides/progressive-web-apps.md`, `01-app/03-api-reference/03-file-conventions/public-folder.md`, `01-app/03-api-reference/03-file-conventions/proxy.md`, `01-app/01-getting-started/16-proxy.md`, `01-app/01-getting-started/15-route-handlers.md`, `01-app/03-api-reference/03-file-conventions/route.md`, `01-app/03-api-reference/05-config/01-next-config-js/headers.md`, `01-app/02-guides/authentication.md`, `01-app/02-guides/redirecting.md`.

---

## Global Constraints

- **DR-037:** `20261216100000_phase2_m2b_vendor_push` is additive and must pass the M2a build's integration, checkout and shopper app checks. An older build saving Staff → Settings writes a new settings version without the new column, so `vendorPushEnabled` falls back to `false` (fail-safe; documented in DEPLOYMENT).
- **Shopper app untouched:** `/shop-worker.js`, `bb-public-*` caches, the IndexedDB database `beautybox-shop`, `GET /api/v1/mobile-app` and `public/pwa/shop.webmanifest` keep their behaviour. The vendor worker never uses those names. `tests/e2e/shopper-pwa.spec.ts` must stay green (apart from the Windows-only #96).
- **Never cache private data:** the vendor worker has no fetch cache for `/vendor/**` documents, `/api/**`, RSC (`RSC: 1` header or `_rsc` query) or `/media/**`. Only its own hashed offline shell files.
- **Push is zero-PII:** a push carries a title, a body and a `/vendor/...` path only — no names, phone numbers, amounts, order references, codes or emails. Step-up codes and MFA events are never pushed.
- **Google stays inert without keys:** with `VENDOR_GOOGLE_SIGN_IN` unset or `off`, no Google button renders, the intent endpoint returns `404`, the callback refuses, and an `oauth` session is refused for vendor access exactly as in M1 (DR-154). The founder creates the Google client and the Supabase provider settings; the implementer never does.
- **Mobile and CSP rules (spec §7.0):** no inline `style`, no `next/image`, controls ≥ 44px, 320–1920px with no horizontal overflow, `overscroll-behavior-y: contain` on the `/vendor` shell and on `/sell`, no Neza launcher on `/vendor`, `/sell`, plain-English copy with no banned jargon. Playwright locators use `.filter({ visible: true })`.
- **Numbering:** DR-159 to DR-162; contract change **CC-51** (contract version `1.2.15`). Commits as Joshuahobby only, no attribution trailers.
- **Founder decisions, 16 December 2026 (record in DR-161):**
  - **No automatic account linking.** A seller who registered with e-mail and password keeps signing in with the password. Google is a vendor first factor only for a seller whose membership was created through Google. Record the sign-up method on the membership (`signupMethod`: `PASSWORD` or `GOOGLE`, new nullable column in this plan's migration; existing memberships count as `PASSWORD`). If a Google session reaches a `PASSWORD` membership, which can happen because Supabase links identities that share a verified e-mail, refuse vendor access with `403` and the copy "Sign in with your e-mail and password." Do this whatever Supabase's linking setting is. Test it with an integration test: a password seller with a linked Google identity is refused on `/vendor` and `/api/v1/vendor/**`, and nothing changes in their membership or MFA state.
  - **Seller push** reuses the existing shopper VAPID keys, and `vendorPushEnabled` stays off until the physical-phone check passes.

---

## Review Focus

1. **Vendor push survives shopper rollback and works with every shopper switch off (`Task 2`, `Task 3`):** with `pwaInstall`, `pwaBrowse`, `pwaCart`, `pwaRecovery` and `pwaPush` all `false` and `vendorPushEnabled = true`, a vendor enrols and a `VENDOR_APPROVED` notification produces exactly one `vendor_push_deliveries` row and one `sendAlert` call; after the shopper worker receives `BB_DISABLE` and unregisters, `navigator.serviceWorker.getRegistration("/vendor")` still returns the vendor registration with `scope` ending in `/vendor`.
2. **The vendor worker never stores private responses (`Task 2`):** after visiting `/vendor`, `/vendor/settings` and calling `/api/v1/vendor/onboarding`, every cache whose name starts with `bb-vendor-` contains only the offline shell URLs; no cache key matches `/vendor`, `/api/`, `_rsc` or `/media/`; the offline screen shows "No internet connection. Check mobile data and tap Try again." and no seller data.
3. **Identity isolation for Google sign-in (`Task 5`):** a Google session for a staff member's email, a session whose `amr` is `otp`, a session with `oauth` from a provider other than `google`, and a Google session while `VENDOR_GOOGLE_SIGN_IN=off` are all refused on every `/api/v1/vendor/**` route; a vendor Google session is refused on `/staff/**`; a Google sign-up with an email already held by staff or another seller creates no seller.
4. **Push enrolment is tenant-scoped and idempotent (`Task 3`):** vendor B cannot revoke or read vendor A's enrolment (404), enrolling the same device twice keeps one row, a `404`/`410` from the push service sets `revoked_at`, and `VENDOR_STEP_UP_OTP` and `VENDOR_MFA_RESET` never create a `VENDOR_PUSH_SEND` job.
5. **Autosave never loses or leaks a draft (`Task 6`):** typing on step 2 then reloading within 2 seconds restores the server draft; a `409` (stale version) reloads the latest draft and keeps the field the seller was typing; `localStorage` never contains the TIN, phone, payout number, password or any code.

---

## File Structure

| File | Responsibility | Task |
| --- | --- | --- |
| `prisma/schema.prisma`, `prisma/migrations/20261216100000_phase2_m2b_vendor_push/migration.sql` | Push enrolment and delivery tables, `vendorPushEnabled` setting, CHECKs, grants | 1 |
| `tests/integration/phase2-m2b-schema.test.ts` | Schema, uniqueness and grant assertions | 1 |
| `src/pwa/vendor-worker.ts`, `src/pwa/vendor-offline.ts`, `src/pwa/vendor-offline.css`, `src/pwa/vendor-policy.ts` | Vendor worker, offline shell, request policy | 2 |
| `scripts/pwa-build.ts`, `.gitignore`, `eslint.config.mjs`, `next.config.ts`, `src/proxy.ts` | Emit `public/vendor/sw.js` and hashed shell; headers (`Service-Worker-Allowed: /vendor`, `no-cache`); proxy treats the worker like `/shop-worker.js` | 2 |
| `public/pwa/vendor.webmanifest`, `src/app/vendor/layout.tsx`, `src/components/vendor/VendorAppRegistration.tsx` | Manifest link and worker registration on `/vendor` only | 2 |
| `tests/unit/vendor-pwa-policy.test.ts`, `tests/unit/proxy-csp.test.ts`, `tests/e2e/vendor-pwa.spec.ts` | Policy, headers and browser isolation tests | 2, 3 |
| `src/modules/vendors/push.ts`, `src/modules/vendors/notifications.ts`, `src/modules/jobs/worker.ts`, `src/modules/jobs/deferred.ts` | Enrol/revoke, push fan-out from notifications, real `VENDOR_PUSH_SEND` handler | 3 |
| `src/app/api/v1/vendor/app/route.ts`, `src/app/api/v1/vendor/push/route.ts`, `src/server/http/vendor-schemas.ts` | Vendor app config; enrol (`POST`) and revoke (`DELETE`) | 3 |
| `src/modules/settings/admin.ts`, `src/components/staff/SettingsEditor.tsx`, `src/server/http/staff-schemas.ts` | `vendorPushEnabled` switch (settings nit: role check before the 422) | 3 |
| `tests/integration/phase2-m2b-vendor-push.test.ts` | Push suite incl. shopper-switches-off and IDOR cases | 3 |
| `src/components/vendor/VendorShell.tsx`, `VendorShellClient.tsx`, `VendorTabBar.tsx`, `VendorBackBar.tsx`, `labels.ts`, `Vendor.module.css`, `src/app/vendor/(workspace)/**` | 5-tab shell, sub-screen back bar, empty Orders/Products/Money pages, Shop tab holding Documents and Settings | 4 |
| `tests/e2e/vendor-shell.spec.ts` | 320px, 360px, 200% zoom, French label fit, axe, CSP | 4 |
| `src/server/env.ts`, `scripts/ops/vercel-env-push.ts`, `src/adapters/auth/types.ts`, `src/adapters/auth/supabase.ts`, `src/adapters/auth/test.ts`, `src/modules/vendors/identity.ts`, `src/modules/vendors/oauth.ts` | Google flag, provider claims, widened vendor rule, intent cookie, Google sign-up | 5 |
| `src/app/api/v1/vendor/oauth/intent/route.ts`, `src/app/vendor/auth/callback/route.ts`, `src/app/vendor/(auth)/sign-in/page.tsx`, `src/components/vendor/GoogleSignInButton.tsx`, `src/components/vendor/SellSignup.tsx` | Intent endpoint, PKCE callback, buttons | 5 |
| `tests/unit/vendor-auth-providers.test.ts`, `tests/integration/phase2-m2b-google-identity.test.ts` | Identity isolation suite | 5 |
| `src/components/vendor/SellWizard.tsx`, `StepUpDialog.tsx`, `OpeningHoursFields.tsx`, `src/lib/vendor-onboarding-form.ts`, `src/lib/use-debounced-save.ts`, `src/lib/vendor-mfa-flow.ts`, `src/lib/api-client.ts`, `src/app/vendor/(auth)/mfa/page.tsx` | Debounced server save, local non-secret mirror, M1 wizard minors | 6 |
| `tests/unit/vendor-onboarding-form.test.ts`, `tests/unit/use-debounced-save.test.ts`, `tests/e2e/phase2-m1-onboarding.spec.ts` | Autosave and minor-fix tests incl. 409-reload and 422-Fix browser tests | 6 |
| `src/adapters/registry.ts`, `src/modules/staff/members.ts`, `src/modules/vendors/notifications.ts`, `src/server/vendor-page.ts`, `src/modules/vendors/identity.ts`, `scripts/contract/build-contract.mjs` | Server minors from M1 `progress.md` | 7 |
| `scripts/contract/build-contract.mjs`, `docs/api/API-Contract-v1.2.openapi.json`, `docs/CONTRACT-CHANGES.md`, `docs/*.md`, `AGENTS.md` | CC-51, DR-159–DR-162, runbook, evidence | 8 |

---

### Task 1: Migration — vendor push tables and switch

**Files:** Modify `prisma/schema.prisma`; create `prisma/migrations/20261216100000_phase2_m2b_vendor_push/migration.sql`, `tests/integration/phase2-m2b-schema.test.ts`.

**Interfaces:**
- Consumes: `commerce.sellers`, `commerce.seller_memberships`, `commerce.vendor_notifications`, `commerce.settings_versions`, DR-009 grant block.
- Produces:
  - `SettingsVersion.vendorPushEnabled Boolean @default(false) @map("vendor_push_enabled")`.
  - `model VendorPushEnrollment` → `commerce.vendor_push_enrollments`: `id`, `sellerId`, `membershipId`, `deviceHash String`, `subscription String` (encrypted with `encryptField`, as `push_enrollments`), `userAgentFamily String?`, `createdAt`, `lastSeenAt`, `revokedAt DateTime?`; `@@unique([membershipId, deviceHash])`, `@@index([sellerId, revokedAt])`.
  - `model VendorPushDelivery` → `commerce.vendor_push_deliveries`: `id`, `enrollmentId`, `notificationIntentId` (FK `vendor_notifications.id`), `state String` (`SENT | GONE | FAILED`), `httpStatus Int?`, `createdAt`; `@@unique([enrollmentId, notificationIntentId])` (spec §3.2).
  - CHECK `vendor_push_deliveries_state` and `vendor_push_enrollments_device_hash_format` (`^[A-Za-z0-9_-]{43}$`: `deviceHash()` is `hashToken("push:" + endpoint + ":" + auth)`, an HMAC-SHA256 in base64url, `src/server/crypto.ts:14`).
  - Composite FK `(membership_id, seller_id) → seller_memberships(id, seller_id)` (add `UNIQUE (id, seller_id)` on `seller_memberships` if absent) so an enrolment can never point at another seller's member.

- [ ] **Step 1: Failing test** — `phase2-m2b-schema.test.ts`: `creates both push tables with the spec unique key`; `refuses an enrolment whose membership belongs to another seller` (`23503`); `refuses a second delivery for the same enrolment and notification` (`23505`); `vendor_push_enabled defaults to false on a new settings version`; `runtime role cannot delete or truncate` (`42501`).
- [ ] **Step 2: Run, expect FAIL** — `npm run test:integration -- tests/integration/phase2-m2b-schema.test.ts`.
- [ ] **Step 3: Implement** the schema and migration; `npx prisma validate; npm run db:generate; npm run db:migrate`.
- [ ] **Step 4: Run, expect PASS** (same command plus `tests/integration/phase2-m2a-schema.test.ts`).
- [ ] **Step 5: Commit** — `git commit -m "db(phase2-m2b): add vendor push enrolment and delivery tables and the vendor push switch"`.

---

### Task 2: Isolated vendor worker, manifest and offline screen

**Files:** Create `src/pwa/vendor-worker.ts`, `src/pwa/vendor-offline.ts`, `src/pwa/vendor-offline.css`, `src/pwa/vendor-policy.ts`, `public/pwa/vendor.webmanifest`, `src/components/vendor/VendorAppRegistration.tsx`, `tests/unit/vendor-pwa-policy.test.ts`, `tests/e2e/vendor-pwa.spec.ts`. Modify `scripts/pwa-build.ts`, `.gitignore` (`public/vendor/sw.js`, `public/pwa/vendor-offline-*`), `eslint.config.mjs` (ignore the built file), `next.config.ts` (headers block lines 48–57), `src/proxy.ts` (line 110 special case and the `turnstileSurface` regex at line 102), `src/app/vendor/layout.tsx`, `tests/unit/proxy-csp.test.ts`, `tests/unit/shopper-pwa.test.ts` (private-path list).

**Interfaces:**
- Consumes: `buildPwa()` and its `bundle()` helper; `__SHELL__` define pattern; `GET /api/v1/vendor/app` (Task 3) for the support contact shown offline.
- Produces:
  ```ts
  // src/pwa/vendor-policy.ts
  export const VENDOR_CACHE_PREFIX = "bb-vendor-";
  export const VENDOR_SCOPE = "/vendor";
  export type VendorRequestKind = "SHELL_ASSET" | "NAVIGATION" | "NEVER_CACHE";
  export function vendorRequestKind(url: URL, headers: Headers, mode: RequestMode): VendorRequestKind;
  ```
  `buildPwa()` also writes `public/pwa/vendor-offline-<hash>.js/.css` and `public/vendor/sw.js` (define `__VENDOR_SHELL__`). The worker: on `install` caches only the shell files under `bb-vendor-<hash>`; on `activate` deletes older `bb-vendor-*` caches **only**; on navigation inside `/vendor` uses network-only and falls back to the offline screen when the network fails; never calls `registration.unregister()` on a shopper message; handles `push` and `notificationclick` (opens the payload path only if it starts with `/vendor`). `VendorAppRegistration` (client component, rendered in `src/app/vendor/layout.tsx`) calls `navigator.serviceWorker.register("/vendor/sw.js", { scope: "/vendor", updateViaCache: "none" })`. The manifest has `"id": "/vendor"`, `"start_url": "/vendor"`, `"scope": "/vendor"`, `"display": "standalone"`, name "BeautyBOX Seller" (founder may rename; list it as a question). The `/vendor` layout links it via `metadata.manifest`.
  Offline copy, verbatim from spec §7.1: "No internet connection. Check mobile data and tap Try again." with a "Try again" button and the Ops WhatsApp and phone links from `supportContact` (public business contact only).

- [ ] **Step 1: Failing tests.**
  - Unit `vendor-pwa-policy.test.ts`: `never caches vendor pages, API, RSC or media` (table: `/vendor`, `/vendor/settings`, `/api/v1/vendor/onboarding`, `/vendor?_rsc=1`, header `RSC: 1`, `/media/products/x.webp` → `NEVER_CACHE` or `NAVIGATION`, never `SHELL_ASSET`); `only hashed vendor shell files are shell assets`; `uses no shopper cache or database names` (built `public/vendor/sw.js` text contains neither `bb-public-` nor `beautybox-shop` nor `/api/v1/mobile-app`).
  - Unit `proxy-csp.test.ts`: `/vendor/sw.js gets worker headers, not the auth-surface no-store or session refresh`; `/shop-worker.js headers are unchanged`.
  - E2E `vendor-pwa.spec.ts` (`cspGuard`, `.filter({ visible: true })`): `registers /vendor/sw.js with scope /vendor` (response header `Service-Worker-Allowed: /vendor`); `shopper rollback leaves the vendor worker registered` (register shopper worker on `/`, register vendor worker on `/vendor`, post `BB_DISABLE` to the shopper controller, assert `getRegistration("/")` is undefined and `getRegistration("/vendor")` is defined); `caches hold only the offline shell after browsing` (Review Focus 2); `offline navigation shows the offline screen` (`context.setOffline(true)`, reload `/vendor`, assert the heading text and that `document.body.innerText` contains no email address).
- [ ] **Step 2: Run, expect FAIL** — `npm run test:unit -- tests/unit/vendor-pwa-policy.test.ts tests/unit/proxy-csp.test.ts; npm run test:e2e -- tests/e2e/vendor-pwa.spec.ts`.
- [ ] **Step 3: Implement** the files above; in `next.config.ts` add a headers entry for `/vendor/sw.js` (`Cache-Control: no-cache`, `Service-Worker-Allowed: /vendor`, `Content-Type: application/javascript; charset=utf-8`); in `src/proxy.ts` exclude `/vendor/sw.js` from `turnstileSurface`/`authSurface` and give it the same worker handling as `/shop-worker.js`.
- [ ] **Step 4: Run, expect PASS**, then `npm run test:e2e -- tests/e2e/shopper-pwa.spec.ts tests/e2e/csp.spec.ts` (shopper app unchanged).
- [ ] **Step 5: Commit** — `git commit -m "feat(phase2-m2b): add the isolated /vendor service worker, manifest and offline screen"`.

---

### Task 3: Vendor push enrolment and the real `VENDOR_PUSH_SEND`

**Files:** Create `src/modules/vendors/push.ts`, `src/app/api/v1/vendor/app/route.ts`, `src/app/api/v1/vendor/push/route.ts`, `tests/integration/phase2-m2b-vendor-push.test.ts`. Modify `src/modules/vendors/notifications.ts`, `src/modules/jobs/worker.ts`, `src/modules/jobs/deferred.ts`, `src/server/http/vendor-schemas.ts`, `src/modules/settings/admin.ts`, `src/server/http/staff-schemas.ts`, `src/components/staff/SettingsEditor.tsx`, `src/pwa/vendor-worker.ts`, `src/components/vendor/VendorAppRegistration.tsx`.

**Interfaces:**
- Consumes: `vapid()` (`src/modules/settings/mobile.ts:10`), `pushSubscription` zod schema, `allowedEndpoint()`, `deviceHash()` (private at `push.ts:65` today — export it, or use a vendor-prefixed `hashToken("vendor-push:" + …)` so shopper and vendor hashes of one browser differ), `encryptField`/`decryptField`, `sendAlert(subscription, payload, options): Promise<boolean>` (`src/adapters/push/web.ts`), `enqueueVendorNotification(tx, intent)`, `requireEligibleVendorContext(auth, opts)`, `enqueueJob`, `DEFERRED_JOB_TYPES` (M2a).
- Produces:
  ```ts
  export const VENDOR_PUSH_EVENTS: ReadonlySet<VendorNotificationEvent>; // VENDOR_ONBOARDING_SUBMITTED, VENDOR_APPROVED, VENDOR_REJECTED, VENDOR_SUSPENDED, VENDOR_RESUMED (M2c adds product decisions)
  export async function vendorAppConfig(): Promise<{ pushKey: string | null; support: { whatsapp: string | null; phone: string | null } }>; // pushKey only when vendorPushEnabled && vapid()
  export async function enrollVendorDevice(ctx: VendorContext, input: { subscription: PushSubscriptionInput }, requestId: string | null): Promise<{ enrolled: true }>;
  export async function revokeVendorDevice(ctx: VendorContext, input: { endpoint: string }, requestId: string | null): Promise<void>; // 404 if not this membership's
  export async function handleVendorPushSend(job: ClaimedJob): Promise<JobOutcome>;
  ```
  Push title and body reuse the existing English e-mail template subject and first sentence for that event (no new copy); the `path` is `/vendor`. `enqueueVendorNotification` additionally enqueues `VENDOR_PUSH_SEND` (key `vendor-push:<notificationId>`) when the event is in `VENDOR_PUSH_EVENTS`. The handler loads active enrolments of the seller, inserts a delivery row per enrolment with `ON CONFLICT DO NOTHING` before sending, marks `GONE` and sets `revoked_at` on `404`/`410`, and returns `DONE` when the switch is off or `vapid()` is null (nothing to do, recorded as `errorCode: "PUSH_OFF"` in the audit, not as a failure). `VENDOR_PUSH_SEND` leaves `DEFERRED_JOB_TYPES`.
  Routes: `GET /api/v1/vendor/app` (no session needed; zero-PII), `POST /api/v1/vendor/push` and `DELETE /api/v1/vendor/push` (vendor session, `allowDraft: true, allowPending: true`, rate-limited, idempotency key on `POST`).
  Settings: `vendorPushEnabled` in the staff settings schema and editor ("Seller app notifications"); move the role check in `updateSettings` before the `marketplaceEnabled` 422 (M1 nit).

- [ ] **Step 1: Failing tests** (`phase2-m2b-vendor-push.test.ts`, fake push adapter capturing calls):
  - `sends a vendor push with every shopper app switch off` (Review Focus 1, server half).
  - `does nothing while vendorPushEnabled is false or VAPID is missing` — job `SUCCEEDED`, zero deliveries, zero `sendAlert` calls.
  - `never pushes a step-up code or an MFA reset` — no `VENDOR_PUSH_SEND` job for `VENDOR_STEP_UP_OTP` or `VENDOR_MFA_RESET`.
  - `push payload has no personal data` — payload keys are exactly `title`, `body`, `path`; no `@`, digit run ≥ 4, `BB-` or `RWF` in any value.
  - `enrolling the same device twice keeps one row`; `a gone endpoint revokes the enrolment`; `a re-run job sends nothing twice` (delivery unique key).
  - `vendor B cannot revoke vendor A's device` (404, row unchanged); `staff session cannot call vendor push routes` (401/403).
  - `app config hides the push key while the switch is off`.
  - `a role without settings.write gets 403 before the marketplace 422` (nit).
- [ ] **Step 2: Run, expect FAIL** — `npm run test:integration -- tests/integration/phase2-m2b-vendor-push.test.ts`.
- [ ] **Step 3: Implement.** Worker: after registration, if `pushKey` is set and the seller taps "Turn on order alerts" (button on Home, Task 4), call `pushManager.subscribe` and `POST /api/v1/vendor/push`. Never ask for notification permission on page load.
- [ ] **Step 4: Run, expect PASS**; also `npm run test:unit -- tests/unit/job-handlers-exhaustive.test.ts` and `npm run test:e2e -- tests/e2e/vendor-pwa.spec.ts`.
- [ ] **Step 5: Commit** — `git commit -m "feat(phase2-m2b): enrol vendor devices and send vendor push independently of the shopper app"`.

---

### Task 4: The 5-tab vendor shell

**Files:** Create `src/components/vendor/VendorTabBar.tsx`, `VendorBackBar.tsx`, `src/app/vendor/(workspace)/orders/page.tsx`, `products/page.tsx`, `money/page.tsx`, `shop/page.tsx`, `tests/e2e/vendor-shell.spec.ts`. Modify `VendorShell.tsx` (the 3-item `NAV` at line 6), `VendorShellClient.tsx`, `labels.ts`, `Vendor.module.css`, `src/app/vendor/(workspace)/layout.tsx`, `page.tsx`.

**Interfaces:**
- Consumes: `vendorPageAccess(options)` (`src/server/vendor-page.ts:6`), existing `kyc` and `settings` pages.
- Produces: `VENDOR_TABS` in `labels.ts` — Home `/vendor`, Orders `/vendor/orders`, Products `/vendor/products`, Money `/vendor/money`, Shop `/vendor/shop` (Shop links to Documents `/vendor/kyc` and Shop settings `/vendor/settings`); `VendorTabBar({ items, waitingOrders }: { items: Tab[]; waitingOrders: number })` renders `aria-current="page"`, icon plus text, and the badge "99+" above 99 with accessible name "Orders, N waiting" (spec §7.1); `VendorBackBar({ href, label })`. `VendorShell` takes `chrome: "tabs" | "back"`; sub-screens (`/vendor/products/new`, `/vendor/products/[productId]`, `/vendor/orders/[orderId]` — M2c adds them) use `back`. Orders, Products and Money show plain empty states ("No orders yet", "No products yet", "No money yet"), with the exact wording in `labels.ts` for the founder to adjust; Home gains the "Turn on order alerts" button only when `pushKey` is set. CSS: `grid-template-columns: repeat(5, minmax(0, 1fr))`, `min-height: 56px`, `env(safe-area-inset-bottom)`, `overscroll-behavior-y: contain` on the shell.

- [ ] **Step 1: Failing E2E** — `vendor-shell.spec.ts`: `shows five tabs with the current one marked` (approved synthetic vendor via `bb_test_vendor` cookie); `fits at 320px and at 200% zoom with no horizontal overflow` (`scrollWidth <= innerWidth`); `French tab labels fit without clipping` (render the tab bar test route with `Accueil, Commandes, Produits, Revenus, Boutique`; every label's `scrollWidth <= clientWidth`); `badge reads 99+ and announces the waiting count`; `sub-screen hides the tab bar and shows a back bar`; `no Neza launcher on /vendor`; axe: zero critical or serious.
- [ ] **Step 2: Run, expect FAIL** — `npm run test:e2e -- tests/e2e/vendor-shell.spec.ts`.
- [ ] **Step 3: Implement** (the French-fit check uses a test-only page under `src/app/vendor/(workspace)/__tabs-fit/page.tsx` guarded by `APP_ENV === "test"`, or a component test if the e2e harness supports one — pick the existing pattern used by other e2e fit tests).
- [ ] **Step 4: Run, expect PASS**; also `tests/e2e/phase2-m1-onboarding.spec.ts` (navigation changes).
- [ ] **Step 5: Commit** — `git commit -m "feat(phase2-m2b): add the five-tab seller workspace with back bars on focused screens"`.

---

### Task 5: Seller Google sign-in (inert without founder keys)

**Files:** Create `src/modules/vendors/oauth.ts`, `src/app/api/v1/vendor/oauth/intent/route.ts`, `src/app/vendor/auth/callback/route.ts`, `src/components/vendor/GoogleSignInButton.tsx`, `tests/unit/vendor-auth-providers.test.ts`, `tests/integration/phase2-m2b-google-identity.test.ts`. Modify `src/server/env.ts`, `scripts/ops/vercel-env-push.ts` (KEYS allowlist), `src/adapters/auth/types.ts`, `src/adapters/auth/supabase.ts` (`authenticationMethods`), `src/adapters/auth/test.ts` (`x-test-vendor` gains a providers field), `src/modules/vendors/identity.ts` (`resolveVendor` line 117, `hasVendorMfa` line 110), `src/app/vendor/(auth)/sign-in/page.tsx`, `src/components/vendor/SellSignup.tsx`, `docs/SETUP.md`.

**Interfaces:**
- Consumes: `registerVendorAccount` checks (rate limit, `vendorSignupEnabled`, Turnstile `vendor_signup`, staff/seller email overlap, `assertVendorIdentityAvailable(tx, identity)`), `vendorAuthClient()` (`src/lib/supabase-browser.ts`), `@supabase/ssr` server client, Turnstile adapter.
- Produces:
  ```ts
  // env.ts
  VENDOR_GOOGLE_SIGN_IN: z.enum(["off", "on"]).default("off")
  // types.ts — VerifiedStaffClaims gains
  readonly oauthVerifiedAt?: Date | null;
  readonly providers?: readonly string[]; // from app_metadata.providers
  // identity.ts
  export function vendorFirstFactor(claims: VerifiedStaffClaims, googleEnabled: boolean): "password" | "google" | null;
  // oauth.ts
  export const OAUTH_INTENT_COOKIE = "bb_vendor_oauth";
  export async function startVendorOAuth(input: { purpose: "signin" | "signup"; turnstileToken: string }, meta: { remoteIp: string; requestId: string | null }): Promise<{ cookie: string }>; // signed, HttpOnly, SameSite=Lax, 10 minutes
  export async function completeVendorOAuth(auth: AuthInput, intentCookie: string | undefined, meta: { remoteIp: string; requestId: string | null }): Promise<{ redirectTo: "/vendor" | "/sell" | "/vendor/sign-in?error=no-account" | "/vendor/sign-in?error=not-allowed" }>;
  ```
  Rule (DR-161): a vendor first factor is `password`, or `oauth` when `VENDOR_GOOGLE_SIGN_IN=on` **and** `providers` includes `google` **and** contains nothing outside `{ "email", "google" }` **and** the membership's `signupMethod` is `GOOGLE` (founder decision: no automatic linking; a `PASSWORD` membership reached through Google gets `403` "Sign in with your e-mail and password."). `otp` is never a vendor factor. `hasVendorMfa` accepts `aal2` + first factor + `totp`, with the first-factor timestamp (`passwordVerifiedAt` or `oauthVerifiedAt`) after any MFA reset. Staff rules are unchanged (password + TOTP only). Sign-up through Google needs `vendorSignupEnabled`, a verified Turnstile token at intent time, an e-mail Google reports as verified, and passes the same staff/seller overlap checks; it creates the same `DRAFT` seller and membership as `registerVendorAccount`. The callback route exchanges the PKCE code, calls `completeVendorOAuth`, clears the intent cookie and redirects; it only redirects to the fixed paths above. The intent endpoint and callback return `404` while the flag is off. `docs/SETUP.md` lists what the founder must create (Google client per Supabase project, redirect URLs `https://<host>/vendor/auth/callback` for staging and live, provider enabled) without any secret value.

- [ ] **Step 1: Failing tests.**
  - Unit `vendor-auth-providers.test.ts`: table over `{amr, providers, flag}` → `vendorFirstFactor` result, including `otp` → `null`, `oauth`+`github` → `null`, `oauth`+`google`+flag off → `null`, `password` → `password`; `hasVendorMfa` with `oauth`+`totp` before and after a reset.
  - Integration `phase2-m2b-google-identity.test.ts` (TestVendorVerifier with providers): every case in Review Focus 3, plus `an existing password seller can sign in with Google once linked` (same `authUserId`, providers `["email","google"]`), `the callback refuses without a valid intent cookie`, `the intent endpoint is 404 while the flag is off`, `Google sign-up is refused while seller applications are closed`, `the callback never redirects outside the fixed list` (a `next=` parameter is ignored).
  - Unit `vercel-env-push` key list includes `VENDOR_GOOGLE_SIGN_IN` and it is not a secret.
- [ ] **Step 2: Run, expect FAIL** — `npm run test:unit -- tests/unit/vendor-auth-providers.test.ts; npm run test:integration -- tests/integration/phase2-m2b-google-identity.test.ts`.
- [ ] **Step 3: Implement.** Buttons ("Continue with Google", ≥ 48px, above "or use your email") render only when the flag is on; the click first completes Turnstile, posts the intent, then calls `signInWithOAuth({ provider: "google", options: { redirectTo: origin + "/vendor/auth/callback" } })`.
- [ ] **Step 4: Run, expect PASS**; plus `tests/integration/phase2-m1-idor.test.ts` and `tests/unit/turnstile-and-auth-amr.test.ts` unchanged.
- [ ] **Step 5: Commit** — `git commit -m "feat(phase2-m2b): add seller Google sign-in behind a switch with identity isolation tests"`.

---

### Task 6: `/sell` autosave and the M1 wizard fixes

**Files:** Create `src/lib/use-debounced-save.ts`, `tests/unit/use-debounced-save.test.ts`. Modify `src/components/vendor/SellWizard.tsx` (save at line 286; N1 at 391, 463; N5 at 436; N6 at 829), `StepUpDialog.tsx` (N2 at 82, 139, 152; N6 at 210; N7 on load), `OpeningHoursFields.tsx` (final-review N5, lines 31–42), `src/lib/vendor-onboarding-form.ts` (N1 at 363; N8 at 77–86; `REPAIR_LABEL`), `src/lib/vendor-mfa-flow.ts` (N3 at 47, 60), `src/lib/api-client.ts` (N3 at 74), `src/app/vendor/(auth)/mfa/page.tsx` (N4 at 127), `tests/unit/vendor-onboarding-form.test.ts` (case list at 509), `tests/e2e/phase2-m1-onboarding.spec.ts`.

**Interfaces:**
- Consumes: `PUT /api/v1/vendor/onboarding` with `expectedVersion` (existing), `GET /api/v1/vendor/step-up/active` (existing).
- Produces:
  ```ts
  export function useDebouncedSave<T>(input: { value: T; delayMs: number; save: (v: T, signal: AbortSignal) => Promise<void>; onConflict: () => Promise<void> }): { state: "idle" | "saving" | "saved" | "offline" | "error"; flush: () => Promise<void> };
  export const LOCAL_DRAFT_KEY = "bb-sell-draft";
  export function localDraftFields(draft: OnboardingDraft): LocalDraft; // excludes tin, phone, payout number, password, codes
  ```
  Delay 1,500 ms; one request in flight; a newer value cancels the older request; a `409` calls `onConflict` (reload the server draft, keep the focused field's text); the status line uses `role="status"` ("Saved", "Saving…", "Not saved — you are offline"). Each fix:
  - Task-8 N1: the repair message names only buttons that exist; one label map (remove the `REPAIR_LABEL` duplicate of `MISSING_LABEL`).
  - N2: after a failed resend, the expired code is shown as expired and the input is disabled with the reason.
  - N3: an `UNCERTAIN` 401/403 is treated as "could not check — try again", not as an MFA refusal.
  - N4: a failed sign-out shows a message and keeps the button.
  - N5: the follow-up GET has a 15-second timeout and a Retry.
  - N6: focus returns to the opener via Radix `onCloseAutoFocus`.
  - Final-review N5: the hours fieldset gets `aria-describedby` and the radios `aria-invalid` while the error shows; N7: step 4 asks `/vendor/step-up/active` on load and shows the open code's expiry time (Africa/Kigali); N8: `œ → oe`, `æ → ae`, `ß → ss`; nits: the link preview is in the field's `aria-describedby`, one "Shop web link" label.

- [ ] **Step 1: Failing tests** — unit: `debounces to one save per pause`, `cancels a stale request`, `calls onConflict on 409`, `local draft never holds secret fields`, `Cœur de Kigali gives coeur-de-kigali`, `Straße gives strasse`, `repair message names only existing buttons`, `uncertain 401 is not an MFA refusal`; e2e: `reload within 2 seconds restores the typed draft`, `409 reloads and keeps the field being typed`, `422 shows Fix buttons that move focus to the field`, `step 4 says a code is still open after reload`, `hours error is announced on the focused radio`.
- [ ] **Step 2: Run, expect FAIL** — `npm run test:unit -- tests/unit/use-debounced-save.test.ts tests/unit/vendor-onboarding-form.test.ts; npm run test:e2e -- tests/e2e/phase2-m1-onboarding.spec.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** — `git commit -m "feat(phase2-m2b): autosave unfinished seller applications and fix the deferred wizard findings"`.

---

### Task 7: Deferred M1 server minors

**Files:** Modify `src/adapters/registry.ts`, `src/server/env.ts`, `src/modules/staff/members.ts` (line 478), `src/modules/vendors/notifications.ts` (dedupe insert), `src/server/vendor-page.ts` (`clientAddress()` duplicate), `src/modules/vendors/identity.ts` (unused `requestId`), `scripts/contract/build-contract.mjs` (`payout.accountHolderName` `maxLength` 120 vs the server's 100); tests in `tests/unit/env.test.ts`, `tests/integration/staff.test.ts`, `tests/integration/phase2-m1-step-up-and-mfa.test.ts`.

**Interfaces:** Produces: fake Turnstile refused when `APP_ENV` is `production` **or** `staging` (unit: `serverEnv()` rejects `TURNSTILE_PROVIDER=fake` with `APP_ENV=staging`); staff membership e-mail comparison is case-insensitive (integration: granting `Seller@Example.com` when a seller holds `seller@example.com` is refused); a duplicate `dedupeKey` with different content returns a `DomainError("CONFLICT")` instead of a raw Prisma error; `clientAddress()` comes from one shared helper; contract and server agree on `maxLength: 100`.

- [ ] **Step 1: Failing tests** for each item above.
- [ ] **Step 2: Run, expect FAIL** — `npm run test:unit -- tests/unit/env.test.ts; npm run test:integration -- tests/integration/staff.test.ts tests/integration/phase2-m1-step-up-and-mfa.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS**; `node scripts/contract/build-contract.mjs; npm run contract:check`.
- [ ] **Step 5: Commit** — `git commit -m "fix(phase2-m2b): close deferred M1 server findings on Turnstile, e-mail matching and notifications"`.

---

### Task 8: Contract, verification and documentation

**Files:** `scripts/contract/build-contract.mjs`, `docs/api/API-Contract-v1.2.openapi.json`, `docs/CONTRACT-CHANGES.md`, `docs/DECISION-LOG.md`, `docs/PROGRESS.md`, `docs/DEPLOYMENT.md`, `docs/RELEASE-CHECKLIST.md`, `docs/TEST-EVIDENCE.md`, `docs/SHOPPER-PWA.md`, `AGENTS.md`.

- [ ] **Step 1: Contract CC-51** — add `GET /api/v1/vendor/app`, `POST`/`DELETE /api/v1/vendor/push`, `POST /api/v1/vendor/oauth/intent` (with `VendorSession` where needed), the `vendorPushEnabled` settings field and the `maxLength` fix; set `contract.info.version = "1.2.15"` and append the `v1.2.15: CC-51 …` description line; `node scripts/contract/build-contract.mjs; npm run contract:check`; add "## CC-51 — Seller app, push and Google sign-in (Phase 2 Milestone 2b)" to `docs/CONTRACT-CHANGES.md`.
- [ ] **Step 2: DR-037 run** — the M2a build against a local database migrated to M2b: `npm run test:integration`, `tests/e2e/purchase.spec.ts`, `tests/e2e/shopper-pwa.spec.ts`.
- [ ] **Step 3: Full verification** — `npm run verify; npm run build; npm run test:integration; npm run audit:optional; npm run test:e2e`.
- [ ] **Step 4: Decisions** — **DR-159** vendor app isolation (path, scope, cache prefix, never-cache list, offline screen, no shared shopper names); **DR-160** vendor push (own tables, `vendorPushEnabled` off by default, allowed events, zero-PII payload reusing e-mail copy, independent of shopper switches); **DR-161** seller Google sign-in (flag, provider rule, intent cookie, callback allowlist, sign-up rules); **DR-162** `/sell` autosave (1.5 s debounce, server is the source of truth, local copy holds no secret field).
- [ ] **Step 5: Documents** — DEPLOYMENT: M2b migration runbook (read-only plan lists only `20261216100000_phase2_m2b_vendor_push`), the fail-safe settings note, the rollback note (on the M2a build, `VENDOR_PUSH_SEND` jobs wait under its deferring handler and send after redeploy; the vendor worker stays registered and keeps showing the offline screen), the M1 nit (`sellers_kyc_holder_name` check missing from the M1 list), and the founder's Google set-up steps; SHOPPER-PWA: the vendor worker exists and is separate; RELEASE-CHECKLIST: migration item and P2-G2 row; TEST-EVIDENCE: dated entry with commit, commands, counts and **not run** (physical Android and iPhone, installed standalone `/vendor`, real push delivery, Google with real keys, hosted apply); PROGRESS; `AGENTS.md` numbering (next DR-163, next CC-52).
- [ ] **Step 6: Final check and commit** — `npm run verify; git diff --check`; `git commit -m "docs(phase2-m2b): record CC-51, DR-159 to DR-162 and the M2b runbook and evidence"`.

---

## Self-Review Checklist (Author Verified Before Handoff)

- [x] **Spec coverage:** §3.2 worker, manifest, never-cache rule and push tables (Tasks 1–3); §6.1 vendor `amr`, PKCE and callback allowlist (Task 5); §7.1 tabs, sub-screens, offline copy, tab-eviction autosave and OTP restore (Tasks 4, 6); §9.3 "Vendor Push works with Shopper PWA switches `false`" (Tasks 2–3); DR-154 Google (Task 5); M1 deferred N1, N5, N7, N8, Task-8 N1–N7 and server minors (Tasks 6–7). Composer drafts, photos, moderation and isolation tests are in M2c.
- [x] **Step scan:** each task has failing test, FAIL run, implement, PASS run, commit.
- [x] **Type consistency:** `vendorRequestKind`, `VENDOR_PUSH_EVENTS`, `handleVendorPushSend`, `vendorFirstFactor`, `startVendorOAuth`, `completeVendorOAuth`, `useDebouncedSave` match across Interfaces, steps and tests; `VENDOR_PUSH_SEND` and `DEFERRED_JOB_TYPES` come from M2a.
- [x] **Review Focus:** items 1–5 map to tests in Tasks 2/3, 2, 5, 3 and 6.
- [x] **Proportion:** signatures, test names and assertions; no bodies.
- [x] **Verified facts (origin `52be72f`):** shopper worker is `public/shop-worker.js` built from `src/pwa/worker.ts`, registered at `src/components/pwa/Mobile.tsx:170`, and `disable()` unregisters only its own registration; the proxy matcher covers every path except `_next/static`, `_next/image`, `icon.svg` and `favicon.ico`, and `/vendor/...` matches the Turnstile/auth-surface regex at `proxy.ts:102`; `next.config.ts` sets `Service-Worker-Allowed: /` only for `/shop-worker.js`; vendor notifications reuse e-mail templates at `notifications.ts:13-18`; `resolveVendor` refuses non-`password` sessions at `identity.ts:126`; no OAuth or `exchangeCodeForSession` code exists yet.
- [ ] **Not verified (needs real keys):** the exact `amr` and `app_metadata.providers` shape of a Supabase Google session. Supabase documents `amr` method `oauth` with the provider in `app_metadata`; confirm on staging with founder-created keys before closing P2-G2.
