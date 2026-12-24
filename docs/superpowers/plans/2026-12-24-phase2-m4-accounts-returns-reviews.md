# BeautyBOX Phase 2 — Milestone 4 (Shopper Accounts, Return Requests, Monthly Statements, Verified Reviews) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Tasks run in the parallel waves listed under "Execution", each in its own worktree.

**Goal:** Let a shopper sign in if they want to, keep and repeat their orders, ask for a return online and review what was delivered, and give each shop a monthly statement, without weakening guest checkout or private order access.

**Architecture:** Shopper sign-in is owned by the app: an e-mailed 6-digit code (or Google, later) opens a server-side `customer_sessions` row behind its own `bb_account` cookie, so a shopper session can never be read as a seller or staff session. An order joins an account only through an explicit, revocable claim. A return request is a new record that feeds the existing `acceptReturn` engine, statements are computed from the append-only seller ledger, and ratings are recomputed from verified-delivery reviews. M4 ships as two pull requests, **M4a** (accounts and statements) and **M4b** (returns and reviews), each with one additive migration and with new switches that start off.

**Tech Stack:** Next.js 16.4.6, React 19.3.1, TypeScript 6, Prisma 7.10.1, PostgreSQL, Vitest 4, Playwright 1.64 + axe. No new dependency.

**Spec:** [phase2 design](../specs/2026-12-14-phase2-marketplace-design.md): §1.2 goal 8, §4.3.E–F, §6.1, §7.0, §7.2, §9.3 (M4 row), §10. Later founder decisions DR-162, DR-172, DR-175 and DR-178 override it where they differ.

**Baseline:** `origin/main` `5371e00`; live build M3c `ade5391`. **IDs:** M4a uses DR-199 to DR-202 and CC-57 (`1.2.21`); M4b uses DR-203 to DR-205 and CC-58 (`1.2.22`). After M4: DR-206, CC-59.

## Decisions in this plan

| ID | Decision |
| --- | --- |
| DR-199 | **Shopper identity is owned by the app, not by a Supabase session.** This changes the mechanism in spec §6.1, not its rules. Reasons: Supabase keeps one session cookie per browser, so a shopper sign-in would replace a seller's; e-mailed codes would need public sign-up opened and the shared e-mail template changed; and a separate cookie makes "shopper denied on `/vendor`" true by construction. One verified e-mail address is one account. Google is built but off (`SHOPPER_GOOGLE_SIGN_IN=off`); it reads the identity through the existing exchange, then discards the Supabase session. If the address already has an account, one e-mailed code is needed to connect Google (no silent linking, as in DR-162). |
| DR-200 | **An order joins an account only by an explicit claim.** Proof is (a) live access in this browser (`orderAccess` returns `GUEST` or `ORDER_SESSION`), or (b) a code e-mailed to the order's own address. Order number plus phone only selects the order; it is never proof. The first claim wins. An order placed while signed in is saved to that account. A support reissue (DR-034) also ends the claim. |
| DR-201 | **Account data and deletion.** Up to 5 saved addresses and 200 favourites. Reorder adds what can be bought now, at today's price. Deletion needs the word `DELETE` and a fresh e-mailed code, and is refused while a paid order, refund or return is unfinished. Order records stay, as tax law requires. |
| DR-202 | **Monthly statement.** Computed on request from the append-only ledger, by Kigali calendar month of `created_at`. It is not a tax invoice and says so. |
| DR-203 | **Return requests.** Anyone who can open the order can ask, account or not. The 7 days are measured when the request is made, not when Ops inspects. An open request holds back only that shop's earnings from that order (question 2). Refunds still happen only through `acceptReturn`. No photo upload in M4; Ops inspects every item. |
| DR-204 | **Verified reviews.** One product review per delivered order line and one shop review per delivered slice, written from an account holding a claim on the order, within 90 days of delivery. Stars count at once; written text waits for a staff check (question 1). An average counts each customer once per product or shop, using their newest review. |
| DR-205 | **M4 platform gate.** WCAG 2.2 AA, 320–1440 px, 200% zoom, production CSP, PWA privacy, and the DR-037 check for both releases. |

## Questions for the founder

**Answered on 24 December 2026: the founder approved this plan with both recommendations, including the DR-199 sign-in change, and the parallel execution with a second-model review of each task.**

1. **Should written reviews be checked before they appear?** Recommended: yes. Stars count straight away; staff approve the words in Staff → Reviews. This keeps health claims, phone numbers and insults off product pages.
2. **While a return request is open, how much of the shop's payout waits?** Recommended: only that shop's earnings from that order. A whole-shop pause would let one shopper freeze a shop's income; Ops can still pause the whole payout for a real complaint (DR-185).

The plan is written for the recommended answers. A different answer changes only Task 7 (question 1) or Task 6 (question 2).

## Global Constraints

- **DR-037:** each migration is additive, runs in one transaction, takes its locks `NOWAIT` up front, and is applied to the hosted database before its merge. The previous live build must run against it. No new `JobType` or other value in an existing enum, so a rollback never meets an unknown value.
- **Switches:** `shopperAccountsEnabled`, `returnRequestsEnabled` and `reviewsEnabled` are new settings, `false` by default and omitted-means-unchanged on update. Agents never change hosted settings. `marketplaceEnabled` stays off.
- **Switch off means unchanged:** new pages answer 404 (`/orders` redirects to `/order-access`), new APIs answer 404, no new header link or button shows, and checkout runs the same queries as before.
- **Guest checkout stays (DR-090).** No step of cart, checkout, payment or tracking requires an account.
- **Identity:** a `bb_account` cookie is never read by `/staff`, `/vendor` or their APIs. A staff e-mail cannot open a shopper account. A seller may also have one.
- **No enumeration:** asking for a code gives the same answer for any address or order. A specific reason appears only after a correct code.
- **Codes:** 6 digits, 10 minutes, 5 attempts, single use, keyed hash only, bound to one purpose and to the requesting browser. Never logged.
- **Lock order (DR-011) with the new rows:** `order → … → customer_profile → order_claims`; reviews take `customer_profile → product → seller`. Return requests lock the order first.
- **Grants (DR-009):** `SELECT, INSERT, UPDATE` on every new table. `DELETE` only on `customer_addresses`, `customer_favorites`, `customer_codes` and `customer_sessions`.
- **Money:** `bigint`, whole RWF, shown as "RWF 5,000".
- **UI:** §7.0 baseline: targets ≥ 44 px, no inline `style`, icon plus text on status, `#24121A` on coral, `Africa/Kigali` dates, plain English, no arrows as text. Run ui-consistency:finding-patterns before each UI task.
- **Every mutation:** `assertSameOrigin`, `Idempotency-Key`, rate limit, audit row without personal data, `Cache-Control: private, no-store`.
- **Tests:** synthetic data and local PostgreSQL only; Playwright asserts on `.filter({ visible: true })`; never run integration and Playwright together in one worktree.
- **Commits:** `Joshuahobby <gashua02@gmail.com>`, no attribution trailers.
- **Before Next.js code:** read the matching guide in `node_modules/next/dist/docs/01-app/`.

## Review Focus

1. A shopper opens the code e-mail in another app, the browser tab reloads, and they return: the code box is still there and the code still works (Task 5).
2. Two people have the same order link and both press "Save to my account": exactly one succeeds, and the other reads why without learning who (Task 2).
3. A shopper asks on day 7 and Ops inspects on day 9: the return is accepted without an administrator override (Task 6).
4. A shopper signs out on a shared phone: the cart stays, but names, addresses, favourites and saved orders are gone, including with the Back button and offline (Task 5).
5. A reorder where every item is sold out: the cart is unchanged and the banner says so, instead of showing an empty success (Task 2).

---

# M4a — Accounts and statements

### Task 1: Schema, settings and shopper sign-in

**Files:**
- Create: `prisma/migrations/20261225000000_phase2_m4a_accounts/migration.sql`, `src/modules/customers/{identity,codes,google}.ts`, `src/server/http/customer.ts`, `src/app/api/v1/account/{codes,session}/route.ts`, `src/app/api/v1/account/google/intent/route.ts`, `src/app/login/google/callback/route.ts`
- Modify: `prisma/schema.prisma`, `src/modules/settings/admin.ts`, `src/server/http/staff-schemas.ts`, `src/server/env.ts`, `src/server/http/rate-limit.ts`, `src/modules/ops/housekeeping.ts`, `src/modules/staff/members.ts`, `src/modules/vendors/identity.ts`, `src/adapters/auth/{types,supabase,test}.ts` (`GoogleIdentity.subject`), `src/proxy.ts`, `src/app/robots.ts`
- Test: `tests/integration/phase2-m4a-identity.test.ts`, `tests/integration/phase2-m4a-schema.test.ts`, `tests/unit/proxy-csp.test.ts`

**Schema:**

| Table | Columns that matter |
| --- | --- |
| `customer_profiles` | `email` (lower case; unique where `deleted_at IS NULL`), `display_name?`, `google_subject?` unique, `supabase_user_id?`, `deleted_at?`, `version`. `CHECK`: a deleted row has no email, name, subject or Supabase id |
| `customer_sessions` | `customer_id`, `token_hash` unique, `method` (`EMAIL_CODE`/`GOOGLE`), `expires_at` (30 days, fixed), `revoked_at?` |
| `customer_codes` | `purpose` (`SIGN_IN`/`CLAIM_ORDER`/`DELETE_ACCOUNT`/`CONNECT_GOOGLE`), `email`, `browser_hash`, `customer_id?`, `order_id?`, `code_mac`, `attempts`, `expires_at`, `consumed_at?` |
| `order_claims` | `order_id`, `customer_id`, `proof` (`GUEST_SESSION`/`ORDER_SESSION`/`EMAIL_CODE`/`CHECKOUT`), `created_at`, `revoked_at?`, `revoked_reason?`; unique `(order_id) WHERE revoked_at IS NULL`; index `(customer_id, created_at DESC, id) WHERE revoked_at IS NULL` |
| `customer_addresses` | `customer_id`, `label`, `recipient_name`, `recipient_phone`, `lat`, `lng`, `landmark?`, `instructions?`, `is_default` (one per customer) |
| `customer_favorites` | primary key `(customer_id, product_id)`, `created_at` |
| `identity_deletion_reservations` | `supabase_user_id` unique, `email_hash`, `state` (`PENDING`/`DONE`/`KEPT_MEMBERSHIP`), `attempts`, `next_attempt_at` |
| `settings_versions` | `shopper_accounts_enabled boolean NOT NULL DEFAULT false` |

**Interfaces — produces:**

```ts
// src/modules/customers/identity.ts
export const ACCOUNT_COOKIE = "bb_account";
export type CustomerContext = Readonly<{ customerId: string; sessionId: string; email: string; displayName: string | null }>;
export function resolveCustomer(rawToken: string | null | undefined): Promise<CustomerContext | null>; // null while the switch is off
export function openCustomerSession(tx: Tx, customerId: string, method: "EMAIL_CODE" | "GOOGLE"): Promise<{ token: string; expiresAt: Date }>;
export function endCustomerSessions(tx: Tx, customerId: string, only?: { sessionId: string }): Promise<number>;
export function lockCustomer(tx: Tx, customerId: string): Promise<{ id: string; email: string } | null>; // null when deleted
// src/modules/customers/codes.ts
export type CodePurpose = "SIGN_IN" | "CLAIM_ORDER" | "DELETE_ACCOUNT" | "CONNECT_GOOGLE";
export function issueCode(input: { purpose: CodePurpose; email: string; browserToken: string; customerId?: string; orderId?: string }): Promise<{ codeId: string; expiresAt: Date; resendAfterSeconds: 60 }>;
export function verifyCode(input: { codeId: string; code: string; purpose: CodePurpose; browserToken: string }): Promise<CodeProof>; // counts the attempt in its own transaction
export function consumeCode(tx: Tx, proof: CodeProof): Promise<{ email: string; customerId: string | null; orderId: string | null }>;
// src/server/http/customer.ts
export function customerFrom(request: NextRequest): Promise<CustomerContext | null>;
export function requireCustomer(request: NextRequest): Promise<CustomerContext>; // 401 reason SESSION_ENDED
```

The two-step `verifyCode`/`consumeCode` pair follows `src/modules/vendors/step-up.ts`. The browser token is a 10-minute `HttpOnly` cookie `bb_code`. The e-mail is sent straight after the commit through `emailAdapter()`, not a job; `FAILED` answers `503 PROVIDER_UNAVAILABLE`, `UNKNOWN` tells the shopper to check their inbox.

- [ ] **Step 1: Write the failing tests.** `phase2-m4a-schema`: runtime grants per Global Constraints; the deleted-row `CHECK`; one active claim per order; one default address; `shopper_accounts_enabled` false on existing rows. `phase2-m4a-identity`:

```ts
it("signs in with an e-mailed code and creates one account per address")       // "A@x.rw" then "a@x.rw": 1 profile
it("answers the same 202 body for a new, known, staff and seller address")
it("refuses a wrong, expired, used, other-purpose or other-browser code")      // 401 PROOF_REJECTED each
it("locks a code after 5 wrong attempts, also under 10 parallel guesses")      // the right code then fails
it("tells a staff address to use another e-mail only after the right code")    // 403, no profile, no session
it("limits codes to 3 per address and 10 per network address in 15 minutes")
it("refuses a code request without a passed shopper_login security check")
it("never accepts bb_account on /vendor or /staff APIs")                       // 401 on one route of each
it("still refuses a Supabase otp session on /vendor")
it("asks for one code before connecting Google to an existing address")
it("discards the Supabase session after a Google sign-in")
it("refuses a staff grant for an active shopper's e-mail, and a seller or staff grant for a PENDING deletion reservation")
it("answers 404 on every account route while shopperAccountsEnabled is off")
```

  `proxy-csp`: `/login` allows Turnstile; `/login`, `/account/*` and `/orders*` are `private, no-store` and `noindex`; `/shop`, `/shops` and `/products/*` headers are unchanged.
- [ ] **Step 2: Run them.** `npx vitest run --project integration tests/integration/phase2-m4a-schema.test.ts tests/integration/phase2-m4a-identity.test.ts`. Expected: FAIL, tables and routes missing.
- [ ] **Step 3: Write the migration and models**, then `npm run db:generate`.
- [ ] **Step 4: Implement the modules, routes and settings.** Turning on `shopperAccountsEnabled` is refused on a hosted shop when e-mail is off or `TURNSTILE_PROVIDER` is not `cloudflare`. `SHOPPER_GOOGLE_SIGN_IN=on` has the same environment checks as `VENDOR_GOOGLE_SIGN_IN`. New limits: `customerCodeEmail` 3/900 s, `customerCodeAddress` 10/900 s, `customerCodeVerify` 15/3600 s, `account` 120/600 s. Housekeeping deletes codes a day after expiry and sessions 30 days after they end.
- [ ] **Step 5: Run the tests and `npm run verify`.** Expected: PASS.
- [ ] **Step 6: Commit** `feat(phase2-m4a): add shopper accounts schema and sign-in`.

### Task 2: Claims, order history and reorder

**Files:**
- Create: `src/modules/customers/{claims,orders}.ts`, `src/modules/cart/reorder.ts`, `src/app/api/v1/account/orders/route.ts`, `src/app/api/v1/account/claim-codes/route.ts`, `src/app/api/v1/account/claim-codes/[codeId]/verify/route.ts`, `src/app/api/v1/orders/[orderId]/{claim,reorder}/route.ts`
- Modify: `src/modules/orders/{access,private-links}.ts`, `src/server/http/session.ts`, `src/modules/payments/start-payment.ts`, `src/app/api/v1/checkouts/[checkoutId]/payments/route.ts`
- Test: `tests/integration/phase2-m4a-claims.test.ts`, `tests/integration/phase2-m4a-reorder.test.ts`

**Interfaces:**
- Consumes: `CustomerContext`, `lockCustomer`, `issueCode`, `verifyCode`, `consumeCode`.
- Produces:

```ts
export type OrderViewer = { guestSession: GuestSession | null; orderSessionTokens: string[]; customer: CustomerContext | null };
// orderAccess() may also return { via: "ACCOUNT"; expiresAt: Date }
export function claimOrder(customer: CustomerContext, orderId: string, viewer: OrderViewer, key: string): Promise<{ orderId: string }>;
export function requestClaimCode(customer: CustomerContext, input: { reference: string; phone: string }, browserToken: string): Promise<{ codeId: string; expiresAt: string }>;
export function claimWithCode(customer: CustomerContext, input: { codeId: string; code: string }, browserToken: string): Promise<{ orderId: string }>;
export function listCustomerOrders(customer: CustomerContext, viewer: OrderViewer, cursor: string | null): Promise<{ items: OrderSummary[]; nextCursor: string | null; onThisBrowser: OrderSummary[] }>; // 20 a page
export type ReorderResult = { cart: CartView; added: ReorderLine[]; adjusted: (ReorderLine & { reason: "PRICE_CHANGED" | "FEWER_LEFT" })[]; skipped: { title: string; reason: "SOLD_OUT" | "NO_LONGER_SOLD" }[] };
export function reorder(session: GuestSession, viewer: OrderViewer, orderId: string, input: { expectedVersion: number }, key: string): Promise<ReorderResult>;
```

`requestClaimCode` always returns a `codeId`; when nothing matches, or the order has no e-mail, it stores a code that can never verify and sends nothing. `ACCOUNT` access gives the same rights as `ORDER_SESSION`, not the "create a private link" right of the placing browser. `OrderSummary` has reference, date, state, total and up to 3 item titles: no address, phone or e-mail.

- [ ] **Step 1: Write the failing tests:**

```ts
it("saves an order only with live access in this browser")                       // stranger: 404, same body as an unknown order
it("lets exactly one of two parallel claims win")                                // the other: 409 "This order is already saved to another account."
it("never lists an order just because the account e-mail matches its address")
it("claims with the code sent to the order's address, never with number and phone alone")
it("gives an unmatched number the same answer as a matched one, and sends nothing")
it("ends the claim, links and sessions together on a support reissue")           // DR-034; then a new link can claim again
it("does not let a claim slip past a reissue running at the same time")          // Promise.all, 20 rounds
it("saves an order placed while signed in, once across payment retries")
it("still takes payment when the account was deleted during checkout")
it("pages 45 orders as 20, 20, 5 without repeats")
it("reorders at today's price and reports changed, fewer and missing items")
it("leaves the cart unchanged and reports it when every item is sold out")
it("never adds an item of a hidden or paused shop, and does not name the shop")
```

- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** `claimOrder` locks the order, proves access, locks the customer, then inserts. `revokeOrderAccess` also sets `revoked_at` with reason `ACCESS_REISSUED`. The checkout claim runs inside `upsertOrderSnapshot` only when the switch is on and a customer is present. Reorder reuses the locked cart write and `evaluateBasket`, and keeps the cap of 99 per line.
- [ ] **Step 4: Run the tests** plus `orders-refunds-access`, `phase2-m3b1-multi-checkout` and `phase2-m3b1-races`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(phase2-m4a): add order claims, history and reorder`.

### Task 3: Addresses, favourites and account deletion

**Files:**
- Create: `src/modules/customers/{addresses,favorites,deletion}.ts`, `src/app/api/v1/account/{profile,addresses,favorites,deletion-code,deletion}/route.ts`, `src/app/api/v1/account/addresses/[addressId]/route.ts`, `src/app/api/v1/account/favorites/[productId]/route.ts`
- Modify: `src/adapters/auth/admin.ts` (`deleteShopperUser(authUserId: string): Promise<void>`; 404 counts as done), `src/modules/ops/housekeeping.ts`
- Test: `tests/integration/phase2-m4a-account.test.ts`

**Interfaces — produces:** `listAddresses`, `saveAddress`, `removeAddress`, `listFavorites`, `favoriteIds`, `setFavorite(customer, productId, on: boolean)`, `deleteAccount(customer, input: { codeId: string; code: string; confirm: "DELETE" }, browserToken): Promise<void>` and `runIdentityDeletions(): Promise<{ done: number; kept: number }>`, each taking `CustomerContext` first except the last.

- [ ] **Step 1: Write the failing tests:**

```ts
it("never reads or writes another customer's address or favourite")              // 404 on each verb
it("refuses a sixth address and a pin outside Rwanda")
it("lists only favourites that can be seen in the shop now")                     // hidden shop: left out, comes back when visible
it("refuses deletion without the word DELETE or without a fresh DELETE_ACCOUNT code")
it("refuses deletion while a paid order, refund or return is unfinished")        // 409, names the order reference
it("clears every personal field, address, favourite, session, code and claim in one transaction, and keeps the order")
it("lets the same address open a new, empty account afterwards")
it("keeps the sign-in identity when it also owns a shop")                         // KEPT_MEMBERSHIP; /vendor still opens
it("never lets a seller sign-up and an identity deletion both succeed")           // Promise.all, 20 rounds
it("tries a failed provider deletion again, and treats 404 as done")
```

- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** An unpaid, abandoned order does not block deletion. A `PENDING` reservation is written only when `supabase_user_id` is set. The housekeeping run takes `lockPersonaGrants`, checks both membership tables, then calls the provider outside the transaction while the reservation keeps new memberships out. It handles at most one deletion a run, with a 5-second timeout, so it never holds up the job runner. A closed reservation keeps only a keyed hash of the address.
- [ ] **Step 4: Run the tests and commit** `feat(phase2-m4a): add saved addresses, favourites and account deletion`.

### Task 4: Monthly seller statements

Needs nothing from Tasks 1–3 and has no migration, so it runs in parallel from the start.

**Files:**
- Create: `src/modules/ledger/statements.ts`, `src/lib/csv.ts`, `src/app/api/v1/vendor/statements/route.ts`, `src/app/api/v1/vendor/statements/[month]/route.ts`, `src/app/api/v1/vendor/statements/[month]/csv/route.ts`, `src/app/api/v1/staff/vendors/[sellerId]/statements/[month]/csv/route.ts`, `src/app/vendor/(workspace)/(focused)/statements/[month]/page.tsx`, `src/components/vendor/VendorStatement.tsx` and `.module.css`
- Modify: `src/components/vendor/VendorMoneyView.tsx` (a "Monthly statements" list), `src/components/staff/VendorDetailClient.tsx` (month download, `payouts.read`)
- Test: `tests/unit/phase2-m4a-csv.test.ts`, `tests/integration/phase2-m4a-statements.test.ts`

**Interfaces — produces:**

```ts
export type StatementMonth = `${number}-${string}`; // "2026-12"
export function kigaliMonthRange(month: StatementMonth): { from: Date; to: Date }; // [from, to)
export function listStatementMonths(sellerId: string): Promise<{ month: StatementMonth; isOpen: boolean }[]>;
export function getStatement(sellerId: string, month: StatementMonth): Promise<SellerStatement>;
export type SellerStatement = { shopName: string; month: StatementMonth; isOpen: boolean; openingRwf: number;
  salesRwf: number; feesRwf: number; returnsRwf: number; collectionFeesRwf: number; deliveryRefundsRwf: number;
  adjustmentsRwf: number; payoutsRwf: number; closingRwf: number; lines: StatementLine[] };
export function csvDocument(rows: readonly (readonly (string | number)[])[]): string; // UTF-8 BOM, CRLF
```

- [ ] **Step 1: Write the failing tests:**

```ts
it("puts 31 December 23:59:59 and 1 January 00:00:00 Kigali in different months")
it("opens with the last closing balance and adds up exactly")   // opening + every total = closing = sellerBalances().totalRwf
it("shows a sale as gross and fee, and the two add up to the ledger earning")
it("shows a failed payout and its reversal as two lines")
it("answers 404 for a future month, a month before the first entry, and another shop")
it("never contains the shopper's name, phone, address, order id or order total")
it("escapes quotes, commas and line breaks, and neutralises cells starting with = + - @ tab")  // text cells only, never amounts
```

- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement the module, routes and page.** The page prints on A4 with `@media print` and a "Print or save as PDF" button. It reads "This is a record of your BeautyBOX sales and payouts. It is not a tax invoice." The running month is marked "So far this month". File name: `beautybox-statement-<shop web link>-2026-12.csv`.
- [ ] **Step 4: Check the plan** with `EXPLAIN (ANALYZE, BUFFERS)` on 20,000 synthetic entries: the seller-scoped index is used. Then run the tests and commit `feat(phase2-m4a): add monthly seller statements`.

### Task 5: Account screens, browser checks and M4a release

**Files:**
- Create: `src/app/(shop)/login/{page,LoginForm}.tsx`, `src/app/(shop)/account/{page,AccountView}.tsx`, `src/app/(shop)/orders/{page,OrderHistory}.tsx`, `src/components/account/{AccountProvider,FavoriteButton,CodeField,DeleteAccountDialog,ClaimOrder}.tsx`, `src/components/account/Account.module.css`, `tests/e2e/phase2-m4a-accounts.spec.ts`
- Modify: `src/components/layout/HeaderClient.tsx`, `src/components/vendor/{TurnstileWidget,GoogleSignInButton}.tsx` (shared use), `src/app/(shop)/orders/[orderId]/page.tsx`, `src/app/(shop)/cart/CartView.tsx`, `src/app/(shop)/checkout/CheckoutFlow.tsx`, `src/app/staff/(workspace)/settings/SettingsEditor.tsx`, `src/content/policies.ts` (privacy draft), `scripts/contract/build-contract.mjs`, `tests/integration/contract.test.ts`, `tests/unit/shopper-pwa.test.ts`

**Fixed behaviour and copy:**
- `/login`: "Continue with Google" first (≥ 48 px, only when on), "or sign in with email", one `inputmode="numeric" autocomplete="one-time-code"` field, submit never disabled for an invalid value, "Can't find it? Check Spam or Promotions.", a Retry when the security check does not load, and "Continue as guest". The code step survives a reload (`sessionStorage` keeps only `codeId` and its expiry).
- After sign-in the shopper goes only to `/account`, `/orders`, `/orders/<uuid>`, `/cart`, `/checkout` or `/products/<slug>`; anything else becomes `/account`.
- The header shows an account link only while the switch is on. It must fit at 320 px and from 1024 to 1440 px (DR-193).
- A readable cookie `bb_account_hint=1` tells the page to ask for the session, so guests cause no extra request. It proves nothing.
- `/orders` signed out: orders from this browser, "Find an order" and "Sign in". Signed in: history with "Load more", then "From this browser" with "Save to my account".
- Reorder opens `/cart` with a banner listing what was added, changed and left out.
- Checkout, signed in: pick a saved address (the server still checks area and fee), "Save this address", "This order will be saved to your account."
- Sign out: "Your cart stays on this device." It clears in-memory account data and reloads the page.

- [ ] **Step 1: Write the failing browser tests:** sign in by code with a reload in the middle; wrong code; guest purchase from start to finish with the switch on and no account; save an order, reissue, order gone; reorder with one sold-out item; address used at checkout; favourite kept after signing in; delete account; sign out, then Back and offline show nothing private; seller and shopper signed in together in one browser, each unaffected by the other's sign-out; switch off leaves no link and 404 pages. Each at 320, 390, 768 and 1440 px with axe, zero console and CSP errors.
- [ ] **Step 2: Build the screens** until they pass. PWA unit tests: `/login`, `/account`, `/orders` and `/api/v1/account/*` are never stored.
- [ ] **Step 3: Contract and copy.** Add CC-57, regenerate, `npm run contract:check`. Draft the privacy changes (account data, why, 30-day sign-in, deletion, what tax law keeps; replace "This checkout does not require a customer account" with wording that says accounts are optional) for the founder's approval before the switch goes on.
- [ ] **Step 4: DR-037 check.** Run the live M3c build against the migrated local database: guest purchase, reissue, staff sign-in, seller sign-in.
- [ ] **Step 5: Whole-branch review by a second model, fixes, then release:** docs (`AGENTS.md` numbering, PROGRESS, DECISION-LOG, CONTRACT-CHANGES, DEPLOYMENT, RELEASE-CHECKLIST, TEST-EVIDENCE), draft PR, CI, hosted migration plan showing `27 applied; 1 pending`, apply, merge commit, live revision check, docs follow-up.

---

# M4b — Return requests and verified reviews

### Task 6: Return requests

**Files:**
- Create: `prisma/migrations/20261228000000_phase2_m4b_returns_reviews/migration.sql` (also holds Task 7's tables), `src/modules/returns/requests.ts`, `src/app/api/v1/orders/[orderId]/return-requests/route.ts`, `src/app/api/v1/orders/[orderId]/return-requests/[requestId]/cancel/route.ts`, `src/app/api/v1/staff/return-requests/route.ts`, `src/app/api/v1/staff/return-requests/[requestId]/decision/route.ts`
- Modify: `src/modules/returns/returns.ts`, `src/modules/payouts/payouts.ts`, `src/modules/vendors/money.ts`, `src/modules/notifications/{intents,handler,email-templates}.ts`, `src/modules/ops/summary.ts`, `src/modules/customers/deletion.ts`
- Test: `tests/integration/phase2-m4b-schema.test.ts`, `tests/integration/phase2-m4b-return-requests.test.ts`

**Schema:** `return_requests` (`order_id`, `reason` ReturnReason, `sealed`, `details` ≤ 500, `state` `REQUESTED`/`APPROVED`/`COMPLETED`/`DECLINED`/`CANCELLED`, `staff_message?` ≤ 300, `decided_by_staff_id?`, `version`, timestamps; index `(state, created_at, id)`), `return_request_lines` (`request_id`, `order_line_id`, `quantity ≥ 1`), nullable `return_records.return_request_id`, and settings `return_requests_enabled` and `reviews_enabled`, both default false.

**Interfaces — produces:**

```ts
export function getReturnOptions(viewer: OrderViewer, orderId: string): Promise<ReturnOptions>; // returnable units, last day to ask, open and past requests
export function createReturnRequest(viewer: OrderViewer, orderId: string, input: { reason: ReturnReason; sealed: boolean; lines: { orderLineId: string; quantity: number }[]; details: string }, key: string): Promise<ReturnRequestView>;
export function cancelReturnRequest(viewer: OrderViewer, orderId: string, requestId: string, key: string): Promise<ReturnRequestView>;
export function decideReturnRequest(staff: StaffIdentity, requestId: string, input: { decision: "APPROVE" | "DECLINE" | "CLOSE"; message: string; expectedVersion: number }, key: string): Promise<ReturnRequestView>;
export function heldForReturnRequests(tx: Tx, sellerId: string): Promise<bigint>; // matured earnings of slices in an open request
// AcceptReturnInput gains: returnRequestId?: string
```

- [ ] **Step 1: Write the failing tests:**

```ts
it("accepts a request at 168 hours and refuses it one second later")
it("lets Operations record the return on day 9 for a request made on day 7")       // no ADMIN reason needed
it("still needs an ADMIN reason on day 9 without a request")
it("refuses a change of mind for an opened item, with the approved policy wording")
it("never lets open requests and recorded returns exceed the units delivered")     // two parallel requests: one wins
it("lets a guest with a private link ask, and answers 404 to anyone else")
it("estimates a broken bundle exactly as acceptReturn then refunds it")             // 3-item bundle, one unit back
it("shows a change of mind as the items' value less a collection fee of up to the delivery fee")
it("records one request through two returns when it mixes BeautyBOX and shop items")  // completes after the second
it("holds back only that shop's earnings from that order, and frees them when the request closes")
it("never reserves a payout that includes a held earning, under parallel load")
it("sends one e-mail per step and never puts the shopper's details in it")
it("blocks account deletion while a request is open")
```

- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** With `returnRequestId`, `acceptReturn` checks the request is open and on this order, measures the window at `request.createdAt`, limits quantities to what the request has left, and completes the request when every unit is recorded. The reason and sealed state recorded by Operations may differ from the shopper's. `CLOSE` ends an approved request whose items were not accepted, with a message. The estimate uses `unitAmounts`, `takeUnits` and `sumUnits`, never new arithmetic. `reservePayout` reads `heldForReturnRequests` after the seller lock. New order e-mails: `RETURN_REQUESTED`, `RETURN_APPROVED`, `RETURN_DECLINED`.
- [ ] **Step 4: Run the tests** plus `phase2-m3a-returns`, `phase2-m3a-payouts`, `phase2-m3a-races`, `phase2-m3b1-finance-carry`. Expected: PASS. Commit `feat(phase2-m4b): add shopper return requests`.

### Task 7: Verified reviews

Starts after Task 6's migration commit; the rest runs in parallel with Task 6.

**Files:**
- Create: `src/modules/reviews/{reviews,ratings,moderation}.ts`, `src/app/api/v1/orders/[orderId]/reviews/route.ts`, `src/app/api/v1/orders/[orderId]/reviews/{products,shops}/[targetId]/route.ts`, `src/app/api/v1/catalog/products/[slug]/reviews/route.ts`, `src/app/api/v1/shops/[slug]/reviews/route.ts`, `src/app/api/v1/reviews/[reviewId]/reports/route.ts`, `src/app/api/v1/staff/reviews/route.ts`, `src/app/api/v1/staff/reviews/[reviewId]/decision/route.ts`
- Modify: `src/modules/catalog` product serializers (`ratingCount`, `ratingAverage`), `src/modules/customers/deletion.ts`
- Test: `tests/integration/phase2-m4b-reviews.test.ts`

**Schema:** `product_reviews` (unique `order_line_id`, `product_id`) and `vendor_shop_reviews` (unique `vendor_order_id`, `seller_id`), each with `customer_id`, `stars` 1–5, `display_name?` ≤ 40, `body?` ≤ 1000, `rating_state` (`COUNTED`/`HELD`/`HIDDEN`), `text_state` (`NONE`/`PENDING`/`PUBLISHED`/`HIDDEN`), `flag?`, `version`, timestamps; and `review_reports` (exactly one review reference, `reason`, `reporter_hash`, unique per review and reporter).

**Interfaces — produces:**

```ts
export function getOrderReviews(customer: CustomerContext, orderId: string): Promise<ReviewableOrder>;
export function saveReview(customer: CustomerContext, orderId: string, target: { kind: "PRODUCT"; orderLineId: string } | { kind: "SHOP"; vendorOrderId: string }, input: { stars: 1 | 2 | 3 | 4 | 5; body?: string; displayName?: string; expectedVersion: number | null }, key: string): Promise<ReviewView>;
export function removeReview(customer: CustomerContext, reviewId: string, key: string): Promise<void>;
export function recomputeProductRating(tx: Tx, productId: string): Promise<void>; // locks the product, newest COUNTED review per customer
export function recomputeShopRating(tx: Tx, sellerId: string): Promise<void>;     // locks the seller
export function decideReview(staff: StaffIdentity, reviewId: string, input: { decision: "PUBLISH_TEXT" | "HIDE_TEXT" | "HIDE_REVIEW" | "RESTORE"; reason: string; expectedVersion: number }, key: string): Promise<void>; // reviews.moderate
```

- [ ] **Step 1: Write the failing tests:**

```ts
it("accepts a review only for a delivered line of an order saved to this account")  // paid, dispatched, cancelled slice, unclaimed: refused
it("refuses a review after 90 days, and one for units all returned as a change of mind")
it("refuses a review of your own shop")   // match on seller member e-mail or account, shop contact phone, order recipient or payer phone
it("holds a review by any other seller for staff")                                   // rating_state HELD, flag SELLER
it("counts one customer once per product however often they buy")                    // 10 orders x 5 stars: count 1, sum 5
it("keeps sum and count exact under 20 parallel saves, edits, removals and hides")   // equal to a fresh recompute
it("counts stars at once and shows text only after a staff check; an edit goes back to the check")
it("refuses phone numbers, e-mail addresses, links and order numbers in the text or name")
it("shows only the chosen name, the month and 'Verified purchase' in public")
it("keeps the stars and removes the words and name when the account is deleted")
it("takes one report per visitor and never hides a review by itself")
it("does not change the product version or the shop's updated time when a rating changes")
```

- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** Reuse `screen()` from `src/modules/neza/chat.ts` for contact details. Ratings are written with SQL that touches only the two rating columns. Public lists page by 10, newest first, and follow `isSellerSellable()`. Report reasons: "Not about this product", "Offensive", "Private information", "Looks fake", "Something else".
- [ ] **Step 4: Run the tests and commit** `feat(phase2-m4b): add verified reviews`.

### Task 8: Return and review screens, browser checks and M4b release

**Files:**
- Create: `src/app/(shop)/orders/[orderId]/{ReturnRequestDialog,ReviewDrawer}.tsx`, `src/components/market/{Reviews,ReportReviewDialog}.tsx`, `src/app/staff/(workspace)/returns/page.tsx`, `src/app/staff/(workspace)/reviews/page.tsx`, `src/components/staff/{ReturnRequestsPanel,ReviewsPanel}.tsx`, `tests/e2e/phase2-m4b-returns-reviews.spec.ts`
- Modify: `src/app/(shop)/orders/[orderId]/page.tsx`, `src/app/(shop)/products/[slug]/ProductExperience.tsx`, `src/app/(shop)/shops/[slug]/page.tsx`, `src/components/staff/{StaffShell,RecordReturnDialog}.tsx`, `src/components/vendor/VendorMoneyView.tsx`, `src/app/staff/(workspace)/settings/SettingsEditor.tsx`, `src/content/policies.ts` (returns and privacy drafts), `scripts/contract/build-contract.mjs`, `tests/integration/contract.test.ts`

**Fixed behaviour and copy:**
- Return, step by step: items and number, reason, "Is it still sealed?" (only for a change of mind), details, then a summary with "Estimated refund RWF 5,000" and "We confirm the amount after we check the items." Button: "Ask for a return". After that: "We'll contact you to arrange collection. Please keep the item and its packaging."
- After the 7 days the button is replaced by the last date and the Help link.
- Review drawer: stars as `role="radiogroup"` with a text label for each, optional words, optional name, one item at a time with "Skip". Signed out: "Sign in to write a review".
- No reviews: "No reviews yet" on a product, "New shop" on a shop. Never an empty star row.
- Staff → Returns: open requests, oldest first, cards below 768 px. "Record this return" opens the existing dialog filled from the request. Staff → Reviews: waiting for a check, reported, all.
- Seller money: "RWF 5,000 waits for a return request." No shopper details or reason text.

- [ ] **Step 1: Write the failing browser tests:** guest asks, staff approve, record and refund, and the shopper sees each state; a day-7 request recorded on day 9; decline with a message; review, staff check, public page, report, hide; self-review refused; keyboard-only stars; switches off show nothing. Same sizes, axe, CSP and console rules as Task 5.
- [ ] **Step 2: Build the screens** until they pass.
- [ ] **Step 3: Contract and copy.** Add CC-58 and regenerate. Draft the returns text (ask from the order page) and the privacy text on reviews for the founder's approval before the switches go on.
- [ ] **Step 4: DR-037 check** with the live M4a build on the M4b database: record a return, reserve a payout, view a product and a shop.
- [ ] **Step 5: Whole-branch review by a second model, fixes, then release** as in Task 5 step 5 (`28 applied; 1 pending`). Mark P2-G4 ready except for the founder items below.

---

## Execution

| Wave | Tasks in parallel | Ends when |
| --- | --- | --- |
| A | Task 1; Task 4 | Both reviewed and merged into `t3/phase2-m4` |
| B | Task 2; Task 3 | Both reviewed and merged; full integration suite passes |
| C | Task 5 | M4a live |
| D | Task 6; Task 7 after Task 6's migration commit | Both reviewed and merged into `t3/phase2-m4b` |
| E | Task 8 | M4b live |

- Wave D may start while Wave C is in review. Its branch is cut from `t3/phase2-m4` and brought up to `main` after M4a merges.
- Each task has its own worktree, `LOCAL_PG_PORT` (54401–54408) and `E2E_PORT` (3201–3208). At most two heavy test runs at once on this computer.
- Claude implements the identity, claim, money and review engines (Tasks 1, 2, 3, 6, 7); Claude or Antigravity builds Task 4 and the screens. The reviewer is always the other model family. **Changed for M4a on 24 December 2026:** Antigravity's quota ran out until about 28 December, so the founder chose fresh Claude reviewers, who did not write the code, for every M4a review, including the final one. Tasks 1, 2, 3 and 6 also get a security review against Global Constraints.
- The merge and hosted migration of each release wait for CI, as in M3.

## What only the founder can do

- Answer the two questions above and approve this plan, including DR-199's change from Supabase shopper sessions.
- **Before `shopperAccountsEnabled` goes on:** approve the privacy text; add Cloudflare Turnstile keys if the live shop has none (seller sign-up needs the same keys).
- **Before `returnRequestsEnabled` and `reviewsEnabled` go on:** approve the returns text and the e-mail wording.
- **Later, for Google:** the shared Google keys and `SHOPPER_GOOGLE_SIGN_IN`. E-mail codes do not need them.
- Ask the accountant whether the monthly fee also needs an EBM invoice; the statement does not replace one.
- Check M4 on one lower-powered Android phone and one iPhone (spec §10) before M4 is closed.

## Not in M4

Photo upload with a return request, seller replies to reviews, changing the account's e-mail address, a self-service data download (requests go through support, as the privacy notice says), SMS codes, loyalty points, and scheduling the return rider in the app.
