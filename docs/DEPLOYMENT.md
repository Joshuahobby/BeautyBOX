# BeautyBOX deployment

## Production and isolated staging — 15 December 2026 (DR-153)

**Until the split is verified, treat the existing staging hostname and settings file as live.** Never run staging bootstrap against the live database. The commands below supersede the historical deployment instructions further down.

| Branch | Founder-held file | APP_ENV | APP_ORIGIN | Database profile |
| --- | --- | --- | --- | --- |
| main | `.env.prod.local` | production | https://beautyboxmarket.com | PRODUCTION |
| staging | `.env.staging.local` | staging | https://staging.beautyboxmarket.com | STAGING |

Use the matching example as a checklist. Preserve the live keys and verify the production project before repurposing any staging file. Use separate credentials, a separate database and sandbox payments for isolated staging. Never put hosted credentials in files Next.js loads automatically. In particular, a production build loads `.env.production.local` before `.env.local`.

### Hosted migrations

Verify the database and profile before each command. Check the release checkout includes `20261215000000_phase2_m0_foundation`. Stop if the read-only plan lists unrelated migrations. Each apply runs **all** pending migrations, one transaction per migration. Repeat the read-only check after each apply.

**Step 0 — Pre-migration gate for live M0.** Confirm `X-Beautybox-Revision` on `beautyboxmarket.com` and check the read-only production plan. Expect only `20261215000000_phase2_m0_foundation`, plus `20261214000000_shopper_pwa` if PR #94’s migration is still unapplied. Stop on any other pending migration. Require local DR-037 compatibility evidence for the live build before production `--apply`. If live is older than `5f3437b`, run that exact revision’s integration, checkout and PWA checks locally against the M0 schema first. Stop on any unexplained failure.

**Step 1 — Hosted migration.** Use the applicable path below after Step 0 passes.

- **Before the split is verified**, the old `.env.staging.local` targets live `PRODUCTION`. Run `npm run hosted:migrate -- --legacy-prod-staging-file` read-only, then `npm run hosted:migrate -- --legacy-prod-staging-file --apply --confirm PRODUCTION` once authorized. Never bootstrap this database.
- **After the split (DR-153)**, use isolated `STAGING` first. Bootstrap a fresh isolated database with `npm run staging:bootstrap` so the migration tool can read `commerce.deployment_profile`. Run `npm run staging:migrate` read-only, then `npm run staging:migrate -- --apply --confirm STAGING` once authorized. After staging verification, run `npm run prod:migrate` read-only, then `npm run prod:migrate -- --apply --confirm PRODUCTION` once authorized.

Use the applicable path above with the matching owner key (`PRODUCTION_OWNER_DATABASE_URL` or `STAGING_OWNER_DATABASE_URL`) and database CA certificate. Production also accepts the old staging key as a fallback. The script checks the file, app environment, origin and database profile.

- **M0 migration window and rollback (`20261215000000_phase2_m0_foundation`):** the single transaction briefly locks live tables (`sellers`, `dispatch_locations`, `products`, `media_uploads`, `orders`, `fulfillments`, `settings_versions` and `staff_members`). The new foreign keys take a `SHARE ROW EXCLUSIVE` lock on `staff_members`. Apply it during a quiet window and allow one retry if the `5s` `lock_timeout` fires. Leave the additive schema in place on rollback. Phase 1 ignores the new columns, which allow nulls or have safe defaults, so no behavior change is expected before merge. On 15 December 2026, clean `origin/main` (`5f3437b`) against the local M0 schema passed 312/312 non-external integration tests, 7/7 `purchase.spec.ts` and 14/15 `shopper-pwa.spec.ts`. The identical `shopper-pwa.spec.ts:717` timeout on `5f3437b` and `132228f` confirms the failure is independent of M0 code (reproduced identically with `5f3437b` code against the M0-migrated schema before any database write). Step 0 confirms the live `X-Beautybox-Revision` before production apply and requires local compatibility checks for the exact revision if older than `5f3437b`. Phase 1 settings saves default marketplace switches to `false`. Both Phase 1 and M0 leave `orders.primary_seller_id` null on new orders until M2 dual-write. Repeat the backfill before M3b drops legacy constraints.
- **Step 2 — After applying M0 to production and before merging to `main`**, run this read-only catalog check on `PRODUCTION`. The migration adds `is_paused`, `status` and `type`. Require `COUNT(*) = 0`. If any published products would be hidden by `isSellerSellable()`, stop and investigate before merging.

  ```sql
  SELECT COUNT(*) FROM commerce.products p
  LEFT JOIN commerce.sellers s ON s.id = p.seller_id
  WHERE p.publish_state = 'PUBLISHED'
    AND (s.id IS NULL OR NOT (s.is_active AND NOT s.is_paused AND s.status = 'APPROVED' AND s.type = 'FIRST_PARTY'));
  ```

### Phase 2 Milestone 1: vendor onboarding (15 December 2026)

M1 adds migration `20261215120000_phase2_m1_vendor_onboarding`. The M1 build needs it, so apply it **before** merging M1 to `main`. **Applied to the hosted `PRODUCTION` database on 16 December 2026**, after steps 1 to 3 below passed ([evidence](TEST-EVIDENCE.md#phase-2-milestone-1-hosted-migration--16-december-2026)). The read-only plan now shows 20 applied and 0 pending. Isolated staging does not exist yet; apply it there when it is created. **[PR #98](https://github.com/Joshuahobby/BeautyBOX/pull/98) merged on 16 December 2026 (merge commit `52be72f`), and both shop hosts answered `X-Beautybox-Revision: 52be72f` that day.**

**Merging M1 opened new public pages on the live shop.** The live shop has had no access wall since 7 December 2026 (DR-098). Now that M1 is on `main`, anyone can open `/sell`, which shows "Seller applications are closed for now" while `vendorSignupEnabled` is off, and `/vendor/sign-in` with its password and second-factor pages. No one can apply until the founder opens applications.

What it changes:

- adds the job types `VENDOR_NOTIFICATION_SEND` and `KYC_PURGE`;
- drops the unique indexes `sellers_one_active` and `dispatch_locations_one_active` (one active dispatch location per seller is still enforced);
- adds five onboarding columns to `commerce.sellers` (including `kyc_holder_name`, the name on the ID or certificate) and `artifact_pages` to `commerce.seller_kyc_documents`;
- adds format checks for the shop web link, onboarding step, resubmission count, document page count, the name on the ID or certificate (`sellers_kyc_holder_name`, 2 to 100 characters), same-day cutoff and vendor notification state and channel;
- takes `TRUNCATE` on the marketplace tables away from the runtime role.

Before the hosted apply:

1. Confirm that the M0 migration is applied. PR #97 merged M0 into `main` on 15 December 2026; this record does not confirm the hosted apply or the M0 catalog check. If `20261215000000_phase2_m0_foundation` is still pending, complete Steps 0–2 above first. **Done on 16 December 2026:** M0 was already applied, and the catalog check returned 0.
2. Check DR-037 compatibility: run the live build's integration, checkout and PWA checks locally against a database with the M1 migration applied. Read the live build from `X-Beautybox-Revision`. **Done on 16 December 2026 for `6a225a5`:** integration had 325 passed and only the expected failure below; checkout and shopper app had 22 of 22 passed. One test is expected to fail if the live build is M0 (`6a225a5`): `preserves Phase 1 uniqueness alongside per-seller locations and sequenced fulfillments` in `tests/integration/phase2-m0-schema.test.ts`. It requires the unique indexes `sellers_one_active` and `dispatch_locations_one_active`, and M1 drops both on purpose so that there can be more than one seller. Treat any other failure as a compatibility problem.
3. Run these read-only queries on the target database. Both must return no rows, or the migration rolls back:

   ```sql
   SELECT id, slug FROM commerce.sellers
   WHERE slug IS NOT NULL AND NOT (char_length(slug) BETWEEN 3 AND 60 AND slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$');

   SELECT version, same_day_cutoff_kigali FROM commerce.settings_versions
   WHERE same_day_cutoff_kigali !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$';
   ```

Apply it with the hosted migration runbook above. Run each command read-only first and check that the plan lists only `20261215120000_phase2_m1_vendor_onboarding`; stop on anything else.

The new checks take a brief exclusive lock on `commerce.sellers` and `commerce.settings_versions`. Apply in a quiet window and allow one retry if the 5-second `lock_timeout` fires: a failed apply rolls back and changes nothing.

The M1 migration file changed on 16 December 2026, before any hosted apply. A local database that applied the earlier file must be rebuilt (`npm run setup:local -- --reset` recreates the development and test databases from empty).

| Target | Read-only plan | Apply, once authorized |
| --- | --- | --- |
| Isolated staging (first) | `npm run staging:migrate` | `npm run staging:migrate -- --apply --confirm STAGING` |
| Production after the split | `npm run prod:migrate` | `npm run prod:migrate -- --apply --confirm PRODUCTION` |
| Production before the split is verified | `npm run hosted:migrate -- --legacy-prod-staging-file` | `npm run hosted:migrate -- --legacy-prod-staging-file --apply --confirm PRODUCTION` |

**Rollback.** Leave the schema in place. Earlier builds ignore the new columns. While `vendorSignupEnabled` is off, no second seller and no vendor job is created. After sellers have applied, the two dropped indexes cannot be recreated.

Vendor jobs cannot be emptied from the queue before a rollback: `KYC_PURGE` jobs, which delete identity documents from storage, are due up to 90 days ahead. A build older than M1 has no handler for them or for `VENDOR_NOTIFICATION_SEND`. From the code (not tried), it sets each such job that falls due to `NEEDS_REVIEW` with error `NO_HANDLER` and does nothing else with it, so the document stays in storage. There is no staff screen or script that queues these jobs again. The operator:

1. Before the rollback, turns `vendorSignupEnabled` off and notes what is waiting:

   ```sql
   SELECT type, state, count(*), min(due_at), max(due_at) FROM commerce.outbox_jobs
   WHERE type IN ('VENDOR_NOTIFICATION_SEND', 'KYC_PURGE') AND state <> 'SUCCEEDED'
   GROUP BY type, state ORDER BY type, state;
   ```

2. On the older build, leaves the parked jobs alone. No applicant e-mail is sent and no document is purged during that time.
3. After returning to M1 or later, queues the parked jobs again. This is direct SQL on the hosted database, so it needs the founder's approval first:

   ```sql
   UPDATE commerce.outbox_jobs
   SET state = 'RETRY_DUE', due_at = now(), lease_until = NULL, lease_owner = NULL, updated_at = now()
   WHERE state = 'NEEDS_REVIEW' AND last_error_code = 'NO_HANDLER'
     AND type IN ('VENDOR_NOTIFICATION_SEND', 'KYC_PURGE');
   ```

#### Staging prerequisites for M1

Set these up on isolated staging before anyone tries `/sell` there. None has been provisioned.

1. **Storage buckets (founder).** In the staging Supabase project create two private buckets with no storage policies: `kyc-quarantine` (JPEG, PNG, WebP and PDF, 10 MB) and `kyc-reviewed` (PNG, 10 MB). Keep them separate from `private-media` and `product-photos`. `SUPABASE_KYC_QUARANTINE_BUCKET` and `SUPABASE_KYC_REVIEWED_BUCKET` override the names.
2. **Turnstile (founder).** Create a widget for the staging hostname. Set `TURNSTILE_PROVIDER=cloudflare`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY` (read at build time) and `TURNSTILE_SECRET_KEY`.
3. **PDF flattener (founder to choose and host).** Set `PDF_FLATTENER_PROVIDER=http`, `PDF_FLATTENER_URL` (HTTPS) and `PDF_FLATTENER_SECRET`. The request and response format is in `src/adapters/pdf/http.ts`: it takes a base64 PDF and returns up to 10 PNG pages.
4. **Push the settings.** Fill in the eight variables from steps 1 to 3 in `.env.staging.local`; `scripts/ops/vercel-env-push.ts` sends them. It warns, by name only, about any setting in the file that it does not know and therefore does not send. Read that warning in the dry run. Without the variables, a hosted shop leaves Turnstile `disabled` (seller sign-up answers that the check is unavailable; the shop keeps working) and an explicit `TURNSTILE_PROVIDER=fake` is refused on staging and production (M2b Task 5). Without the flattener settings, staging turns every PDF into a blank page. Production refuses the simulated providers.
5. **Supabase Auth (founder).** Turn "Confirm email" on. Check the "Confirm signup" and "Reset password" e-mail templates, and add the redirect URLs `https://staging.beautyboxmarket.com/vendor` and `https://staging.beautyboxmarket.com/vendor/reset-password`. Keep TOTP enabled. Configure custom SMTP: the built-in sender is rate-limited and only reaches members of the Supabase team.
6. **Verification codes and notices.** Set `EMAIL_PROVIDER=resend` with `RESEND_API_KEY`, and turn "Customer messages" on in Staff → Settings. With it off, or with no e-mail provider, the app refuses a code request with `503 PROVIDER_UNAVAILABLE` and says that nothing was sent. Seller notices raised meanwhile are marked failed and are not sent later. A code is sent straight after the request; a send that fails is retried by the job scheduler, so staging needs one calling `/api/v1/internal/jobs/run` every minute. Use only addresses the founder controls.
7. **Open applications** in Staff → Settings only for a rehearsal. `marketplaceEnabled` stays locked off. Sign-up and the first three steps can be rehearsed. Sending an application is refused until the Seller Agreement text is published; version `2026-12-v1` is published once the Seller Agreement branch (DR-211) is merged, and from then on a rehearsal can send an application. `SELLER_AGREEMENT_TEST_FILE` is for automated tests only: the settings check rejects it unless `APP_ENV=test`.
8. **Access wall.** While `SITE_GATE=on`, `/sell`, `/vendor` and `/api/v1/vendor/**` need the pre-launch access code. Where the wall is off, as on the live shop, those pages are public and `vendorSignupEnabled` is what keeps applications closed. Opening them to outside sellers is a founder decision.
9. **Account recovery.** Rehearse vendor MFA recovery on staging: a staff member starts it, the seller's sessions are revoked, the seller registers a new factor, and vendor access stays blocked until that is done. This has not been run against real Supabase Auth.

### Phase 2 Milestone 2a: order slices (16 December 2026)

M2a adds migration `20261216000000_phase2_m2a_vendor_orders` (DR-155 to DR-158). The M2a build writes to the new table on every checkout, so apply the migration **before** merging M2a to `main`. **It was applied to the hosted (`PRODUCTION`) database on 16 December 2026, before the merge**; the steps below are marked with what was done, and stay as the instructions for other targets such as isolated staging ([evidence](TEST-EVIDENCE.md#phase-2-milestone-2a-hosted-migration--16-december-2026)). Nothing changes for shoppers or staff, and `marketplaceEnabled` stays off.

What it changes:

- adds the table `commerce.vendor_orders` (one first-party slice per order revision), its enum `VendorOrderState`, its checks and indexes, and `SELECT, INSERT, UPDATE` on it for the runtime role (DR-009);
- adds the `BEFORE INSERT` trigger `orders_fill_primary_seller` on `commerce.orders`, which copies `seller_id` into an empty `primary_seller_id`, and backfills existing orders once;
- adds the job types `VENDOR_PUSH_SEND`, `MEDIA_PUBLIC_SYNC_BATCH`, `VENDOR_ORDER_SLA_CHECK` and `VENDOR_PAYOUT_EXECUTE`. Nothing enqueues them yet.

It adds no foreign key from `order_lines` to `vendor_orders` and writes no slices for existing orders; both are M3a work.

Before the hosted apply:

1. Check DR-037 compatibility: run the live build's integration, checkout and shopper app checks locally against a database with the M2a migration applied. Read the live build from `X-Beautybox-Revision`. **Done on 16 December 2026 for `52be72f`** (the M1 merge), with the results in [TEST-EVIDENCE.md](TEST-EVIDENCE.md#phase-2-milestone-2a-order-slices-and-forward-job-types--16-december-2026). If the live build is different when you apply, repeat the check for that revision first. **On 16 December 2026, before the hosted apply, both shop hosts still answered `52be72f074043670c3b0112904727d66c3652451`.**
2. Run the read-only plan from a checkout of the M2a branch, updated from `main`. It must report 20 applied and list **only** `20261216000000_phase2_m2a_vendor_orders` as pending. Stop on anything else. **Done on 16 December 2026 from `6d8a8da` (up to date with `origin/main` `52be72f`): profile `PRODUCTION`, 20 applied, 1 pending, that migration.**

| Target | Read-only plan | Apply, once authorized |
| --- | --- | --- |
| Production before the split is verified | `npm run hosted:migrate -- --legacy-prod-staging-file` | `npm run hosted:migrate -- --legacy-prod-staging-file --apply --confirm PRODUCTION` |
| Isolated staging (when it exists) | `npm run staging:migrate` | `npm run staging:migrate -- --apply --confirm STAGING` |
| Production after the split | `npm run prod:migrate` | `npm run prod:migrate -- --apply --confirm PRODUCTION` |

The migration runs in one transaction. The trigger, the backfill and the new foreign keys take brief locks on `commerce.orders` and `commerce.sellers`, so a checkout that starts at that moment waits. Apply in a quiet window and allow one retry if the 5-second `lock_timeout` fires: a failed apply rolls back and changes nothing.

**Applied on 16 December 2026** with the `PRODUCTION` row above: `applied 20261216000000_phase2_m2a_vendor_orders`.

After the apply, before merging, run these read-only checks on the same database (**done on 16 December 2026, in a `READ ONLY` transaction: both returned 0, the profile was `PRODUCTION`, `orders` held 10 rows, the trigger `orders_fill_primary_seller` was present and all four new job types were present**):

```sql
SELECT count(*) FROM commerce.orders WHERE primary_seller_id IS NULL;  -- must be 0
SELECT count(*) FROM commerce.vendor_orders;                           -- must be 0 before the M2a deploy
```

Then repeat the read-only plan: 21 applied, 0 pending (**done on 16 December 2026**). A non-zero `vendor_orders` count before the deploy means something other than the M2a build is writing slices: stop and investigate. After the deploy, confirm `X-Beautybox-Revision` on both shop hosts; from then on each new checkout adds one slice per order revision.

**Rollback.** Leave the schema in place. The M1 build ignores the table, the trigger and the new job types, and the trigger keeps `primary_seller_id` filled for orders the M1 build creates. Orders created or retried by the M1 build after a rollback have no slice for that revision until M3a's backfill. Back on M2a, a state change to such an order finds no slice for its revision and changes nothing, and a new payment attempt that writes a new revision gets its slice as usual. A slice that fell behind its order during a rollback is set to match it by the next M2a write of that order row, under the locks that write already holds:

- every staff order command, including cancellation and commands that change no state;
- every verified payment outcome that writes the order: a success (paid, on hold or after cancellation), an amount mismatch, and a verified failure that marks the order unpaid. A late payment for an order the M1 build cancelled therefore leaves its slice `CANCELLED_BEFORE_PICKUP`, with the same receipt and refund case as before.

When the slice table does not allow that direct move, the change is also recorded as `VENDOR_ORDER_SLICE_RECONCILED` in the audit log (DR-156); an allowed move is not audited. Nothing else repairs a slice: not a repeated payment outcome, a failure after a success, an extra or superseded collection on an order that needs no change, a reservation expiry, a refund or a private-link change. A slice that lags behind and is reached by none of the writes above stays as it is: M3a's reconciliation must compare every current slice with its order, not only add the missing ones. No job of the four new types exists, so a rollback parks nothing.

### Phase 2 Milestone 2b: seller app, push and Google sign-in (17 December 2026)

M2b adds migration `20261216100000_phase2_m2b_vendor_push` (DR-160 to DR-163, contract CC-51). The M2b build reads the new setting and tables on every settings read and every seller notice, so apply the migration **before** merging M2b to `main`. **Applied to the hosted `PRODUCTION` database on 17 December 2026, before the merge,** with the live build still `cb20706`. The read-only plan listed only this migration as pending, the post-apply checks below all passed and the re-run plan reported 22 applied, 0 pending ([evidence](TEST-EVIDENCE.md#phase-2-milestone-2b-hosted-migration--17-december-2026)). Nothing changes for shoppers. `marketplaceEnabled`, `vendorSignupEnabled`, `vendorPushEnabled`, `VENDOR_GOOGLE_SIGN_IN` and the five shopper app switches all stay off.

What it changes:

- adds `settings_versions.vendor_push_enabled` (`boolean NOT NULL DEFAULT false`);
- adds `seller_memberships.signup_method` (`text`, default `'PASSWORD'`, check `PASSWORD` or `GOOGLE` or null). The constant default fills every existing membership with `PASSWORD` without rewriting the table;
- adds the unique indexes `seller_memberships_id_seller_id_key` and `vendor_notifications_id_seller_id_key`, so that every push row carries its seller in its foreign keys;
- adds the tables `commerce.vendor_push_enrollments` (one row per member and browser, the subscription stored encrypted and cleared when stopped) and `commerce.vendor_push_deliveries` (one row per enrolment and notice), with their checks, indexes and `SELECT, INSERT, UPDATE` for the runtime role, and no `DELETE` or `TRUNCATE` (DR-009).

It adds no job type: `VENDOR_PUSH_SEND` already exists from M2a (DR-158).

Before the hosted apply:

1. Check DR-037 compatibility: run the live build's integration, checkout and shopper app checks locally against a database with the M2b migration applied. Read the live build from `X-Beautybox-Revision`. **Done on 17 December 2026 for `cb20706`** (the live build since the 404 page work): integration 552 passed, 8 skipped, 0 failed, the same as that build's own baseline; checkout (`purchase.spec.ts`) 7 of 7; shopper app (`shopper-pwa.spec.ts`) 14 of 15, the one failure being the known Windows-only `shopper-pwa.spec.ts:717` ([#96](https://github.com/Joshuahobby/BeautyBOX/issues/96)), which writes no order ([evidence](TEST-EVIDENCE.md#phase-2-milestone-2b-seller-app-push-google-sign-in-and-autosave--17-december-2026)). If the live build is different when you apply, repeat the check for that revision first.
2. Run the read-only plan from a checkout of the M2b branch, updated from `main`. It must report 21 applied and list **only** `20261216100000_phase2_m2b_vendor_push` as pending. Stop on anything else, for example PR #3's `20261101000000`.

| Target | Read-only plan | Apply, once authorized |
| --- | --- | --- |
| Production before the split is verified | `npm run hosted:migrate -- --legacy-prod-staging-file` | `npm run hosted:migrate -- --legacy-prod-staging-file --apply --confirm PRODUCTION` |
| Isolated staging (when it exists) | `npm run staging:migrate` | `npm run staging:migrate -- --apply --confirm STAGING` |
| Production after the split | `npm run prod:migrate` | `npm run prod:migrate -- --apply --confirm PRODUCTION` |

The migration runs in one transaction. The two `ALTER TABLE` statements take a brief `ACCESS EXCLUSIVE` lock on `commerce.settings_versions` and `commerce.seller_memberships` (the new check on `seller_memberships` reads every row under that lock). The two index builds take a `SHARE` lock on `seller_memberships` and `vendor_notifications`. Settings reads, checkout and seller sign-in wait for that moment. Apply in a quiet window and allow one retry if the 5-second `lock_timeout` fires: a failed apply rolls back and changes nothing.

After the apply, before merging, run these read-only checks on the same database:

```sql
SELECT count(*) FROM commerce.vendor_push_enrollments;                                          -- must be 0
SELECT count(*) FROM commerce.vendor_push_deliveries;                                           -- must be 0
SELECT count(*) FROM commerce.seller_memberships WHERE signup_method IS DISTINCT FROM 'PASSWORD'; -- must be 0
SELECT vendor_push_enabled FROM commerce.settings_versions ORDER BY version DESC LIMIT 1;        -- must be false
```

Then repeat the read-only plan: 22 applied, 0 pending. After the deploy, confirm `X-Beautybox-Revision` on both shop hosts, then check that `/vendor/sw.js` answers with `Service-Worker-Allowed: /vendor` and that `GET /api/v1/vendor/app` answers `"pushKey": null`.

**Older builds saving settings (fail-safe).** The M2a build does not know `vendor_push_enabled`. When it saves Staff → Settings, the new settings version gets the column default, `false`, so seller push turns off and stays off until someone turns it on again on the M2b build. Nothing turns it on by accident.

**Rollback to the M2a build.** Leave the schema in place; the M2a build ignores the new column and tables.

- `VENDOR_PUSH_SEND` jobs that are still queued go back to M2a's deferring handler (DR-158): each waits as `RETRY_DUE` with `HANDLER_NOT_ENABLED` and is tried again every 6 hours. Nothing is sent and nothing raises an alert. After the M2b build is redeployed, the first claim of each parked job starts a fresh attempt count and sends it, so an alert can arrive up to 6 hours late. The M2a build lacks M2b's queue fairness, so a large backlog of parked jobs could delay other jobs; while `vendorPushEnabled` is off, each push job finishes at once, so turn seller push off before a rollback and the backlog stays empty.
- Installed seller apps keep their worker. The M2a build serves no `/vendor/sw.js`, and a browser that fails an update check keeps the worker it has. It keeps showing the offline screen when there is no network and keeps every private page uncached. `GET /api/v1/vendor/app` answers 404 on M2a, so the seller app offers no alerts.
- Google sellers cannot sign in on the M2a build, which refuses every `oauth` session (DR-154). While `VENDOR_GOOGLE_SIGN_IN` has never been on, there are none.

**Seller push limits.** A member has at most 5 active browsers, and one notice reaches at most 25 active browsers of a seller, most recently seen first. **A seller with more than 25 active browsers stops getting alerts on the extra ones** (the least recently seen), without any message. With one owner per shop in M2b this cannot happen; it matters only once shops have several members.

**Turning seller push on (later, founder decision).** Seller push reuses the shopper VAPID keys (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`), so it needs no new key once those are set. Keep `vendorPushEnabled` off until a physical Android phone and a physical iPhone have received a seller alert from the installed `/vendor` app (P2-G2). Check that signing out stops application and shop updates on that phone. Sign-out attempts to revoke and unsubscribe this browser within three seconds. Confirm the session ended before handing over a shared phone.

#### Seller Google sign-in set-up (founder)

Google sign-in stays off until `VENDOR_GOOGLE_SIGN_IN=on`. The founder creates every key; engineering never does. Once per Supabase project (isolated staging and live each have their own), as in [SETUP.md](SETUP.md#seller-google-sign-in-off-until-the-founder-sets-it-up):

**Before activation (P2-G2)**, complete the staging split. Use one host per `APP_ORIGIN` for the sign-in page, Turnstile hostname and callback. Supabase must allow Google to create a user while public password self-sign-up stays closed. Disabling all sign-ups also blocks first-time Google applicants. One option for approval is to enable sign-ups with a before-user-created hook that allows only Google for public creation. Preserve the existing admin provisioning path. Verify this on isolated staging with a new synthetic address before enabling Google on the live shop. Check that the first application creates one draft, the callback keeps the `attempt` query on the exact allowed path, and public password registration is still refused. Keep Google off if any check fails.

1. In Google Cloud, create an OAuth client of type "Web application". Its authorised redirect URI is the Supabase callback, `https://<project-ref>.supabase.co/auth/v1/callback`. Ask for the `openid`, `email` and `profile` scopes only.
2. In Supabase → Authentication → Providers → Google, turn the provider on and paste that client's ID and secret directly. Never put them in chat, Git or a settings file.
3. In Supabase → Authentication → URL Configuration → Redirect URLs, add `https://<host>/vendor/auth/callback` for the single host of that project.
4. Check that the environment has `TURNSTILE_PROVIDER=cloudflare` with both keys. A hosted shop refuses to start with `VENDOR_GOOGLE_SIGN_IN=on` otherwise.
5. Set `VENDOR_GOOGLE_SIGN_IN=on` in that environment's settings file, check the file with `serverEnv()`, push it with the env push script (a plain setting, not a secret) and redeploy.
6. On isolated staging first, test with a new synthetic address the founder controls. Check a Google sign-up while applications are open, a Google sign-in, and a refused Google sign-in on a password seller ("Sign in with your e-mail and password.").

Only the latest Google attempt can finish. An older tab asks the seller to start again. A refused exchange can sign this browser out of an existing staff or seller session because the provider uses shared cookies. A cancelled prompt and a provider failure have separate messages. Check the logged error code for the latter.

Rules to keep in mind (DR-162):

- **No account linking.** A password seller is refused on Google, and a Google seller is never offered a password.
- **Do not switch `VENDOR_GOOGLE_SIGN_IN` off while Google sellers exist** unless staff have converted those sellers first: Google is their only way in, so switching it off locks them out. There is no conversion tool yet. To count Google sellers, run `SELECT count(*) FROM commerce.seller_memberships WHERE signup_method = 'GOOGLE';` read-only.
- **Leftover Supabase users.** A Google sign-in or sign-up that is refused or abandoned can leave a Supabase Auth user with no seller membership. Such a user can do nothing in BeautyBOX, and the app never deletes provider users on its own. To clean up, list the users in the Supabase dashboard, and remove one by hand only after checking read-only that no `staff_members` or `seller_memberships` row has that auth user ID or e-mail.

#### Turnstile on the live shop (17 December 2026)

At the founder's request, the founder's existing Cloudflare Turnstile widget "beautyboxmarket.com (Spin)" (mode managed, clearance `no_clearance`) was connected to the live shop:

- `TURNSTILE_PROVIDER=cloudflare`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` were added to the founder's `.env.staging.local` (which holds the live settings until the split) and to Vercel Production, through stdin with no value printed. Production was redeployed on `cb20706`. Both hosts serve `cb20706`, the `/sell` CSP allows `challenges.cloudflare.com`, and its script carries the widget's site key. `serverEnv()` loads the file.
- Wrangler 4.175.0 was installed globally (outside the project) and signed in with the founder's approval. A read-only check found that the stored site key and secret both match the widget, compared without printing.
- With the founder's approval, the widget's domains were set to `beautyboxmarket.com` only; `localhost` and `127.0.0.1` were removed. Mode and clearance did not change. Local and test shops use the simulated check.
- The server checks that a token's hostname equals the hostname of `APP_ORIGIN`, and that its action matches the form: `vendor_signup` for the `/sell` sign-up form, including its Google button (`POST /api/v1/vendor/signup`, and `POST /api/v1/vendor/oauth/intent` with `purpose: signup`), and `vendor_google` for the Google button on `/vendor/sign-in` (`POST /api/v1/vendor/oauth/intent` with `purpose: signin`).
- **Not run:** a real token round trip. Seller sign-up is closed (`vendorSignupEnabled` off) and Google sign-in is off, so no live form asks for a token. Run one with an address the founder controls when applications open.
- `.env.prod.local` does not exist yet. Copy the three lines into it at the split. Never write the key values into any document.

### Phase 2 Milestone 2c: seller catalogue, promotions and moderation (18 December 2026)

M2c adds migration `20261216200000_phase2_m2c_vendor_catalogue` (DR-164 to DR-168, contract CC-52). The M2c build reads the new columns and table on every product, stock, bundle and moderation write, so apply the migration **before** merging M2c to `main`. **Applied to the hosted `PRODUCTION` database on 18 December 2026, before the merge** of [PR #105](https://github.com/Joshuahobby/BeautyBOX/pull/105) (merged as `d597df6`, which both shop hosts serve; [migration evidence](TEST-EVIDENCE.md#phase-2-milestone-2c-hosted-migration--18-december-2026), [deployment evidence](TEST-EVIDENCE.md#phase-2-milestone-2c-deployed--19-december-2026)). The steps below are the record of that apply and the runbook for isolated staging when it exists. Nothing changes for shoppers: `marketplaceEnabled`, `vendorSignupEnabled`, `vendorPushEnabled`, `VENDOR_GOOGLE_SIGN_IN` and the five shopper app switches all stay off, so no third-party product, photo, offer or bundle reaches a shopper.

What it changes:

- a preflight block that first locks `inventory_lots` and `bundle_items` against writes, then stops the migration before any change if an existing lot's product and location belong to different sellers, or an existing bundle item's product is not the first-party shop's;
- adds `products.created_by_membership_id`, `moderation_submitted_at`, `moderation_checks` and a unique key on `(id, seller_id)`, and the trigger `products_third_party_moderation`: a third-party product can never have `moderation_state` `NOT_REQUIRED`, and can be `PUBLISHED` only when `APPROVED` (DR-165);
- adds `inventory_lots.is_vendor_managed` (`boolean NOT NULL DEFAULT false`) and the trigger `inventory_lots_tenant_guard`: a lot's product and location must belong to the same seller, and a third-party lot must be vendor-managed, owned and without a supplier (DR-166);
- adds `offers.created_by_membership_id`, and `bundles.seller_id`, `bundles.created_by_membership_id` and `bundle_items.seller_id`. Both seller columns are filled with the first-party shop and then made `NOT NULL`. Composite foreign keys `(bundle_id, seller_id)` and `(product_id, seller_id)` make a bundle that mixes shops impossible. The single-column keys stay for the M2b build (DR-167). `prisma/schema.prisma` does not model those two single-column keys (`bundle_items_bundle_id_fkey` and `bundle_items_product_id_fkey`), so a later `prisma migrate dev` diff will offer to drop them: never accept that part of a generated migration while an M2b build can still be live;
- adds the triggers `bundles_fill_seller` and `bundle_items_fill_seller`, which fill a missing `seller_id` on insert (the first-party shop for a bundle, the bundle's seller for an item), so the M2b build's staff bundle inserts keep working (DR-037);
- adds the table `commerce.vendor_product_drafts` (one composer draft per member, at most 32 KiB, `SELECT, INSERT, UPDATE` for the runtime role and no `DELETE` or `TRUNCATE`, DR-009).

It adds no job type: `MEDIA_PUBLIC_SYNC_BATCH` already exists from M2a (DR-158). The M2c build replaces its deferring handler with the real one (DR-168).

Before the hosted apply:

1. Check DR-037 compatibility: run the live build's integration, checkout, bundle, offer and shopper app checks locally against a database with the M2c migration applied. Read the live build from `X-Beautybox-Revision`. **Done on 18 December 2026 for `5afffcc`** (the build both hosts served at the last live check, on 17 December 2026); `ee57776` (the docs-only merge of PR #104, which reached `main` after the last live check) changes only documentation on top of `5afffcc`, so the result holds for both: the check does not need repeating when the live revision is `5afffcc` or `ee57776`. The results and the reason for each expected failure are in the [evidence](TEST-EVIDENCE.md#phase-2-milestone-2c-seller-catalogue-promotions-and-moderation--18-december-2026). If the live build is any other revision when you apply, repeat the check for that revision first.
2. Run these read-only checks on the hosted database. **Each must return 0.** A non-zero count means the migration's preflight or a trigger would refuse an existing row: stop and report it; do not edit rows by hand.

   ```sql
   BEGIN READ ONLY;
   -- third-party products that are unmoderated, or published without approval
   SELECT count(*) FROM commerce.products p JOIN commerce.sellers s ON s.id = p.seller_id
    WHERE s.type = 'THIRD_PARTY'
      AND (p.moderation_state = 'NOT_REQUIRED' OR (p.publish_state = 'PUBLISHED' AND p.moderation_state <> 'APPROVED'));
   -- third-party inventory lots (none exist before M2c)
   SELECT count(*) FROM commerce.inventory_lots l JOIN commerce.variants v ON v.id = l.variant_id
     JOIN commerce.products p ON p.id = v.product_id JOIN commerce.sellers s ON s.id = p.seller_id
    WHERE s.type = 'THIRD_PARTY';
   -- lots whose location belongs to another seller
   SELECT count(*) FROM commerce.inventory_lots l JOIN commerce.variants v ON v.id = l.variant_id
     JOIN commerce.products p ON p.id = v.product_id JOIN commerce.dispatch_locations d ON d.id = l.location_id
    WHERE p.seller_id <> d.seller_id;
   -- bundle items whose product is not the first-party shop's
   SELECT count(*) FROM commerce.bundle_items i JOIN commerce.products p ON p.id = i.product_id
    WHERE p.seller_id IS DISTINCT FROM (SELECT id FROM commerce.sellers WHERE type = 'FIRST_PARTY'
                                        ORDER BY is_active DESC, created_at, id LIMIT 1);
   ROLLBACK;
   ```

3. Run the read-only plan from a checkout of the M2c branch, updated from `main`. It must report 22 applied and list **only** `20261216200000_phase2_m2c_vendor_catalogue` as pending. Stop on anything else, for example PR #3's `20261101000000`.

| Target | Read-only plan | Apply, once authorized |
| --- | --- | --- |
| Production before the split is verified | `npm run hosted:migrate -- --legacy-prod-staging-file` | `npm run hosted:migrate -- --legacy-prod-staging-file --apply --confirm PRODUCTION` |
| Isolated staging (when it exists) | `npm run staging:migrate` | `npm run staging:migrate -- --apply --confirm STAGING` |
| Production after the split | `npm run prod:migrate` | `npm run prod:migrate -- --apply --confirm PRODUCTION` |

The migration runs in one transaction. The preflight takes a `SHARE ROW EXCLUSIVE` lock on `commerce.inventory_lots` and `commerce.bundle_items`, so stock receipts, checkout reservations and bundle edits wait until the transaction ends. Each `ALTER TABLE` takes a brief `ACCESS EXCLUSIVE` lock on `products`, `inventory_lots`, `offers`, `bundles` and `bundle_items`. The new unique key on `products (id, seller_id)` builds an index under that lock, and the bundle backfill, the `NOT NULL` checks and the new foreign keys read every bundle and bundle item. The tables are small (56 products and 4 bundles in the demo seed), so this takes moments, but catalogue reads, checkout and staff product edits wait for it. Apply in a quiet window and allow one retry if the 5-second `lock_timeout` fires: a failed apply rolls back and changes nothing. The migration locks `inventory_lots` before it alters `products`, while a checkout in progress may already have read `products` and then wait to update a lot, so the two can deadlock. PostgreSQL then stops one of them with error `40P01`. If that is the apply, it rolls back and changes nothing: run the same apply command again.

After the apply, before merging, run these read-only checks on the same database:

```sql
SELECT count(*) FROM commerce.bundles WHERE seller_id IS NULL;        -- must be 0
SELECT count(*) FROM commerce.bundle_items WHERE seller_id IS NULL;   -- must be 0
SELECT count(*) FROM commerce.bundle_items i JOIN commerce.bundles b ON b.id = i.bundle_id
 WHERE i.seller_id <> b.seller_id;                                    -- must be 0
SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgname IN
  ('products_third_party_moderation', 'inventory_lots_tenant_guard', 'bundles_fill_seller', 'bundle_items_fill_seller'); -- must be 4
SELECT count(*) FROM commerce.vendor_product_drafts;                  -- must be 0
```

Repeat the four pre-apply checks too (each still 0), then the read-only plan: 23 applied, 0 pending. After the deploy, confirm `X-Beautybox-Revision` on both shop hosts.

**Rollback to the M2b build.** Leave the schema in place.

- The M2b build ignores the new columns and the drafts table. Its staff bundle inserts omit `seller_id`, and the fill triggers supply the first-party shop, so staff bundles keep working.
- `MEDIA_PUBLIC_SYNC_BATCH` jobs that are still queued go back to M2a's deferring handler (DR-158): each waits as `RETRY_DUE` with `HANDLER_NOT_ENABLED` and is tried again every 6 hours. Nothing is sent and nothing raises an alert. While the marketplace is off, the photo copies these jobs would check are already private, so waiting changes nothing a shopper sees. After the M2c build is redeployed, the next claim runs them.
- The M2b build has no seller product routes. Any third-party product created on M2c stays as it is; the M2b staff screens cannot publish one that is not approved, or receive stock for it at the first-party location, because the database refuses both. That is the intended fail-safe.

### Phase 2 Milestone 3a: the financial core (21 December 2026)

M3a adds two migrations (DR-170 to DR-181, contract CC-53): `20261221000000_phase2_m3a_financial_core` and `20261221000100_phase2_m3a_slice_backfill`. Both were **applied to the hosted `PRODUCTION` database on 22 December 2026, before the merge of [PR #108](https://github.com/Joshuahobby/BeautyBOX/pull/108)** (merged as `035f659`, which both shop hosts serve; [migration evidence](TEST-EVIDENCE.md#phase-2-milestone-3a-hosted-migration--22-december-2026), [deployment evidence](TEST-EVIDENCE.md#phase-2-milestone-3a-deployed--22-december-2026)). The steps below remain the runbook for isolated staging when it exists. Every marketplace switch stays off, so shoppers see nothing new. The one thing that works at once is Staff → Orders → "Record a return" on a delivered BeautyBOX order (DR-172, DR-178). Third-party money (commission, the seller ledger, payouts) is proven only on synthetic test data.

**Founder decision of 17 December 2026 (DR-175): marketplace dark runs of M3a happen only after the isolated staging split is verified, never on the live database.** Until then the only hosted step is the migrations themselves, applied before the merge, and nothing in them writes a ledger entry or a payout.

What the two migrations change:

- **`20261221000000_phase2_m3a_financial_core`.** It adds nullable columns on `commerce.vendor_orders` (`commission_bps`, `commission_rwf`, `vendor_net_rwf`, `commission_rule`, `leg_delivery_rwf`, `delivered_confirmed_at`, `payout_hold_hours_snapshot`, `cancelled_at`, `cancellation_reason`) and the `BEFORE INSERT` trigger `vendor_orders_fill_commission`, which fills the commission columns when a build leaves them empty (the M2c build does; DR-037). It fills the commission columns of every existing slice (all BeautyBOX's own: 0 bps, net equal to the subtotal) and stops if an existing slice belongs to a third-party seller. It adds `orders.effective_delivery_rwf` (with a fill trigger and a backfill), `sellers.fast_payout_enabled` (default `false`) and `sellers.negative_balance_since`, and two job types (`ORDER_CHOICE_DEADLINE`, `VENDOR_PAYOUT_BATCH`). It adds six tables with immutability and tenant triggers and runtime grants (DR-009): `refund_obligations`, `refund_allocations`, `return_records`, `return_lines`, `vendor_ledger_entries` and `vendor_payouts`. The tenant trigger on `refund_obligations` also refuses an obligation whose refund case has no receipt (final fix wave, 21 December 2026). It adds two values to the `RefundCaseSource` enum, `PARTIAL_CANCEL` and `RETURN` (`ADD VALUE IF NOT EXISTS`; a build that does not know them never writes them). It also adds the partial unique index `refund_cases_one_open_per_receipt` (one OPEN case per receipt). The migration locks `commerce.refund_cases` (`SHARE ROW EXCLUSIVE`) before building that index and stops if a receipt already has two OPEN cases. `commerce.enforce_refund_budget()` is not changed (DR-043).
- **`20261221000100_phase2_m3a_slice_backfill`.** It inserts one slice per seller for every past order revision that has lines and no slices, and stops if such a revision has a line of a third-party product. A current-revision slice in `PAID`, `PREPARING`, `DISPATCHED` or `DELIVERED` gets `accepted_at` = the order's `paid_at`, or the apply time when `paid_at` is empty; an `ON_HOLD` slice keeps it empty. A live slice of a revision the order has moved past is then marked superseded, as the checkout does. It then adds the deferred constraint trigger `order_lines_have_slice`: at commit, an order line whose seller has no slice for that revision is refused (error 23514) (DR-180). The live checkout writes lines and slices in one transaction, so it is not refused.

Each migration runs in one transaction under `hosted:migrate`. Neither uses `CONCURRENTLY`. Apply them from a checkout of the M3a branch, updated from `main`: the command stops if the database has a migration this checkout lacks, and applies every pending one.

Before the hosted apply:

1. **DR-037 compatibility: passed on 21 December 2026.** The live build is `main` at `1c58166` (PR #107 put it live on both hosts). The controller ran this check in a separate local worktree: the two M3a migrations, `20261221000000` and `20261221000100`, were copied in uncommitted; `LOCAL_PG_PORT=54350 npm run setup:local` applied both to its development and test databases; `npm run db:generate` ran with that build's own schema; then `npx vitest run --project integration` gave **61 files passed, 2 skipped; 806 tests passed, 8 skipped** (the skips are tests gated on sandbox or hosted-storage credentials); exit 0 ([evidence](TEST-EVIDENCE.md#phase-2-milestone-3a-the-financial-core--21-december-2026)). Read the live build from `X-Beautybox-Revision` again before the apply. If it is no longer `1c58166` and the code differs, repeat the check for that revision.
2. Run these read-only checks on the hosted database. **Each must return 0.** A non-zero count means a migration would stop: report it, and do not edit rows by hand.

   ```sql
   BEGIN READ ONLY;
   -- a payment receipt with two OPEN refund cases
   SELECT count(*) FROM (SELECT receipt_id FROM commerce.refund_cases
                          WHERE state = 'OPEN' AND receipt_id IS NOT NULL
                          GROUP BY receipt_id HAVING count(*) > 1) t;
   -- third-party lines in order revisions that have no slices
   SELECT count(*) FROM commerce.order_lines ol
     JOIN commerce.variants v ON v.id = ol.variant_id
     JOIN commerce.products p ON p.id = v.product_id
     JOIN commerce.sellers s ON s.id = p.seller_id
    WHERE s.type = 'THIRD_PARTY'
      AND NOT EXISTS (SELECT 1 FROM commerce.vendor_orders vo
                       WHERE vo.order_id = ol.order_id AND vo.snapshot_revision = ol.snapshot_revision);
   -- existing slices that belong to a third-party seller
   SELECT count(*) FROM commerce.vendor_orders vo JOIN commerce.sellers s ON s.id = vo.seller_id
    WHERE s.type = 'THIRD_PARTY';
   -- order references the backfill cannot turn into a slice reference (vendor_orders_reference_format)
   SELECT count(*) FROM commerce.orders o
    WHERE o.reference !~ '^BB-[2-9A-HJKMNP-TV-Z]{4}-[2-9A-HJKMNP-TV-Z]{4}$'
      AND EXISTS (SELECT 1 FROM commerce.order_lines ol
                   WHERE ol.order_id = o.id
                     AND NOT EXISTS (SELECT 1 FROM commerce.vendor_orders vo
                                      WHERE vo.order_id = ol.order_id AND vo.snapshot_revision = ol.snapshot_revision));
   ROLLBACK;
   ```

   Then run this count. It does not stop the migration: it is the number of backfilled slices that will take the apply time as `accepted_at`, because their order has no `paid_at`. Record it in the evidence. A non-zero count is expected only for orders from before payments recorded `paid_at`.

   ```sql
   BEGIN READ ONLY;
   -- current revisions without slices in a state past acceptance whose order has no paid_at
   SELECT count(*) FROM commerce.orders o
    WHERE o.paid_at IS NULL
      AND o.state IN ('PAID', 'PREPARING', 'DISPATCHED', 'DELIVERED')
      AND EXISTS (SELECT 1 FROM commerce.order_lines ol
                   WHERE ol.order_id = o.id AND ol.snapshot_revision = o.snapshot_revision)
      AND NOT EXISTS (SELECT 1 FROM commerce.vendor_orders vo
                       WHERE vo.order_id = o.id AND vo.snapshot_revision = o.snapshot_revision);
   ROLLBACK;
   ```

3. Run the read-only plan from the branch checkout. It must report 23 applied and list **exactly** `20261221000000_phase2_m3a_financial_core` and `20261221000100_phase2_m3a_slice_backfill` as pending, in that order. Stop on anything else, for example PR #3's `20261101000000`.

| Target | Read-only plan | Apply, once authorized |
| --- | --- | --- |
| Production before the split is verified | `npm run hosted:migrate -- --legacy-prod-staging-file` | `npm run hosted:migrate -- --legacy-prod-staging-file --apply --confirm PRODUCTION` |
| Isolated staging (when it exists) | `npm run staging:migrate` | `npm run staging:migrate -- --apply --confirm STAGING` |
| Production after the split | `npm run prod:migrate` | `npm run prod:migrate -- --apply --confirm PRODUCTION` |

Every lock a migration takes is held until that migration's transaction commits. The first migration takes:

- `ACCESS EXCLUSIVE` on `orders`, `vendor_orders` and `sellers`, in that order, for the column changes. `sellers` is first read (a weaker lock) by the commission fill of existing slices and then altered, so its lock is upgraded inside the transaction. A session that holds a lock on `sellers` and then waits on `orders` or `vendor_orders` could deadlock with it; PostgreSQL then stops one side with `40P01`;
- `SHARE ROW EXCLUSIVE` on `refund_cases` before the one-open-case index is built;
- `SHARE ROW EXCLUSIVE` on each table the new foreign keys point to: `orders`, `payment_receipts`, `order_lines`, `vendor_orders`, `refund_cases`, `refunds` and `sellers`.

Until the commit, checkout, payments, refund writes and staff order commands wait on these tables. The tables are small, so the migration takes moments. The backfill inserts into `vendor_orders` and creates a trigger on `order_lines`. Apply in a quiet window and allow one retry if the 5-second `lock_timeout` fires or PostgreSQL stops a statement with `40P01`: a failed apply rolls back and changes nothing.

After the apply, before merging, run these read-only checks on the same database:

```sql
BEGIN READ ONLY;
SELECT count(*) FROM commerce.vendor_orders WHERE commission_bps IS NULL OR commission_rwf IS NULL
   OR vendor_net_rwf IS NULL OR commission_rule IS NULL;               -- must be 0 (commission filled on every slice)
SELECT count(*) FROM commerce.vendor_ledger_entries;                   -- must be 0
SELECT count(*) FROM commerce.vendor_payouts;                          -- must be 0
SELECT count(*) FROM commerce.refund_obligations;                      -- must be 0 until a cancel or return is recorded
SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgname IN
  ('vendor_orders_fill_commission', 'orders_fill_effective_delivery', 'order_lines_have_slice'); -- must be 3
SELECT count(*) FROM commerce.orders WHERE effective_delivery_rwf IS NULL;  -- must be 0
ROLLBACK;
```

The unsliced-revision count must also be 0. Read it from the ops summary (`unslicedOrderRevisions` is 0 and there is no `UNSLICED_ORDER_REVISIONS` alert), or run this read-only query, which is the rule `countUnslicedRevisions` applies:

```sql
BEGIN READ ONLY;
SELECT count(*) FROM (SELECT DISTINCT ol.order_id, ol.snapshot_revision
  FROM commerce.order_lines ol
  JOIN commerce.variants v ON v.id = ol.variant_id
  JOIN commerce.products p ON p.id = v.product_id
 WHERE NOT EXISTS (SELECT 1 FROM commerce.vendor_orders vo
                    WHERE vo.order_id = ol.order_id AND vo.snapshot_revision = ol.snapshot_revision
                      AND vo.seller_id = p.seller_id)) t;               -- must be 0
ROLLBACK;
```

Repeat the pre-apply checks (each still 0), then the read-only plan: 25 applied, 0 pending. After the deploy, confirm `X-Beautybox-Revision` on both shop hosts.

**The unsliced-revision alert.** The ops summary (`GET /api/v1/internal/ops-summary`) raises the alert `UNSLICED_ORDER_REVISIONS` whenever its `unslicedOrderRevisions` count is above 0. After the backfill and the deferred check it should stay 0. A hit cannot come from the app, because slices are written with their lines; it would need a person or a manual SQL change. Do not delete the check or edit rows by hand: report it, and slice that order revision with the same rule as the backfill.

**Finance procedure note.** A refund for a cancelled shop's items or a return, flagged for review after a failed status check was followed by a provider success (DR-043), still counts against its obligation while it is under review, so a second refund for the same items is refused. The only effect is that a return's refund can disappear from the return view until Finance resolves the flagged refund. The steps are in [RUNBOOKS.md, Refunds, step 9](RUNBOOKS.md#refunds).

**Orders delivered before the M0 build of 15 December 2026 and returns (controller ruling R19).** Such an order has no `fulfillments.delivered_confirmed_at`. "Record a return" and the returns engine use `fulfillments.delivered_at` when `delivered_confirmed_at` is empty (built in the final fix wave, 21 December 2026), so real shoppers keep the 7-day policy of DR-172. The window runs from that time, and the return view shows it as the delivery time. When both are empty, the order cannot be returned ("This order's delivery has not been confirmed, so nothing can be returned yet."), even for an ADMIN.

**Rollback to the M2c build.** Leave the schema in place; do not roll back to a build older than M2a.

- The M2c build ignores the new columns and tables. Its slice inserts omit the commission columns and its order inserts omit `effective_delivery_rwf`; the fill triggers supply them. A delivery-fee override by the M2c build resets `effective_delivery_rwf` to the new fee, so a shop cancellation's fee drop would be lost, but no shop can cancel its part on M2c.
- The deferred check `order_lines_have_slice` does not refuse the M2c checkout, which writes slices with its lines.
- **The rollback floor is the M2a build.** A build older than M2a writes order lines without slices, so its checkout fails at commit once the deferred check exists.
- Returns recorded on M3a stay as they are: refund obligations, a `REQUESTED` refund, ledger rows (none for BeautyBOX's own products) and stock movements. The M2c build does not show them in Staff → Orders.
- **The M2c build cannot read a refund case with the source `RETURN` or `PARTIAL_CANCEL`.** Its generated Prisma client does not list these values. The Prisma 7.10.1 runtime (the same version in both builds) throws `Value 'RETURN' not found in enum 'RefundCaseSource'` when it reads such a row. This was found by reading the runtime (`node_modules/@prisma/client/runtime/client.js`, its data mapper) and the M2c queries; it has not been run against an M2c build. Once a return or a slice cancel has been recorded, these M2c reads would fail: the Finance refund queue (it includes each refund's case), the refund approve, submit and status commands for that refund (they include the case), and `openRefundCase` and `closeCaseIfDone` on that receipt. So before a rollback, check `SELECT count(*) FROM commerce.refund_cases WHERE source IN ('RETURN', 'PARTIAL_CANCEL')` (read-only). If it is above 0, do not roll back without a founder decision: Finance cannot work those refunds on M2c.
- Such cases would also stay OPEN under M2c's close rule, if M2c could read them: it closes a case that is not a staff request only when the receipt is fully refunded, and a return or slice cancel refunds only part of it. While one stays OPEN, the one-open-case index makes the next refund case on that receipt reuse it.
- **Refund allocations are not settled across a rollback.** M3a settles a refund's allocations (`verified_amount_rwf`, `released_at`) only when it records the refund's outcome. A refund that succeeds, fails or is rejected on M2c leaves its allocations unsettled, and rolling forward to M3a does not settle them later. The obligation then still counts that refund as being paid. Report any such refund; there is no repair command, so fixing it needs an engineering decision. Do not edit the rows by hand.
- The job types `ORDER_CHOICE_DEADLINE` and `VENDOR_PAYOUT_BATCH` are never enqueued in M3a. `VENDOR_PAYOUT_EXECUTE` is queued only when a payout is approved, and M3a has no payout route, so nothing is queued.

### Phase 2 Milestone 3b-1: the marketplace engine (22 December 2026)

M3b-1 adds one migration (DR-182 to DR-187, contract CC-54): `20261222000000_phase2_m3b1_marketplace_engine`. **It was applied to the hosted `PRODUCTION` database on 23 December 2026 (`26 applied, 0 pending`) before [PR #110](https://github.com/Joshuahobby/BeautyBOX/pull/110) merged as `cb0e6f2`, and both shop hosts serve `cb0e6f2`.** Every marketplace switch stays off: `marketplaceEnabled` is `false` and locked in Staff → Settings, and every shop's `visible_to_shoppers` starts `false`. Nothing here opens the marketplace. That waits for the founder's DR-170 confirmations, the M3b-2 screens and the isolated staging split.

What the migration changes:

- **`CONTRACT` #2.** It drops the unique index `commerce.fulfillments_order_id_key`, so an order can have more than one rider trip. `fulfillments_order_id_sequence_key` on `(order_id, sequence)` stays and serves reads by order. This is the only change that is not additive.
- **New tables.** `commerce.fulfillment_stops` (one shop pickup on a trip, with the hashed and encrypted Rider Pickup Code) and `commerce.delivery_quote_legs` (one seller's leg of a quote). Each has a tenant trigger (`fulfillment_stops_tenant_guard`, `delivery_quote_legs_tenant_guard`) and `SELECT, INSERT, UPDATE` for the runtime role, with no `DELETE` or `TRUNCATE` (DR-009).
- **New columns, all nullable or with a constant default.** `sellers.visible_to_shoppers` (default `false`); `settings_versions.max_inter_vendor_spread_km` (12), `max_bag_total_units` (20) and `max_bag_bulky_items` (2); the fee parts on `delivery_quotes` and `orders`; `orders.is_delivery_overridden`, `estimated_delivery_window`, `complaint_payout_hold_active` and the three `shopper_choice_*` columns; five timestamps on `vendor_orders`; `fulfillments.held_at_hub` and `split_reason`.
- **Two enums:** `FulfillmentStopState` and `ShopperChoiceState`.
- **No new SLA index.** The engine reuses M2a's `vendor_orders_sla_open_idx`. There must be no `vendor_orders_sla_deadline_active_idx`.
- It adds no job type. `VENDOR_ORDER_SLA_CHECK` and `ORDER_CHOICE_DEADLINE` exist since M2a and M3a; the M3b-1 build gives them real handlers (DR-186).

The migration runs in one transaction under `hosted:migrate` and does not use `CONCURRENTLY`. Apply it from a checkout of the M3b-1 branch, updated from `main`: the command stops if the database has a migration this checkout lacks, and applies every pending one.

**Before the hosted apply.** Do these in order. Stop at the first one that fails, and report it; do not edit rows by hand.

1. **DR-037 compatibility of the live build. Passed on 22 December 2026 for `88eaf6e`: 0 runtime incompatibilities; the only two failures were the expected assertions on the dropped index `fulfillments_order_id_key` ([evidence](TEST-EVIDENCE.md#dr-037-live-88eaf6e-on-m3b-1-compatibility-check--22-december-2026)). If the live build is different when you apply, repeat the check for that revision first.** How it is run: read the live build from `X-Beautybox-Revision` on both hosts (`88eaf6e` on 22 December 2026, which is M3a `035f659` plus documents only). In a separate local worktree of that build, copy in the M3b-1 migration, run `LOCAL_PG_PORT=<free port> npm run setup:local -- --reset` and `npm run db:generate` with that build's own schema, then its full integration suite, as for M3a. Expect the live build's tests that assert `fulfillments_order_id_key` still exists to fail (`phase2-m0-schema.test.ts` and `phase2-m0-fulfillment-compat.test.ts` were changed in M3b-1 for exactly this). Explain every failure by name. Any other failure stops the apply. Record the result in TEST-EVIDENCE before going on.
2. **The Silverback Mall pin.** `BandsRoutingAdapter` now measures each delivery from the stored origin of the dispatch location, not from a point fixed in code (DR-184). The live build measures from Silverback Mall, `-1.968846, 30.102513`. If the stored pin of BeautyBOX's active location differs, delivery fees change on deploy, and the on-page delivery estimate, which still uses the fixed point, would disagree with the quote. Run this read-only query. **`lat` must be `-1.968846` and `lng` must be `30.102513`.**

   ```sql
   BEGIN READ ONLY;
   SELECT d.id, d.label, d.lat, d.lng, d.version, d.is_active, d.approval_state
     FROM commerce.settings_versions s
     JOIN commerce.dispatch_locations d ON d.id = s.active_location_id
    ORDER BY s.version DESC LIMIT 1;
   ROLLBACK;
   ```

   If it differs, stop. Correcting a dispatch location is a founder decision; it is not part of this runbook. **Result on 23 December 2026:** the initial read-only pre-check caught `-1.96617, 30.124285` (2,438 m east of `DISPATCH_POINT`). The founder updated BeautyBOX's active dispatch location in Staff → Settings (settings version `15`, location version `5`) to `-1.968846, 30.102513`, and the read-only re-check passed before the apply.
3. **No order with two trips, and the indexes as expected.**

   ```sql
   BEGIN READ ONLY;
   -- orders with more than one fulfillment: must be 0
   SELECT count(*) FROM (SELECT order_id FROM commerce.fulfillments
                          GROUP BY order_id HAVING count(*) > 1) t;
   -- the index CONTRACT #2 drops and the one that stays: must be 2
   SELECT count(*) FROM pg_indexes
    WHERE schemaname = 'commerce' AND tablename = 'fulfillments'
      AND indexname IN ('fulfillments_order_id_key', 'fulfillments_order_id_sequence_key');
   -- M2a's SLA index, which the engine reuses: must be 1
   SELECT count(*) FROM pg_indexes
    WHERE schemaname = 'commerce' AND indexname = 'vendor_orders_sla_open_idx';
   -- the marketplace is off: must be false
   SELECT marketplace_enabled FROM commerce.settings_versions ORDER BY version DESC LIMIT 1;
   ROLLBACK;
   ```

4. **The read-only plan** from the branch checkout. It must report 25 applied and list **exactly** `20261222000000_phase2_m3b1_marketplace_engine` as pending. Stop on anything else, for example PR #3's `20261101000000`.
5. **A quiet window.** The migration starts with `LOCK TABLE ... IN ACCESS EXCLUSIVE MODE NOWAIT` on `orders`, `vendor_orders`, `fulfillments`, `delivery_quotes`, `sellers` and `settings_versions`, and `SHARE ROW EXCLUSIVE MODE NOWAIT` on `dispatch_locations`. `NOWAIT` means it does not queue behind a checkout or payment that holds one of those tables: it fails at once with `55P03`, rolls back cleanly and changes nothing. That is by design, so the migration can never form a lock cycle with a payment in flight. **If it fails with `55P03`, nothing is broken: run it again in a quieter moment.** Once it holds the locks, checkout, payments and staff order commands wait until it commits; the tables are small, so that takes moments.

| Target | Read-only plan | Apply, once authorized |
| --- | --- | --- |
| Production before the split is verified | `npm run hosted:migrate -- --legacy-prod-staging-file` | `npm run hosted:migrate -- --legacy-prod-staging-file --apply --confirm PRODUCTION` |
| Isolated staging (when it exists) | `npm run staging:migrate` | `npm run staging:migrate -- --apply --confirm STAGING` |
| Production after the split | `npm run prod:migrate` | `npm run prod:migrate -- --apply --confirm PRODUCTION` |

**After the apply, before merging,** run these read-only checks on the same database:

```sql
BEGIN READ ONLY;
SELECT count(*) FROM pg_indexes WHERE schemaname = 'commerce'
   AND indexname = 'fulfillments_order_id_key';                          -- must be 0 (CONTRACT #2)
SELECT count(*) FROM pg_indexes WHERE schemaname = 'commerce'
   AND indexname = 'fulfillments_order_id_sequence_key';                 -- must be 1
SELECT count(*) FROM pg_indexes WHERE schemaname = 'commerce' AND indexname IN
  ('fulfillment_stops_fulfillment_id_sequence_key', 'fulfillment_stops_one_active_per_vendor_order',
   'fulfillment_stops_order_id_id_idx', 'delivery_quote_legs_quote_id_seller_id_key'); -- must be 4
SELECT count(*) FROM pg_indexes WHERE schemaname = 'commerce'
   AND indexname = 'vendor_orders_sla_open_idx';                         -- must be 1 (reused)
SELECT count(*) FROM pg_indexes WHERE schemaname = 'commerce'
   AND indexname = 'vendor_orders_sla_deadline_active_idx';              -- must be 0 (no duplicate)
SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgname IN
  ('fulfillment_stops_tenant_guard', 'delivery_quote_legs_tenant_guard'); -- must be 2
SELECT column_default FROM information_schema.columns
 WHERE table_schema = 'commerce' AND table_name = 'sellers'
   AND column_name = 'visible_to_shoppers';                              -- must be false
SELECT count(*) FROM commerce.sellers WHERE visible_to_shoppers;         -- must be 0
SELECT count(*) FROM commerce.fulfillment_stops;                         -- must be 0
SELECT count(*) FROM commerce.delivery_quote_legs;                       -- must be 0
SELECT marketplace_enabled, max_inter_vendor_spread_km, max_bag_total_units, max_bag_bulky_items
  FROM commerce.settings_versions ORDER BY version DESC LIMIT 1;         -- must be false, 12, 20, 2
SELECT has_table_privilege('beautybox_runtime', 'commerce.fulfillment_stops', 'DELETE'),
       has_table_privilege('beautybox_runtime', 'commerce.delivery_quote_legs', 'DELETE'); -- must be false, false
ROLLBACK;
```

Then repeat the read-only plan: 26 applied, 0 pending.

**After the merge,** confirm `X-Beautybox-Revision` on both `https://beautyboxmarket.com` and `https://staging.beautyboxmarket.com`: each must answer the merge commit. Then check that `marketplaceEnabled` is still off in Staff → Settings.

**Rollback.** Leave the schema in place.

- **Everything except the dropped index is additive.** The M3a build ignores the new tables and columns; its inserts omit them and the defaults apply.
- **The dropped index (`CONTRACT` #2).** A build still works without `fulfillments_order_id_key` when it finds an order's trip by `(order_id, sequence = 1)` or through the `order.fulfillments` list. `tests/integration/phase2-m0-fulfillment-compat.test.ts` shows the M0-and-later code path does. The DR-037 run for `88eaf6e` passed on 22 December 2026 with `0` runtime incompatibilities ([evidence](TEST-EVIDENCE.md#dr-037-live-88eaf6e-on-m3b-1-compatibility-check--22-december-2026)).
- **Do not recreate the index by hand.** It can be rebuilt only while no order has two trips. Before a rollback, run the first query of step 3: it must be 0. While the marketplace is off no order has a second trip, because a split needs pickup stops and stops are planned only for an order with a marketplace shop.
- **The rollback floor does not change:** it is still the M2a build (DR-180).
- After a rollback, the M3a build's deferred handlers take `VENDOR_ORDER_SLA_CHECK` and `ORDER_CHOICE_DEADLINE` jobs again. None is queued while the marketplace is off.

**Notes for later.**

- **`OVERRIDE_DELIVERY_FEE` and `orders.delivery_quote_id`.** The staff fee override now points the order's existing `delivery_quote_id` at the replacement quote and sets `is_delivery_overridden`. The mark is kept only while that quote is the one being paid; a fresh quote clears it (DR-184). No schema change is involved. The `OrderCommand` schema in the contract still has no `OVERRIDE_DELIVERY_FEE` variant (CC-54, known gap).
- **`vendor_payouts` has no index for the Finance queue order** `(created_at DESC, id DESC)`. It held 0 rows on the hosted database at the M3a post-apply check on 22 December 2026. Add the index in a later migration when payout history grows.
- **`vendor_orders_sla_open_idx` has no application reader yet:** each slice's SLA runs from its own job. The index is kept for a future sweep.

### Phase 2 Milestone 3c: Neza 2.0 (23 December 2026)

M3c adds one migration (DR-194 to DR-198, contract CC-56): `20261224000000_phase2_m3c_neza_2`. **It was applied to the hosted `PRODUCTION` database on 23 December 2026 at 22:06 UTC, and the build is live at `ade5391` ([PR #114](https://github.com/Joshuahobby/BeautyBOX/pull/114))** ([evidence](TEST-EVIDENCE.md#phase-2-milestone-3c-deployed--23-december-2026)). The steps below are kept as the record of the release and for the isolated staging database. Neza's marketplace switch, `nezaMarketplaceEnabled`, starts `false`, and `marketplaceEnabled` stays `false` and locked. Applying the migration and deploying the build opens nothing.

What the migration changes:

- **One new settings column.** `settings_versions.neza_marketplace_enabled` (`boolean NOT NULL DEFAULT false`).
- **A wider counter allowlist.** `neza_daily_counters_event_check` is dropped and added again with 14 events: the 10 it had, plus `ZERO_MATCH_CATEGORY`, `NOT_SURE`, `HANDOVER` and `VENDOR_ONBOARDING`. Every earlier event stays valid.
- **One enum and one table.** `NezaKnowledgeStatus` (`DRAFT`, `PUBLISHED`, `ARCHIVED`) and `commerce.neza_knowledge_entries`, with its checks, three foreign keys to `staff_members`, the unique index `neza_knowledge_entries_slug_locale_key` on `(slug, locale)` and the read index `neza_knowledge_entries_locale_status_topic_updated_idx` on `(locale, status, topic, updated_at DESC, id DESC)`.
- **Runtime grants (DR-009).** `beautybox_runtime` gets `SELECT, INSERT, UPDATE` on the new table and no `DELETE` or `TRUNCATE`: an entry is archived, never deleted.
- It drops nothing a build reads, renames nothing, adds no job type and backfills no rows.

The migration runs in one transaction under `hosted:migrate` and does not use `CONCURRENTLY`. Apply it from a checkout of the M3c branch, updated from `main`: the command stops if the database has a migration this checkout lacks, and applies every pending one.

**Before the hosted apply.** Do these in order. Stop at the first one that fails, and report it; do not edit rows by hand.

1. **DR-037 compatibility of the live build. Passed on 23 December 2026 for `25fc557`: 6 of 6 suites and 111 of 111 tests, with no schema error ([evidence](TEST-EVIDENCE.md#dr-037-live-25fc557-on-m3c-compatibility-check--23-december-2026)).** Read the live build from `X-Beautybox-Revision` on both hosts first. On 23 December 2026 at 20:20 UTC both answered `08f3c21`, the merge of the documentation pull request #113, which changes only four documentation files on top of `25fc557`, so the result holds for it. If the live build has any other code change when you apply, repeat the check for that revision first: in a separate local worktree, apply all 27 migrations from the M3c branch to a local database, check out the live build without resetting the database, run `npm run db:generate` with that build's own schema, then its integration suites. Explain every failure by name. Record the result in TEST-EVIDENCE before going on.
2. **The database is in the state the migration expects.** Run this read-only query.

   ```sql
   BEGIN READ ONLY;
   -- the new setting column is not there yet: must be 0
   SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'commerce' AND table_name = 'settings_versions'
      AND column_name = 'neza_marketplace_enabled';
   -- the new table is not there yet: must be empty (null)
   SELECT to_regclass('commerce.neza_knowledge_entries');
   -- the new enum is not there yet: must be 0
   SELECT count(*) FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'commerce' AND t.typname = 'NezaKnowledgeStatus';
   -- the counter check the migration replaces, under its own name: must be 1, with 10 events
   SELECT count(*), max((SELECT count(*) FROM regexp_matches(pg_get_constraintdef(c.oid), '''[A-Z_]+''', 'g')))
     FROM pg_constraint c
    WHERE c.conrelid = 'commerce.neza_daily_counters'::regclass
      AND c.conname = 'neza_daily_counters_event_check';
   -- no counted event outside the 14 the new check allows: must be 0
   SELECT count(*) FROM commerce.neza_daily_counters WHERE event NOT IN (
     'MESSAGE_ANSWERED', 'MESSAGE_FIXED', 'MESSAGE_UNAVAILABLE', 'PRODUCT_OPEN', 'ORDER_CHECK', 'PERSON_OPEN',
     'CRITERION_EDIT', 'GUIDED_FALLBACK', 'UNRESOLVED_TOPIC', 'TURN_COMPLETED',
     'ZERO_MATCH_CATEGORY', 'NOT_SURE', 'HANDOVER', 'VENDOR_ONBOARDING');
   -- the runtime group role the grants name exists: must be 1
   SELECT count(*) FROM pg_roles WHERE rolname = 'beautybox_runtime';
   -- the marketplace is off: must be false
   SELECT marketplace_enabled FROM commerce.settings_versions ORDER BY version DESC LIMIT 1;
   ROLLBACK;
   ```

3. **The read-only plan** from the branch checkout. It must report `26 applied; 1 pending: 20261224000000_phase2_m3c_neza_2` and list nothing else as pending. Stop on anything else, for example PR #3's `20261101000000`.
4. **A quiet window.** The migration starts with `LOCK TABLE ... IN ACCESS EXCLUSIVE MODE NOWAIT` on `settings_versions` and `neza_daily_counters`, and `SHARE ROW EXCLUSIVE MODE NOWAIT` on `staff_members`. `NOWAIT` means it does not queue behind a request that is reading settings or counting a Neza event at that instant: it fails at once with `55P03`, rolls back cleanly and changes nothing. That is by design, so the migration can never form a lock cycle with a settings save or a counter write in flight. **If it fails with `55P03`, nothing is broken: run it again in a quieter moment.** Nearly every page reads the settings, so expect to retry on a busy shop. Once it holds the locks, requests that read settings wait until it commits; the tables are small, so that takes moments. This was not rehearsed under live traffic.

| Target | Read-only plan | Apply, once authorized |
| --- | --- | --- |
| Production before the split is verified | `npm run hosted:migrate -- --legacy-prod-staging-file` | `npm run hosted:migrate -- --legacy-prod-staging-file --apply --confirm PRODUCTION` |
| Isolated staging (when it exists) | `npm run staging:migrate` | `npm run staging:migrate -- --apply --confirm STAGING` |
| Production after the split | `npm run prod:migrate` | `npm run prod:migrate -- --apply --confirm PRODUCTION` |

**After the apply, before merging,** run these read-only checks on the same database:

```sql
BEGIN READ ONLY;
-- the new setting column: must be boolean, NO, false
SELECT data_type, is_nullable, column_default FROM information_schema.columns
 WHERE table_schema = 'commerce' AND table_name = 'settings_versions'
   AND column_name = 'neza_marketplace_enabled';
-- both switches in the current settings: must be false, false
SELECT neza_marketplace_enabled, marketplace_enabled
  FROM commerce.settings_versions ORDER BY version DESC LIMIT 1;
-- no settings version has Neza's marketplace switch on: must be 0
SELECT count(*) FROM commerce.settings_versions WHERE neza_marketplace_enabled;
-- the new table has the same owner as the rest of the schema, and is empty: must be true, 0
SELECT t.tableowner = s.tableowner FROM pg_tables t, pg_tables s
 WHERE t.schemaname = 'commerce' AND t.tablename = 'neza_knowledge_entries'
   AND s.schemaname = 'commerce' AND s.tablename = 'settings_versions';
SELECT count(*) FROM commerce.neza_knowledge_entries;
-- its two indexes: must be 2
SELECT count(*) FROM pg_indexes WHERE schemaname = 'commerce' AND tablename = 'neza_knowledge_entries'
   AND indexname IN ('neza_knowledge_entries_slug_locale_key',
                     'neza_knowledge_entries_locale_status_topic_updated_idx');
-- the slug index is unique on (slug, locale): must be 1
SELECT count(*) FROM pg_indexes WHERE schemaname = 'commerce'
   AND indexname = 'neza_knowledge_entries_slug_locale_key'
   AND indexdef LIKE 'CREATE UNIQUE INDEX%(slug, locale)';
-- the read index has its five columns in order: must be 1
SELECT count(*) FROM pg_indexes WHERE schemaname = 'commerce'
   AND indexname = 'neza_knowledge_entries_locale_status_topic_updated_idx'
   AND indexdef LIKE '%(locale, status, topic, updated_at DESC, id DESC)';
-- the enum: must be {DRAFT,PUBLISHED,ARCHIVED}
SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) FROM pg_enum e
  JOIN pg_type t ON t.oid = e.enumtypid JOIN pg_namespace n ON n.oid = t.typnamespace
 WHERE n.nspname = 'commerce' AND t.typname = 'NezaKnowledgeStatus';
-- the runtime role may read, add and change entries, never delete: must be true, true, true, false, false
SELECT has_table_privilege('beautybox_runtime', 'commerce.neza_knowledge_entries', 'SELECT'),
       has_table_privilege('beautybox_runtime', 'commerce.neza_knowledge_entries', 'INSERT'),
       has_table_privilege('beautybox_runtime', 'commerce.neza_knowledge_entries', 'UPDATE'),
       has_table_privilege('beautybox_runtime', 'commerce.neza_knowledge_entries', 'DELETE'),
       has_table_privilege('beautybox_runtime', 'commerce.neza_knowledge_entries', 'TRUNCATE');
-- the counter check is validated and names 14 events, the four new ones among them: must be true, 14, true
SELECT c.convalidated,
       (SELECT count(*) FROM regexp_matches(pg_get_constraintdef(c.oid), '''[A-Z_]+''', 'g')),
       pg_get_constraintdef(c.oid) LIKE '%ZERO_MATCH_CATEGORY%'
         AND pg_get_constraintdef(c.oid) LIKE '%NOT_SURE%'
         AND pg_get_constraintdef(c.oid) LIKE '%HANDOVER%'
         AND pg_get_constraintdef(c.oid) LIKE '%VENDOR_ONBOARDING%'
  FROM pg_constraint c
 WHERE c.conrelid = 'commerce.neza_daily_counters'::regclass
   AND c.conname = 'neza_daily_counters_event_check';
ROLLBACK;
```

Then repeat the read-only plan: it must report `27 applied; 0 pending`.

**After the merge,** confirm `X-Beautybox-Revision` on both `https://beautyboxmarket.com` and `https://staging.beautyboxmarket.com`: each must answer the merge commit. Then check in Staff → Settings that the Neza marketplace switch ("Let Neza search shops, bundles and Kigali delivery estimates (still shows only shops visible to shoppers)") is off and that `marketplaceEnabled` is still off, and that `GET /api/v1/staff/neza-knowledge` answers `401` without a staff session.

**Turning Neza's marketplace switch on is a separate step, and not part of this runbook.** It changes only through Staff → Settings, which versions and audits it. Before it is turned on for the public: a native French speaker reviews the fixed wording in `src/modules/neza/concierge-copy.ts` and the French chat labels (DR-196), and the founder decides. While `marketplaceEnabled` is off, turning Neza's switch on shows no third-party shop or product (DR-194).

**Rollback.** Leave the schema in place.

- **Everything is additive.** The M3b-2 build (`25fc557`, live as `08f3c21` with its documents) ignores the new column and table; its settings saves omit the column, so the default `false` applies, and it writes only the 10 earlier counter events, which the wider check still allows. The DR-037 run for `25fc557` passed on 23 December 2026 ([evidence](TEST-EVIDENCE.md#dr-037-live-25fc557-on-m3c-compatibility-check--23-december-2026)).
- **A rolled-back build turns Neza's switch off at its next settings save,** because each save writes a new settings version without the column. Published knowledge entries stay in the table, unread, and counter rows for the four new events stay, uncounted further.
- **Do not narrow the counter check or drop the table by hand.** Rows with the new events would break a narrower check.
- **The rollback floor does not change:** it is still the M2a build (DR-180).

### Phase 2 Milestone 4a: shopper accounts and seller statements (24 December 2026)

M4a adds one migration (DR-199 to DR-202, contract CC-57): `20261225000000_phase2_m4a_accounts`. **It was applied to the hosted `PRODUCTION` database on 24 December 2026 at 23:39 UTC, before the merge** ([evidence](TEST-EVIDENCE.md#phase-2-milestone-4a-deployed--24-december-2026)). The M4a build reads the new settings column on every settings read, so apply the migration **before** merging M4a to `main`. `shopperAccountsEnabled` starts `false`: applying the migration and deploying the build opens no sign-in, account page or account API. **Seller statements have no switch** and go live with the build.

What the migration changes:

- **One new settings column.** `settings_versions.shopper_accounts_enabled` (`boolean NOT NULL DEFAULT false`).
- **Seven new tables:** `customer_profiles`, `customer_sessions`, `customer_codes`, `order_claims`, `customer_addresses`, `customer_favorites` and `identity_deletion_reservations`, with their checks and indexes. Their foreign keys point at `orders`, `products` and `customer_profiles`.
- **Runtime grants (DR-009).** `beautybox_runtime` gets `SELECT, INSERT, UPDATE` on all seven, and `DELETE` only on sessions, codes, addresses and favourites. No `TRUNCATE`.
- It drops and renames nothing, adds no value to an existing enum (so no job type) and backfills no rows.

**Before the hosted apply.** Do these in order. Stop at the first one that fails, and report it; do not edit rows by hand.

1. **DR-037 compatibility of the live build. Passed on 24 December 2026 for `5371e00`** (the M3c code of `ade5391` with its documents): 76 of 76 browser tests and 306 of 306 integration tests on the migrated schema ([evidence](TEST-EVIDENCE.md#dr-037-live-5371e00-on-m4a-compatibility-check--24-december-2026)). One plain index on the new, empty `order_claims` table (`order_claims_order_id_revoked_at_idx`) was added to the file after that check; no build before M4a uses the table. Read `X-Beautybox-Revision` on both hosts first. If the live build has any other code change, repeat the check for that revision.
2. **The database is in the state the migration expects.** Run this read-only query.

   ```sql
   BEGIN READ ONLY;
   -- the new setting column is not there yet: must be 0
   SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'commerce' AND table_name = 'settings_versions'
      AND column_name = 'shopper_accounts_enabled';
   -- none of the new tables is there yet: must be 0
   SELECT count(*) FROM pg_tables WHERE schemaname = 'commerce' AND tablename IN (
     'customer_profiles', 'customer_sessions', 'customer_codes', 'order_claims',
     'customer_addresses', 'customer_favorites', 'identity_deletion_reservations');
   -- the runtime group role the grants name exists: must be 1
   SELECT count(*) FROM pg_roles WHERE rolname = 'beautybox_runtime';
   ROLLBACK;
   ```

3. **The read-only plan** from the branch checkout, updated from `main`. It must report `27 applied; 1 pending: 20261225000000_phase2_m4a_accounts` and list nothing else as pending. Stop on anything else, for example PR #3's `20261101000000`.
4. **A quiet window.** The migration takes its locks up front with `NOWAIT`: `ACCESS EXCLUSIVE` on `settings_versions`, `SHARE ROW EXCLUSIVE` on `orders` and `products`. If one is in use at that instant it stops with `55P03`, rolls back completely and changes nothing. **If that happens, nothing is broken: run it again in a quieter moment.** Locally it took 76 to 139 milliseconds. It was not rehearsed under live traffic.

| Target | Read-only plan | Apply, once authorized |
| --- | --- | --- |
| Production before the split is verified | `npm run hosted:migrate -- --legacy-prod-staging-file` | `npm run hosted:migrate -- --legacy-prod-staging-file --apply --confirm PRODUCTION` |
| Isolated staging (when it exists) | `npm run staging:migrate` | `npm run staging:migrate -- --apply --confirm STAGING` |
| Production after the split | `npm run prod:migrate` | `npm run prod:migrate -- --apply --confirm PRODUCTION` |

**After the apply, before merging,** run these read-only checks on the same database:

```sql
BEGIN READ ONLY;
-- the new setting column: must be boolean, NO, false
SELECT data_type, is_nullable, column_default FROM information_schema.columns
 WHERE table_schema = 'commerce' AND table_name = 'settings_versions'
   AND column_name = 'shopper_accounts_enabled';
-- no settings version has accounts on: must be 0
SELECT count(*) FROM commerce.settings_versions WHERE shopper_accounts_enabled;
-- the seven tables, with the owner of the rest of the schema: must be 7
SELECT count(*) FROM pg_tables t JOIN pg_tables s
    ON s.schemaname = 'commerce' AND s.tablename = 'settings_versions' AND s.tableowner = t.tableowner
 WHERE t.schemaname = 'commerce' AND t.tablename IN (
   'customer_profiles', 'customer_sessions', 'customer_codes', 'order_claims',
   'customer_addresses', 'customer_favorites', 'identity_deletion_reservations');
-- one active claim per order, one account per address: must be 2
SELECT count(*) FROM pg_indexes WHERE schemaname = 'commerce'
   AND indexname IN ('order_claims_one_active_per_order_key', 'customer_profiles_active_email_key')
   AND indexdef LIKE 'CREATE UNIQUE INDEX%WHERE%';
-- what the runtime role may do. Must be true, true, true, false for every table; the last column (DELETE)
-- must be true only for customer_sessions, customer_codes, customer_addresses and customer_favorites
SELECT t.name, has_table_privilege('beautybox_runtime', 'commerce.' || t.name, 'SELECT') AS s,
       has_table_privilege('beautybox_runtime', 'commerce.' || t.name, 'INSERT') AS i,
       has_table_privilege('beautybox_runtime', 'commerce.' || t.name, 'UPDATE') AS u,
       has_table_privilege('beautybox_runtime', 'commerce.' || t.name, 'TRUNCATE') AS t,
       has_table_privilege('beautybox_runtime', 'commerce.' || t.name, 'DELETE') AS d
  FROM (VALUES ('customer_profiles'), ('customer_sessions'), ('customer_codes'), ('order_claims'),
               ('customer_addresses'), ('customer_favorites'), ('identity_deletion_reservations')) AS t(name);
ROLLBACK;
```

Then repeat the read-only plan: it must report `28 applied; 0 pending`.

**After the merge,** confirm `X-Beautybox-Revision` on both `https://beautyboxmarket.com` and `https://staging.beautyboxmarket.com`: each must answer the merge commit. Check in Staff → Settings that shopper accounts are off, that `GET /api/v1/account/session` answers `404`, and that `GET /api/v1/vendor/statements` answers `401` without a seller session.

**Turning shopper accounts on is a separate founder step, and not part of this runbook.** It changes only through Staff → Settings. The conditions are in [RELEASE-CHECKLIST](RELEASE-CHECKLIST.md), under "M4a prerequisites".

**What to watch once accounts are on.** `replaced_account_not_closed`: somebody signed in over another account, and that account's saved orders could not be closed in the browser within about a second. `ended_session_not_closed`: the same, for a sign-in that had ended on another device; one is harmless, because the next page load tries again, but repeated ones mean that it keeps failing. `identity_deletion_failed` at error level: a deleted account's Supabase user could not be removed after 10 tries.

**Rollback.** Leave the schema in place.

- **Everything is additive.** The M3c build ignores the new column and tables. The rollback floor does not change: it is still the M2a build (DR-180).
- **An older build turns accounts off at its next settings save,** because it writes a new settings version without the column. An administrator turns them on again after rolling forward.
- **Claims need a look before accounts go on again.** While accounts are off, or an older build is live, a support reissue on that older build, or a payment retried by somebody else, does not end an existing claim. Before switching accounts back on, find the orders whose access was reissued, or that were paid again, since the switch-off, and end their claims, with the founder's approval.
- **Access closed by leaving an account stays closed** in that browser while the M4a build is live, also with accounts off, until the same bag is paid again there. For a paid order, support reissues the link. For an unpaid one, staff create a new checkout.
- **Once accounts have been on, prefer switching them off over going back to the M3c build.** The M3c build ignores closed access at checkout:
  - It shows the recipient's name, phone and e-mail again at checkout to whoever uses that browser next, when a payment was still being checked as the shopper signed out.
  - A bag paid again there does not open its order: the payer needs a link reissued by support.
  - Old codes and sessions, and the logins of deleted accounts, are not cleaned up until M4a is live again.
- **If the M3c build must go live after accounts have been on,** first list the checkouts that this affects, read-only: an order with `guest_access_revoked_at` set, in state `AWAITING_PAYMENT`, whose checkout is `PAYMENT_PENDING`. Clearing their recipient details by SQL changes live data, so it needs the founder's approval. While accounts have never been on, no such checkout can exist and the rollback is safe as it is.

### Phase 2 Milestone 4b: return requests and verified reviews (25 December 2026)

M4b adds one migration (DR-203, DR-204, contract CC-58): `20261228000000_phase2_m4b_returns_reviews`. **It was applied to the hosted `PRODUCTION` database on 25 December 2026 at 13:58 UTC, before the merge** ([evidence](TEST-EVIDENCE.md#phase-2-milestone-4b-deployed--25-december-2026)). The M4b build reads the new settings columns on every settings read, so apply the migration **before** merging M4b to `main`. Both switches start `false`: applying the migration and deploying the build opens no return request and no review.

What the migration changes:

- **Two new settings columns.** `settings_versions.return_requests_enabled` and `reviews_enabled` (`boolean NOT NULL DEFAULT false`).
- **Five new tables:** `return_requests`, `return_request_lines`, `product_reviews`, `vendor_shop_reviews` and `review_reports`, with their checks and indexes, and three guard triggers on the new tables.
- **One nullable column on `return_records`** (`return_request_id`) **and three on `vendor_payouts`** (`payout_number`, `balance_left_rwf`, `earnings_counted`), which are filled together or not at all.
- **Runtime grants (DR-009).** `beautybox_runtime` gets `SELECT, INSERT, UPDATE` on the five tables. No `DELETE`, no `TRUNCATE`.
- It drops and renames nothing, adds no value to an existing enum (so no job type) and backfills no rows.

**Before the hosted apply.** Do these in order. Stop at the first one that fails, and report it; do not edit rows by hand.

1. **DR-037 compatibility of the live build. Passed on 25 December 2026 for `3b1319f`** (the M4a code of `c5cbb97` with its documents), in both directions ([evidence](TEST-EVIDENCE.md#dr-037-live-3b1319f-on-m4b-compatibility-check--25-december-2026)). Read `X-Beautybox-Revision` on both hosts first. If the live build has any other code change, repeat the check for that revision.
2. **The database is in the state the migration expects.** Run this read-only query.

   ```sql
   BEGIN READ ONLY;
   -- none of the new columns is there yet: must be 0
   SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'commerce' AND (table_name, column_name) IN (
      ('settings_versions', 'return_requests_enabled'), ('settings_versions', 'reviews_enabled'),
      ('return_records', 'return_request_id'), ('vendor_payouts', 'payout_number'),
      ('vendor_payouts', 'balance_left_rwf'), ('vendor_payouts', 'earnings_counted'));
   -- none of the new tables is there yet: must be 0
   SELECT count(*) FROM pg_tables WHERE schemaname = 'commerce' AND tablename IN (
     'return_requests', 'return_request_lines', 'product_reviews', 'vendor_shop_reviews', 'review_reports');
   -- the runtime group role the grants name exists: must be 1
   SELECT count(*) FROM pg_roles WHERE rolname = 'beautybox_runtime';
   -- payouts made before M4b: expected 0 (marketplace sales are off)
   SELECT count(*) FROM commerce.vendor_payouts;
   ROLLBACK;
   ```

   A payout made before M4b does not block the migration. It has no record of what it left behind, so a later return request may hold back more than needed for that shop, never less. Tell the founder if the count is not 0.

3. **The read-only plan** from the branch checkout, updated from `main`. It must report `28 applied; 1 pending: 20261228000000_phase2_m4b_returns_reviews` and list nothing else as pending. Stop on anything else, for example PR #3's `20261101000000`.
4. **A quiet window.** The migration takes its locks up front with `NOWAIT`: `ACCESS EXCLUSIVE` on `return_records`, `vendor_payouts` and `settings_versions`; `SHARE ROW EXCLUSIVE` on `orders`, `vendor_orders`, `order_lines`, `products`, `customer_profiles` and `sellers`. If one is in use at that instant it stops with `55P03`, rolls back completely and changes nothing. **If that happens, nothing is broken: run it again in a quieter moment.** It was not rehearsed under live traffic.

| Target | Read-only plan | Apply, once authorized |
| --- | --- | --- |
| Production before the split is verified | `npm run hosted:migrate -- --legacy-prod-staging-file` | `npm run hosted:migrate -- --legacy-prod-staging-file --apply --confirm PRODUCTION` |
| Isolated staging (when it exists) | `npm run staging:migrate` | `npm run staging:migrate -- --apply --confirm STAGING` |
| Production after the split | `npm run prod:migrate` | `npm run prod:migrate -- --apply --confirm PRODUCTION` |

**After the apply, before merging,** run these read-only checks on the same database:

```sql
BEGIN READ ONLY;
-- the two setting columns: must be 2 rows, each boolean, NO, false
SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
 WHERE table_schema = 'commerce' AND table_name = 'settings_versions'
   AND column_name IN ('return_requests_enabled', 'reviews_enabled') ORDER BY column_name;
-- no settings version has either switch on: must be 0
SELECT count(*) FROM commerce.settings_versions WHERE return_requests_enabled OR reviews_enabled;
-- the four other new columns, all nullable: must be 4
SELECT count(*) FROM information_schema.columns
 WHERE table_schema = 'commerce' AND is_nullable = 'YES' AND (table_name, column_name) IN (
   ('return_records', 'return_request_id'), ('vendor_payouts', 'payout_number'),
   ('vendor_payouts', 'balance_left_rwf'), ('vendor_payouts', 'earnings_counted'));
-- the five tables, with the owner of the rest of the schema: must be 5
SELECT count(*) FROM pg_tables t JOIN pg_tables s
    ON s.schemaname = 'commerce' AND s.tablename = 'settings_versions' AND s.tableowner = t.tableowner
 WHERE t.schemaname = 'commerce' AND t.tablename IN (
   'return_requests', 'return_request_lines', 'product_reviews', 'vendor_shop_reviews', 'review_reports');
-- the guard triggers, switched on: must be 3
SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgenabled = 'O' AND tgname IN (
  'return_request_lines_tenant_guard', 'product_reviews_tenant_guard', 'vendor_shop_reviews_tenant_guard');
-- one review per order line and per shop's part, one payout number per shop: must be 3
SELECT count(*) FROM pg_indexes WHERE schemaname = 'commerce' AND indexdef LIKE 'CREATE UNIQUE INDEX%'
   AND indexname IN ('product_reviews_order_line_id_key', 'vendor_shop_reviews_vendor_order_id_key',
     'vendor_payouts_seller_id_payout_number_key');
-- what the runtime role may do. Must be true, true, true, false, false for every table
SELECT t.name, has_table_privilege('beautybox_runtime', 'commerce.' || t.name, 'SELECT') AS s,
       has_table_privilege('beautybox_runtime', 'commerce.' || t.name, 'INSERT') AS i,
       has_table_privilege('beautybox_runtime', 'commerce.' || t.name, 'UPDATE') AS u,
       has_table_privilege('beautybox_runtime', 'commerce.' || t.name, 'TRUNCATE') AS t,
       has_table_privilege('beautybox_runtime', 'commerce.' || t.name, 'DELETE') AS d
  FROM (VALUES ('return_requests'), ('return_request_lines'), ('product_reviews'),
               ('vendor_shop_reviews'), ('review_reports')) AS t(name);
ROLLBACK;
```

Then repeat the read-only plan: it must report `29 applied; 0 pending`.

**After the merge,** confirm `X-Beautybox-Revision` on both `https://beautyboxmarket.com` and `https://staging.beautyboxmarket.com`: each must answer the merge commit. Check in Staff → Settings that return requests and reviews are off, that Staff → Returns shows "Page not found" and Staff → Reviews says "Verified reviews are off.", and that the reviews of a product (`GET /api/v1/catalog/products/{slug}/reviews`) answer `404`. Judge the Returns page by what it shows: its HTTP status can be 200, as with other staff pages that load in steps.

**Turning on return requests or reviews is a separate founder step, and not part of this runbook.** Each changes only through Staff → Settings. The conditions are in [RELEASE-CHECKLIST](RELEASE-CHECKLIST.md), under "M4b prerequisites".

**Rollback.** Leave the schema in place.

- **Everything is additive.** The M4a build ignores the new columns and tables. The rollback floor does not change: it is still the M2a build (DR-180).
- **An older build turns both switches off at its next settings save,** because it writes a new settings version without them. That includes a save that still reaches the old build during the deployment. Check the switches in Staff → Settings after a deployment or a rollback.
- **Once return requests have been on, finish the open ones before going back to an older build:** switch return requests off, then record, decline or close every open request in Staff → Returns. An older build does not show them and does not hold back their earnings from a payout.
- **A payout made by an older build after M4b** has no record of what it left behind. A later request may then hold back more than needed for that shop, never less.
- **Older builds show no ratings and no reviews.** Nothing is lost; they show again after rolling forward.

### Phase 2 Milestone 4: keeping periods (25 December 2026)

One small migration (DR-206): `20261229000000_phase2_m4_retention`. **Merged and live on both shop hosts at `50b2abd` ([PR #120](https://github.com/Joshuahobby/BeautyBOX/pull/120)) since 25 December 2026, 21:46 UTC, with migration `20261229000000_phase2_m4_retention` applied to the hosted `PRODUCTION` database at 21:44 UTC, before the merge** ([evidence](TEST-EVIDENCE.md#phase-2-milestone-4-approved-texts-deployed--25-december-2026)). The new build deletes handled review reports. Without the privilege that this migration gives, that clean-up fails, is logged as `review_reports_deleted_failed` and is tried again at the next run; nothing else stops. Apply the migration **before** the merge.

What it changes: two partial indexes (`return_requests_words_idx`, `review_reports_resolved_idx`) and `DELETE` on `commerce.review_reports` for `beautybox_runtime`. It changes no table and no row. While it builds the indexes, writes to those two tables wait; both are empty until the switches go on.

**Before the hosted apply**, in order; stop at the first one that fails:

1. **DR-037 compatibility of the live build** `caa1a01` (and `1ae43cc`'s documents on top of it) on the new schema ([evidence](TEST-EVIDENCE.md#phase-2-milestone-4-approved-texts-and-keeping-periods--25-december-2026)). Read `X-Beautybox-Revision` on both hosts first.
2. **This read-only query.**

   ```sql
   BEGIN READ ONLY;
   -- neither index is there yet: must be 0
   SELECT count(*) FROM pg_indexes WHERE schemaname = 'commerce' AND indexname IN ('return_requests_words_idx', 'review_reports_resolved_idx');
   -- the runtime group role exists: must be 1
   SELECT count(*) FROM pg_roles WHERE rolname = 'beautybox_runtime';
   -- return requests and reports so far: expected 0 and 0, because both switches have been off
   SELECT count(*) FROM commerce.return_requests;
   SELECT count(*) FROM commerce.review_reports;
   ROLLBACK;
   ```

3. **The read-only plan** (the same commands as for M4b above). It must report `29 applied; 1 pending: 20261229000000_phase2_m4_retention` and nothing else.

**After the apply, before merging:**

```sql
BEGIN READ ONLY;
-- both indexes, valid: must be 2
SELECT count(*) FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
 WHERE i.indisvalid AND c.relname IN ('return_requests_words_idx', 'review_reports_resolved_idx');
-- the only one of the five tables with DELETE is review_reports: must be that one row
SELECT t.name FROM (VALUES ('return_requests'), ('return_request_lines'), ('product_reviews'), ('vendor_shop_reviews'), ('review_reports')) AS t(name)
 WHERE has_table_privilege('beautybox_runtime', 'commerce.' || t.name, 'DELETE');
-- no TRUNCATE: must be false
SELECT has_table_privilege('beautybox_runtime', 'commerce.review_reports', 'TRUNCATE');
ROLLBACK;
```

Then the read-only plan must report `30 applied; 0 pending`. **After the merge,** confirm `X-Beautybox-Revision` on both hosts, and that `/help/delivery-returns` and the homepage answer on returns say "7 times 24 hours".

**Rollback.** Leave the schema in place: the M4b build does not use the indexes or the privilege. Before going back to the M4b build with return requests or reviews on, know that it shows the older sentences and erases nothing.

### Phase 2 Milestone 4: returns fixes (26 December 2026)

One migration (DR-208): `20261230000000_phase2_m4_direct_refunds`. **Merged and live on both shop hosts at `627eb45` ([PR #122](https://github.com/Joshuahobby/BeautyBOX/pull/122)) since 26 December 2026, 12:07 UTC, with migration `20261230000000_phase2_m4_direct_refunds` applied to the hosted `PRODUCTION` database at 12:05 UTC, before the merge** ([evidence](TEST-EVIDENCE.md#phase-2-milestone-4-returns-fixes-deployed--26-december-2026)). The new build reads the new table on the staff overview, the Finance page, every staff order page for Finance and administrators, the order page of a shopper whose return is recorded, and when an account is deleted, so apply the migration **before** the merge; without it those pages fail.

What it changes: the new table `commerce.direct_refund_payments` with a guard trigger, an append-only trigger, and `SELECT` and `INSERT` for `beautybox_runtime`. It changes no existing table and no row. The foreign key takes a short lock on `refund_obligations`; after 5 seconds without it the migration stops, changes nothing and can be run again.

**Before the hosted apply**, in order; stop at the first one that fails:

1. **DR-037 compatibility of the live build** on the new schema: ✅ passed on 26 December 2026 for `50b2abd`, whose application code `1f98c69` shares ([evidence](TEST-EVIDENCE.md#phase-2-milestone-4-returns-fixes--26-december-2026)). Read `X-Beautybox-Revision` on both hosts first.
2. **This read-only query.**

   ```sql
   BEGIN READ ONLY;
   -- not there yet: must be null
   SELECT to_regclass('commerce.direct_refund_payments');
   -- the runtime group role exists: must be 1
   SELECT count(*) FROM pg_roles WHERE rolname = 'beautybox_runtime';
   -- what BeautyBOX owes shoppers directly so far. Each will show as "Not paid yet" until Finance records its payment
   SELECT count(*), coalesce(sum(amount_rwf), 0) FROM commerce.refund_obligations WHERE source = 'SHORTFALL_PLATFORM';
   ROLLBACK;
   ```

3. **The read-only plan** (the same commands as for M4b above). It must report `30 applied; 1 pending: 20261230000000_phase2_m4_direct_refunds` and nothing else.

**After the apply, before merging:**

```sql
BEGIN READ ONLY;
-- must be true, true, false, false, false
SELECT p, has_table_privilege('beautybox_runtime', 'commerce.direct_refund_payments', p)
  FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p;
-- both triggers: must be 2
SELECT count(*) FROM pg_trigger WHERE tgrelid = 'commerce.direct_refund_payments'::regclass AND NOT tgisinternal;
ROLLBACK;
```

Then the read-only plan must report `31 applied; 0 pending`. **After the merge,** confirm `X-Beautybox-Revision` on both hosts.

**Rollback.** Leave the table in place: the build `50b2abd` ignores it. That build tells a shopper again that we will contact them about a direct refund that is already paid, and has no place to record one.

### Pickup-address change (30 December 2026)

One migration (DR-213): `20261230100000_phase2_pickup_address_change`. **Applied to the hosted `PRODUCTION` database on 30 December 2026 at 22:42 UTC, before the merge, and merged: live on both shop hosts at `f0392a1` since 30 December 2026, 22:46 UTC** ([evidence](TEST-EVIDENCE.md#seller-changes-merged-and-live--30-december-2026)). The steps below are kept as the record of what was done. The new build reads the new table on the seller's pickup-address screen, on every staff shop page and on the staff overview, so apply the migration **before** the merge; without it those pages fail.

What it changes: the new table `commerce.dispatch_location_changes` with a guard trigger (the location and the member must belong to the shop), a one-waiting-request-per-shop index, and `SELECT`, `INSERT` and `UPDATE` for `beautybox_runtime` (no `DELETE`, no `TRUNCATE`). It changes no existing table and no row. The foreign keys take a short lock on `seller_memberships`, `sellers` and `dispatch_locations`, taken with `NOWAIT`: after contention the migration stops, changes nothing and can be run again.

**Before the hosted apply**, in order; stop at the first one that fails:

1. **DR-037 compatibility of the live build** on the new schema: run it as for the earlier migrations. The live build does not know the table, so it should pass.
2. **This read-only query.**

   ```sql
   BEGIN READ ONLY;
   -- not there yet: must be null
   SELECT to_regclass('commerce.dispatch_location_changes');
   -- the runtime group role exists: must be 1
   SELECT count(*) FROM pg_roles WHERE rolname = 'beautybox_runtime';
   -- every shop has at most one active pickup address: must be 0 rows
   SELECT seller_id FROM commerce.dispatch_locations WHERE is_active GROUP BY seller_id HAVING count(*) > 1;
   ROLLBACK;
   ```

3. **The read-only plan** (the same commands as for M4b above). It must report `31 applied; 1 pending: 20261230100000_phase2_pickup_address_change` and nothing else.

**After the apply, before merging:**

```sql
BEGIN READ ONLY;
SELECT to_regclass('commerce.dispatch_location_changes');
-- the table is empty: must be 0
SELECT count(*) FROM commerce.dispatch_location_changes;
-- no DELETE and no TRUNCATE for the runtime role: both must be false
SELECT has_table_privilege('beautybox_runtime', 'commerce.dispatch_location_changes', 'DELETE');
SELECT has_table_privilege('beautybox_runtime', 'commerce.dispatch_location_changes', 'TRUNCATE');
ROLLBACK;
```

Then the read-only plan must report `32 applied; 0 pending`. **After the merge,** confirm `X-Beautybox-Revision` on both hosts and that `/vendor/settings` of an approved owner shows "Change pickup address". Do not move a real shop's address to test it: use a synthetic shop on staging, confirm the move as OPERATIONS and check that a delivery quote made before it is refused at payment.

**Rollback.** Leave the table in place: the previous build ignores it. With that build a seller cannot ask for a move (the screen and the routes are gone), and a request that is still waiting is not shown to Operations; decide it first.

### Seller pause (30 December 2026)

One migration (DR-214): `20261230200000_phase2_shop_pause`. **Applied to the hosted `PRODUCTION` database on 30 December 2026 at 22:42 UTC, before the merge, and merged: live on both shop hosts at `f0392a1` since 30 December 2026, 22:46 UTC** ([evidence](TEST-EVIDENCE.md#seller-changes-merged-and-live--30-december-2026)). The steps below are kept as the record of what was done. It comes after `20261230100000_phase2_pickup_address_change`, so apply that one first. The new build reads the new column wherever it reads a shop, so apply the migration **before** the merge; without it the seller and staff pages fail.

What it changes: one nullable column, `commerce.sellers.owner_paused_at`, and a check, `sellers_owner_paused_check`, that keeps it empty unless the shop is paused (`owner_paused_at IS NULL OR is_paused`). It changes no row. It takes an exclusive lock on `commerce.sellers` with `NOWAIT`: after contention the migration stops, changes nothing and can be run again. Adding the check reads every shop once, which is quick.

**Before the hosted apply**, in order; stop at the first one that fails:

1. **DR-037 compatibility of the live build** on the new schema, as for the earlier migrations. The live build does not know the column, so it should pass.
2. **This read-only query.**

   ```sql
   BEGIN READ ONLY;
   -- not there yet: must be 0
   SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'commerce' AND table_name = 'sellers' AND column_name = 'owner_paused_at';
   ROLLBACK;
   ```

3. **The read-only plan** (the same commands as for M4b above). With the pickup migration already applied it must report `32 applied; 1 pending: 20261230200000_phase2_shop_pause` and nothing else.

**After the apply, before merging:**

```sql
BEGIN READ ONLY;
-- the column exists: must be 1
SELECT count(*) FROM information_schema.columns
 WHERE table_schema = 'commerce' AND table_name = 'sellers' AND column_name = 'owner_paused_at';
-- no shop is marked yet: must be 0
SELECT count(*) FROM commerce.sellers WHERE owner_paused_at IS NOT NULL;
-- the check exists: must be 1
SELECT count(*) FROM pg_constraint WHERE conname = 'sellers_owner_paused_check';
ROLLBACK;
```

Then the read-only plan must report `33 applied; 0 pending`. **After the merge,** confirm `X-Beautybox-Revision` on both hosts and that the Shop tab of an approved owner shows "Pause my shop". Do not pause a real shop to test it: use a synthetic shop on staging, pause it, check that `/shops/{slug}` answers `PAUSED` and that a paid order of that shop can still be accepted, then open it again.

**Rollback.** Leave the column and the check in place: the previous build ignores the column. That build has no pause screen, refuses every order command of a paused shop, and cannot resume or approve a shop whose owner paused it (the check refuses `is_paused = false` while the mark is set). Before going back, list the shops that are paused by their owners (`SELECT id, name FROM commerce.sellers WHERE owner_paused_at IS NOT NULL;`) and ask them to open their shops. A shop still paused when the old build runs stays hidden and cannot be opened without a data fix, which the founder must decide.

### Seller closes the shop (30 December 2026)

**No migration** (DR-215): the status `CLOSED` already exists and no constraint refers to it. **Merged: live on both shop hosts at `f0392a1` since 30 December 2026, 22:46 UTC** ([evidence](TEST-EVIDENCE.md#seller-changes-merged-and-live--30-december-2026)). It needs the pause migration (`20261230200000_phase2_shop_pause`) first only because it sits on the same branch; the closing itself reads no new column. The build changes what a closed shop's owner can open, what Finance's payout list shows, and what the seller step-up route accepts.

**After the merge, on staging only,** with a synthetic shop that has no orders: open Shop settings and check "Close my shop" is there; close the shop with the word and the e-mailed code; check `/shops/{slug}` answers 404, the owner is sent to "Your shop is closed" with the money and statements, and the shop's balance shows in Finance's payout list with "Shop closed". **Do not close a real shop to test it: closing cannot be undone.** If the synthetic shop must be used again, the founder has to repair the row by hand, so use a new one each time.

**Rollback.** Nothing to undo in the database. The previous build treats a closed shop as it did before: no seller access at all, which locks the owner out of the money and statements until the new build is back, and Finance's list would not show it (it lists approved shops only). A shop closed by its owner stays closed under either build.

### BeautyBOX closes a shop (30 December 2026)

One migration (DR-216): `20261230300000_phase2_staff_close_notice`. **Applied to the hosted `PRODUCTION` database on 30 December 2026 at 22:43 UTC, before the merge, and merged: live on both shop hosts at `f0392a1` since 30 December 2026, 22:46 UTC** ([evidence](TEST-EVIDENCE.md#seller-changes-merged-and-live--30-december-2026)). The steps below are kept as the record of what was done. **The screen checks with synthetic shops in these four sections have not been run yet.** It comes after `20261230200000_phase2_shop_pause`, so apply that one first (and the pickup migration before it). The new build reads the new column wherever it reads a shop, so apply the migration **before** the merge; without it the staff shop pages fail.

What it changes: one nullable column, `commerce.sellers.close_notice_given_at`, and a check, `sellers_close_notice_check`, that keeps it empty unless the shop is approved, suspended or closed (`close_notice_given_at IS NULL OR status IN ('APPROVED','SUSPENDED','CLOSED')`). It changes no row. It takes an exclusive lock on `commerce.sellers` with `NOWAIT`: after contention the migration stops, changes nothing and can be run again. Adding the check reads every shop once, which is quick.

**Before the hosted apply**, in order; stop at the first one that fails:

1. **DR-037 compatibility of the live build** on the new schema, as for the earlier migrations. The live build does not know the column, so it should pass.
2. **This read-only query.**

   ```sql
   BEGIN READ ONLY;
   -- not there yet: must be 0
   SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'commerce' AND table_name = 'sellers' AND column_name = 'close_notice_given_at';
   ROLLBACK;
   ```

3. **The read-only plan** (the same commands as for M4b above). With the pause migration already applied it must report `33 applied; 1 pending: 20261230300000_phase2_staff_close_notice` and nothing else.

**After the apply, before merging:**

```sql
BEGIN READ ONLY;
-- the column exists: must be 1
SELECT count(*) FROM information_schema.columns
 WHERE table_schema = 'commerce' AND table_name = 'sellers' AND column_name = 'close_notice_given_at';
-- no shop has been given notice yet: must be 0
SELECT count(*) FROM commerce.sellers WHERE close_notice_given_at IS NOT NULL;
-- the check exists: must be 1
SELECT count(*) FROM pg_constraint WHERE conname = 'sellers_close_notice_check';
ROLLBACK;
```

Then the read-only plan must report `34 applied; 0 pending`. **After the merge, on staging only,** with synthetic shops: sign in as an administrator, open a shop's staff page and check "Close this shop" is there; give a notice, check the owner's and the contact address's e-mails arrive and the shop's status is unchanged, then withdraw it (with seller e-mail switched off, check the notice is refused and no date is recorded); close a second synthetic shop at once with a reason and the word, and check `/shops/{slug}` answers 404 and the owner is sent to "Your shop is closed". Close a third synthetic shop that owes BeautyBOX money and check its "Your shop is closed" page says so and does not promise a payout. Check that an Operations account sees no "Close this shop" section. **Do not close a real shop to test it: closing cannot be undone, and the shop's identity documents are scheduled for deletion.** Use a new synthetic shop each time.

**Rollback.** Leave the column and the check in place: the previous build ignores the column. With that build nobody can give a notice or close a shop from the staff page, a shop already given notice just keeps its status, and the e-mails already sent stay sent. A shop BeautyBOX closed stays closed under either build. The previous build lets Finance check the payout account of an approved shop only, so a closed shop whose account was never checked cannot be paid until the new build is back. The check also refuses moving a shop that holds a notice back to a status other than approved, suspended or closed; the staff decision rules never do that.

### A closed shop's owner applies for a new shop (31 December 2026)

One migration (DR-223, CC-67): `20261231000000_phase2_returning_seller`. **Applied to the hosted `PRODUCTION` database on 31 December 2026 at 07:21 UTC, on the founder's go-ahead of that day and before the merge** ([evidence](TEST-EVIDENCE.md#the-owner-of-a-closed-shop-applies-for-a-new-shop--31-december-2026)): `35 applied; 0 pending`. The change was merged the same day (pull request #142, with #139 and #140), and both shop hosts served `1e63803` when read at 08:38 UTC. The steps below are kept as the record of what was done, and for an isolated staging database later. The new build reads the new column every time a seller's session is resolved, so apply the migration **before** the merge; without it every seller page and seller request fails.

What it changes: one nullable column, `commerce.seller_memberships.superseded_at`; the unique index `seller_memberships_auth_user_id_key` is dropped and replaced by the partial unique index `seller_memberships_auth_user_id_current_key` (one membership per sign-in among those that are not superseded) and the plain index `seller_memberships_auth_user_id_idx`. It changes no row. It takes an exclusive lock on `commerce.seller_memberships` with `NOWAIT`: after contention the migration stops, changes nothing and can be run again. The table is small, so building the two indexes is quick.

**Before the hosted apply**, in order; stop at the first one that fails:

1. **DR-037 compatibility of the live build** on the new schema: run it as for the earlier migrations, for the revision both hosts serve. The live build never writes the column, so for it every membership is current; it looks a membership up by `auth_user_id` with a query that needs no unique index, and it has no upsert on that column (read in the code of `cfff24a`). **Passed on 31 December 2026 for `cfff24a`:** its whole integration suite on a database with the new migration, 102 files and 1,801 tests passed, none failed.
2. **This read-only query.**

   ```sql
   BEGIN READ ONLY;
   -- the column is not there yet: must be 0
   SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'commerce' AND table_name = 'seller_memberships' AND column_name = 'superseded_at';
   -- the index the migration drops is there: must be 1
   SELECT count(*) FROM pg_indexes WHERE schemaname = 'commerce' AND indexname = 'seller_memberships_auth_user_id_key';
   -- and it is an index, not a constraint: must be 0
   SELECT count(*) FROM pg_constraint WHERE conname = 'seller_memberships_auth_user_id_key';
   -- no sign-in has two memberships: must be 0 rows
   SELECT auth_user_id FROM commerce.seller_memberships GROUP BY auth_user_id HAVING count(*) > 1;
   ROLLBACK;
   ```

3. **The read-only plan** (the same commands as for M4b above). It must report `34 applied; 1 pending: 20261231000000_phase2_returning_seller` and nothing else. **Steps 2 and 3 passed on 31 December 2026 at 07:20 and 07:21 UTC.**

**After the apply, before merging:**

```sql
BEGIN READ ONLY;
-- the column exists: must be 1
SELECT count(*) FROM information_schema.columns
 WHERE table_schema = 'commerce' AND table_name = 'seller_memberships' AND column_name = 'superseded_at';
-- nobody has applied again yet: must be 0
SELECT count(*) FROM commerce.seller_memberships WHERE superseded_at IS NOT NULL;
-- the two new indexes exist and the old one is gone: must be 2, then 0
SELECT count(*) FROM pg_indexes WHERE schemaname = 'commerce'
   AND indexname IN ('seller_memberships_auth_user_id_current_key', 'seller_memberships_auth_user_id_idx');
SELECT count(*) FROM pg_indexes WHERE schemaname = 'commerce' AND indexname = 'seller_memberships_auth_user_id_key';
ROLLBACK;
```

Then the read-only plan must report `35 applied; 0 pending`. **Both passed on 31 December 2026 at 07:21 UTC.** **After the merge, on staging only,** with a synthetic shop that has no orders and no money: close it from Shop settings, check the closed-shop page shows "New shop" with "Apply for a new shop", apply, and check the application page opens with "Your earlier shop" on it and that the earlier shop's money page opens and offers nothing to change. As an administrator, check the new application's staff page names the earlier shop, and the closed shop's page names the newer one and shows no button to reset two-step verification. With `vendorSignupEnabled` off, the page must say that applications are closed and show no button. **Do not close a real shop to test it: closing cannot be undone.**

**Rollback.** Leave the column and the indexes in place. Before going back to a build from before this change, read this count on the hosted database:

```sql
BEGIN READ ONLY;
-- sign-ins that have applied again, so have two memberships
SELECT count(*) FROM (
  SELECT auth_user_id FROM commerce.seller_memberships GROUP BY auth_user_id HAVING count(*) > 1
) AS returning_sellers;
ROLLBACK;
```

**With 0, the rollback is clean:** the previous build ignores the column, a closed shop's owner simply has no "New shop" section, and a second membership for a sign-in is still refused, by the partial index. **With 1 or more, do not roll back past this change; fix forward.** An earlier build finds a seller's membership by `auth_user_id` alone and would take whichever of the two rows the database returns first, so a returning seller could be signed in to the closed shop one moment and to the new one the next. Their money is not at risk (a closed shop accepts no change but its payout account, and that needs a code), but their pages would be wrong.

### BeautyBOX's consent to a new shop (31 December 2026)

One migration (DR-224, CC-68): `20261231100000_phase2_new_shop_consent`. **Applied to the hosted `PRODUCTION` database on 31 December 2026 at 09:31 UTC, on the founder's go-ahead of that day and before the merge** ([evidence](TEST-EVIDENCE.md#beautyboxs-consent-before-the-owner-of-a-shop-it-closed-applies-again--31-december-2026)): `36 applied; 0 pending`. The change was merged the same day at 10:43 UTC; both hosts serve `99017e8`. The steps below are kept as the record of what was done, and for an isolated staging database later. The new build reads the new column every time it reads a shop, so apply the migration **before** the merge; without it the seller and staff pages fail.

What it changes: one nullable column, `commerce.sellers.new_shop_allowed_at`, and the check `sellers_new_shop_allowed_check`, which keeps the column empty unless the shop's status is `CLOSED`. It changes no row. It takes an exclusive lock on `commerce.sellers` with `NOWAIT`: after contention the migration stops, changes nothing and can be run again.

**Before the hosted apply**, in order; stop at the first one that fails:

1. **DR-037 compatibility of the live build** on the new schema: run its whole integration suite on a database that has the new migration, for the revision both hosts serve. The live build never names the column, so every shop has it empty and the check refuses nothing that build does. **Passed on 31 December 2026 for `1e63803`:** its whole integration suite on a database with the new migration, 105 files and 1,836 tests passed, none failed.
2. **This read-only query.**

   ```sql
   BEGIN READ ONLY;
   -- the column is not there yet: must be 0
   SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'commerce' AND table_name = 'sellers' AND column_name = 'new_shop_allowed_at';
   -- nor the check: must be 0
   SELECT count(*) FROM pg_constraint WHERE conname = 'sellers_new_shop_allowed_check';
   -- no shop has accepted the Seller Agreement yet: must be 0 (see below)
   SELECT count(*) FROM commerce.sellers WHERE type = 'THIRD_PARTY' AND agreement_version IS NOT NULL;
   -- closed marketplace shops: a number to know, not a condition
   SELECT count(*) FROM commerce.sellers WHERE type = 'THIRD_PARTY' AND status = 'CLOSED';
   ROLLBACK;
   ```

   **If a shop has accepted the agreement, stop before the merge.** This change rewords sections 11.3 and 11.4 under the version `2026-12-v1`, which is right only while nobody has accepted that version. With 1 or more, the wording has to ship as a new version first (a code change: the version, its date and the acceptance rule of DR-175), so tell the founder. On 31 December 2026 at 07:53, 08:57 and 09:31 UTC the count was 0, and so was the count of closed marketplace shops. The migration itself is safe to apply either way.

   Each closed marketplace shop that BeautyBOX closed needs consent before its owner can apply, from the moment the new build is live. An owner who was offered "Apply for a new shop" under the earlier rule and has not applied is no longer offered it.
3. **The read-only plan** (the same commands as for M4b above). It must report `35 applied; 1 pending: 20261231100000_phase2_new_shop_consent` and nothing else. **Steps 2 and 3 passed on 31 December 2026 at 09:31 UTC.**

**After the apply, before merging:**

```sql
BEGIN READ ONLY;
-- the column and the check exist: must be 1 and 1
SELECT count(*) FROM information_schema.columns
 WHERE table_schema = 'commerce' AND table_name = 'sellers' AND column_name = 'new_shop_allowed_at';
SELECT count(*) FROM pg_constraint WHERE conname = 'sellers_new_shop_allowed_check';
-- nobody has been given consent yet: must be 0
SELECT count(*) FROM commerce.sellers WHERE new_shop_allowed_at IS NOT NULL;
ROLLBACK;
```

Then the read-only plan must report `36 applied; 0 pending`. **Both passed on 31 December 2026 at 09:31 UTC.** **After the merge, on staging only,** with a synthetic shop that has no orders and no money: as an administrator close it from its staff page ("Close this shop", at once), then check as its owner that the closed-shop page says BeautyBOX closed the shop and offers no button. On the staff page, check the section "New shop for the owner" says that BeautyBOX closed the shop and reads "Not given", give consent with a reason, and check it reads "Given" with the time and offers "Withdraw consent". As the owner, check "Apply for a new shop" is now offered. Withdraw the consent and check it is gone again. As Operations, check the section shows no button. Check that the two e-mails arrive at an address the founder controls, and that neither carries the reason. **Do not close a real shop to test it: closing cannot be undone.**

**Rollback.** Leave the column and the check in place: the previous build ignores the column. Under that build the owner of a shop BeautyBOX closed can apply without consent again, as DR-223 built it, and nobody can give or withdraw consent; consent already given stays recorded and takes effect again with the new build. The agreement's text goes back with the build, so 11.3 would again say "contact us" where the product offers the application.

### Vercel settings

Check the linked project in `.vercel/project.json` and validate the file with `serverEnv()` first. The script checks app settings but cannot establish project identity. The production slot of a dedicated staging project serves staging.

- Production uses `npm run prod:env-push -- --confirm PRODUCTION --dry-run`.
- Isolated staging uses `npm run staging:env-push -- --target production --confirm STAGING --dry-run`.
- Only while the old staging file holds live settings, use `npm run staging:env-push -- --target production --legacy-prod-staging-file --confirm PRODUCTION --dry-run`.

Only an isolated staging dry run can omit confirmation. For a staging write, keep `--confirm STAGING`. Review the names and lengths. Owner URLs, migration credentials and raw runtime passwords stay local. Remove `--dry-run` only for an authorized push. Blank settings are skipped, so check for stale values separately. Redeploy the verified project and check `X-Beautybox-Revision` on each host.

# Historical deployment notes (DR-044)

## Access wall disabled and launch cleanups on `beautyboxmarket.com` — 7 December 2026 (DR-098)

On 7 December 2026, on the founder's instruction, the pre-launch wall was switched off on Vercel project `beautybox` (`prj_BkUrkPW58Ch09BXfnXdjHEN1f9M2`):

- `APP_ORIGIN=https://beautyboxmarket.com`, `SITE_GATE=off`, and `HOLDING_HOSTS` + `SITE_ACCESS_CODE_HASH` removed in `.env.staging.local` and on Vercel `production`.
- Duplicate Vercel project `app` (`prj_8fgCIM5uoLjR0kPeP86QXu5bvdcG`) deleted so only `beautybox` remains under the `beauty-box` team.
- `www.beautyboxmarket.com` configured with a `308` permanent redirect to `https://beautyboxmarket.com`; `staging.beautyboxmarket.com` kept active without redirect per founder decision (code cleanups keep `staging.beautyboxmarket.com` non-indexed via `robots.ts` + `X-Robots-Tag` and accepted by `assertSameOrigin`).
- Supabase Cron `beautybox-jobs-run` updated to call `https://beautyboxmarket.com/api/v1/internal/jobs/run` every minute (confirmed succeeding).
- Hosted database `commerce.deployment_profile` set to `PRODUCTION` (`demo_data_allowed = false`), `20` remaining active demo stock lots deactivated, `8` pre-launch sandbox test orders closed out from active work queues (`3` cancelled, `5` delivered as sandbox closeouts with suppressed notifications, `1` shelf unit of `BB-HMC-0003-B3D0FFCAAFC1` restored to `3` available), verified with `0` alerts and `0` reconciliation issues.
- External dashboard checks verified & remaining founder web-console settings:
  - Verified read-only: Supabase Auth (`disable_signup = true`, `anonymous_users = false`, 1 active `ADMIN` with 1 verified MFA factor), Supabase Storage (`private-media` private 10 MB, `product-photos` public 5 MB WebP, `0` public policies), and `POST https://beautyboxmarket.com/api/v1/callbacks/pawapay` reachable (unsigned probe rejected `401`).
  - Founder web-console settings to confirm: pawaPay deposit/refund callback URLs (`https://beautyboxmarket.com/api/v1/callbacks/pawapay`), Supabase Auth Redirect URLs (`https://beautyboxmarket.com/staff/reset-password`), and Vercel Hobby → Pro upgrade before commercial sales (G5).

## What is deployed — 29 November 2026

PRs #18, #19, #20, #21 and #23 were merged on 29 November. After PR #21's merge (`8cf0e36`, real offers, DR-073 and DR-074) both `beautyboxmarket.com` and `staging.beautyboxmarket.com` answered with `X-Beautybox-Revision: 8cf0e36…` (checked at 16:42 UTC). PR #23 (bundles, DR-075, CC-28) was merged as `b7f7762`; both hosts now answer `X-Beautybox-Revision: b7f7762…` (verified via header check). The wall held: staging showed "Launching soon" without the access code, `/shop` on the main domain went back to the wall, the API answered 401, and `/staff/offers` went to staff sign-in. The founder confirmed on 29 November that the deployment is live on the staging site. Migration `20261130000000_offers`, the demo offers and the 57 real season offers were applied before the merge (see "Real offers on staging" below).

## Earlier deployment — 23 November 2026

PRs #6, #8, #7 and #9 were merged on 16, 16, 18 and 23 November. Each merge to `main` deployed, and on 23 November `beautyboxmarket.com` and `staging.beautyboxmarket.com` both answered with `X-Beautybox-Revision: 3986f28…` (PR #9's merge). The wall held: both hosts showed "Launching soon", `/shop` showed the wall, and the API answered 401 without the access code. Pages behind the code were not opened in that check.

These PRs added no schema migration and changed no hosted settings or data. Staging therefore keeps its earlier dispatch point, tariff and synthetic catalogue (checked read-only on 24 November: settings version 1, demo pin, RWF 300/km demo tariff, no support contact; see TEST-EVIDENCE); the Silverback Mall, Kigali boundary and tariff settings (DR-050, DR-051) exist only in local databases. To review Kigali delivery on staging, an administrator enters them in Staff → Settings as a new settings version. Never reset or reseed the hosted database for this. Staging keeps `ROUTING_PROVIDER=fake` and `SMS_PROVIDER=disabled`. The new settings (`AFRICASTALKING_SEND_ENABLED`, the Google keys and `GOOGLE_TWO_WHEELER_COVERAGE_APPROVED`) default to off. PR #6's merge route and post-merge checks are in [STAGING-MERGE.md](STAGING-MERGE.md).

To check which build a host serves: `curl -sI https://staging.beautyboxmarket.com/ | grep -i x-beautybox-revision`.

## Buy Now set-aside carts on the hosted database (DR-099)

The Buy Now parked-cart change adds two additive migrations (`20261207000000_cart_parked_state` adding `'PARKED'` to `commerce.CartState`, and `20261207000100_cart_one_parked_per_session` adding the partial unique index `carts_one_parked_per_session` `WHERE state = 'PARKED'`). Apply them to the hosted database before merging `launch/pdp-buy-now-trust` to `main`:

1. Run `npx prisma migrate deploy` with `STAGING_OWNER_DATABASE_URL` (`sslmode=require`) from `.env.staging.local` as `MIGRATION_DATABASE_URL` (because DR-098 set `APP_ENV=production` and `commerce.deployment_profile = PRODUCTION`, do not use `staging-bootstrap.ts` which checks for `APP_ENV=staging` and writes `'STAGING'`).
2. Confirm `_prisma_migrations` records both `20261207000000_cart_parked_state` and `20261207000100_cart_one_parked_per_session`, `CartState` includes `'PARKED'`, `carts_one_parked_per_session` exists, and `commerce.deployment_profile` remains `PRODUCTION` (`demo_data_allowed = false`).

Rollback: both migrations are additive; earlier builds only query `ACTIVE` carts, so rolling back the app build is safe while keeping the schema changes.

## Bundles on staging (DR-075)

The bundles change adds migration `20261201000000_bundles` (two new tables and an order-line column), and the new code reads them on every cart and checkout request. Do these steps **in this order**, from a checkout of the bundles branch, because merging to `main` deploys:

1. Apply the migration: `npm run staging:bootstrap -- --env-file <path to .env.staging.local>`.
2. Regenerate the database client (`npx prisma generate`), then run the staging seed: `npx tsx --conditions=react-server --env-file=<path to .env.staging.local> scripts/seed-staging.ts`. The seed now ensures only the staging shop configuration; it adds no demo products, demo offers or demo bundles (demo products were withdrawn from the staging catalogue on 30 November 2026 — see PROGRESS.md).
3. Check the real bundles, then create them: `npx tsx --conditions=react-server --env-file=<path to .env.staging.local> scripts/ops/real-bundles.ts` lists each bundle with its products and price and creates nothing; the same command with `--apply` at the end creates the ones marked "new", recorded under the staging ADMIN. Running it again only adds what is missing.
4. Merge. Then check the wall still holds, and, behind the access code, that the homepage's Bundle & save shows the real bundles, that adding one shows "incl. bundle saving" in the cart, and that Staff → Bundles lists them.

PR #23 (`feat/bundles`) merged as `b7f7762` and deployed; both hosts answer `X-Beautybox-Revision: b7f7762…` (verified via header check).

Rollback: the previous build ignores the new tables and charges full prices for bundles; its order lines still pass the widened check, so redeploying it is safe.

## Real offers on staging (DR-073)

The offers change adds migration `20261130000000_offers` (a new `commerce.offers` table), and the new code reads it on every catalogue, cart and checkout request. Do these steps **in this order**, because merging to `main` deploys:

1. Before merging, from a checkout of the offers branch, apply the migration: `npm run staging:bootstrap -- --env-file <path to .env.staging.local>`. It runs `prisma migrate deploy` as the owner and keeps the runtime password while the app's connection still logs in. The table gets the runtime role's default privileges (read, insert, update).
2. Still before merging, in the same checkout, regenerate the database client so the seed knows the current schema (`npx prisma generate`; `npm install` does it too), then run the staging seed: `npx tsx --conditions=react-server --env-file=<path to .env.staging.local> scripts/seed-staging.ts`. The seed now ensures only the staging shop configuration and adds no demo products or demo offers (demo products were withdrawn from the staging catalogue on 30 November 2026 — see PROGRESS.md). Real products get no offer from the seed.
3. Still before merging, check the real season offers (DR-074) and then create them: `npx tsx --conditions=react-server --env-file=<path to .env.staging.local> scripts/ops/season-offers.ts` lists every planned offer with its regular and offer price and creates nothing; the same command with `--apply` at the end creates the ones marked "new", recorded under the staging ADMIN. Running it again only adds what is missing. Change or end any of them later in Staff → Offers.
4. Merge. Then check that `/` still shows the wall without the access code, and, behind the code, that a Black Friday or 12 Days product shows its offer price and that Staff → Offers lists the demo and real offers.

Rollback: the previous build ignores the table and charges regular prices, so redeploying it is safe; the table can stay.

## Distance bands on staging (DR-076)

The distance-band change adds **no migration**: it reuses the existing `distance_metres` columns on quotes and orders, and `prisma migrate diff` is empty. Staging keeps `ROUTING_PROVIDER=fake` until the founder switches it; bands need no Google key and no billing account, and make no provider calls. Do these steps **in this order**, because merging to `main` deploys:

1. From a checkout of the bands branch, set `ROUTING_PROVIDER=bands` in `.env.staging.local` (never committed). Validate it first: `npm run staging:env-push -- --target production --legacy-prod-staging-file --confirm PRODUCTION --dry-run` prints what would be sent.
2. Push and redeploy: `npm run staging:env-push -- --target production --legacy-prod-staging-file --confirm PRODUCTION`, then `npx vercel redeploy https://staging.beautyboxmarket.com --target production`.
3. Check that `/` still shows the wall without the access code, and, behind the code, that a checkout to a pin within 20 km of Silverback Mall shows the band and fee ("Straight-line delivery from Silverback Mall · Band 0-2 km · RWF 1,500") before payment, and that Staff → Orders shows the distance and band on an order awaiting payment and offers "Override delivery fee".

Rollback: set `ROUTING_PROVIDER=fake`, push and redeploy; stored distances and fees on quotes and orders are unchanged.

## Order e-mail on staging (DR-059)

The order e-mail change adds migration `20261124000000_order_recipient_email`, and the new code reads its column. Do these steps **in this order**, because merging to `main` deploys:

1. Before merging, apply the migration to staging: `npm run staging:bootstrap` (it uses the owner connection in `.env.staging.local`). The migration only adds two nullable columns.
2. Merge. With `EMAIL_PROVIDER` unset, staging keeps working and sends no e-mail.
3. In Resend, create an API key with **sending access** for `beautyboxmarket.com` only. Put it in `.env.staging.local` yourself as `RESEND_API_KEY=` (never in chat or Git), and set `EMAIL_PROVIDER=resend` and `EMAIL_REPLY_TO=care@beautyboxmarket.com`. Then run `npm run staging:env-push -- --target production --legacy-prod-staging-file --confirm PRODUCTION` (the pre-split project serves the live shop and receives the key as a sensitive value) and redeploy.
4. On staging, place a sandbox order using your own e-mail address. The confirmation should arrive from `orders@beautyboxmarket.com`, and its link should open the order once.

Staging sends real e-mails, so only use addresses you control. Replies to `care@beautyboxmarket.com` arrive in the Resend inbox "BeautyBOX customer care".

What this sets up, at no cost until launch:

| Address | What visitors see |
| --- | --- |
| `beautyboxmarket.com`, `www.beautyboxmarket.com` | Only the "Launching soon" page, its privacy notice and (once opened) the launch-list sign-up. Every other path goes back to `/`. |
| `staging.beautyboxmarket.com` | "Launching soon" until the access code is entered at `/access`; then the whole shop in staging mode: pawaPay **sandbox** (no real money), simulated delivery distances, no SMS; the synthetic demo catalogue was withdrawn on 30 November 2026 (the seed no longer adds demo products and the remaining demo rows are withdrawn from the database before or with the merge). Staff sign in at `/staff` with their password and authenticator app. |
| `*.vercel.app` addresses of the project | Vercel's own sign-in (Standard Protection), then the same as staging. |

Not set up here: production (`APP_ENV=production`, live pawaPay, real routing and SMS). That is a separate environment, prepared at launch together with the Vercel Pro plan. Public launch stays a separate founder decision (RELEASE-CHECKLIST).

Services and plans:

- **Vercel Hobby** (free). Its terms allow personal, non-commercial use: fine while nothing is sold; move the same account to Pro before the shop takes real orders. Functions run in `dub1` (Dublin), next to the database (`vercel.json`).
- **Supabase Free**: the existing project "BeautyBOX Web App" (eu-west-1) becomes the staging project. Local development keeps its own PostgreSQL on this machine; staff sign-in and photo storage for local development keep using the same Supabase project. Free projects pause after about a week without use: restore it from the dashboard if that happens.
- **Cloudflare**: DNS for the domain, records set to "DNS only" so Vercel can issue the certificates.
- **GitHub**: private repository `Joshuahobby/BeautyBOX`; every push to `main` deploys.

Never needed here, never stored in Vercel: the Supabase database password (owner connection), pawaPay production credentials.

## Demo product withdrawal on staging (G4)

The founder approved withdrawing all demo products from the staging catalogue on 30 November 2026. Do these steps **in this order**, from a checkout of `forge/demo-product-removal`, because merging to `main` deploys:

1. Review the script: `scripts/ops/withdraw-demo-products.ts`. It refuses production and, on staging, requires the database profile STAGING with demo data allowed.
2. Dry-run (nothing changes): `npx tsx --conditions=react-server --env-file=.env.staging.local scripts/ops/withdraw-demo-products.ts`. It lists every demo product that would be withdrawn, with its variants, lots, offers and media. Review the list.
3. Withdraw: the same command with `--apply` at the end. Products are archived (`publish_state = ARCHIVED`), variants and lots deactivated, offers ended, demo bundles ended, product media rejected; an audit event is recorded per product. Nothing in the stock ledger is hard-deleted (inventory movements are append-only, DR-010), and `VERIFIED` products — the real, counted catalogue — are never touched.
4. Confirm read-back: the catalogue shows zero active `SYNTHETIC_DEMO`/`REFERENCE_DEMO` products.
5. Merge. Then check the wall still holds, and, behind the access code, that the catalogue shows only real products.

Rollback: the previous build already skips missing demo slugs defensively, so redeploying it is safe; archived demo products can be restored (un-archive, re-activate variants and lots, re-open offers and bundles, re-review media). Deleted demo data is not restored by the seed — the seed no longer adds any.

## 1. Code on GitHub

The repository is pushed from this folder (`beautybox-app`) to `Joshuahobby/BeautyBOX`, branch `main`. Git ignores `.env*` except the three templates. Vercel CLI uploads exclude `.env` and `.env.*` except `.env.example` and `.env.staging.example`. Both ignore `.local/`, `.vercel/` and build output. Commits are authored as the GitHub account, which Vercel's Hobby plan requires for private repositories.

## 2. The staging settings file

On this machine, in this folder:

1. Copy `.env.staging.example` to `.env.staging.local` (never committed or uploaded), set `STAGING_OWNER_DATABASE_URL` to the **Session pooler** address from Supabase → **Connect**, without the password (user `postgres.<project-ref>`, port 5432), then fill in the rest with `npm run staging:bootstrap -- --prepare --copy-from .env.local`. That copies the pawaPay sandbox token and signing key and the Supabase keys from `.env.local`, generates the staging-only secrets, writes `DATABASE_URL`, and lists what is still missing. (Done on 2026-10-25.) The scripts limit the file to your Windows account. Once it is complete, keep a copy in your password manager: `DATA_ENCRYPTION_KEY` cannot be read back from Vercel, and without it the encrypted launch list and payer numbers cannot be read. Your existing `.env.local` (local development, with the shared Supabase secret key and the pawaPay sandbox token) keeps the folder's permissions, which let other local Windows accounts read it; to limit it to your account, run `icacls .env.local /inheritance:r /grant:r "%USERNAME%:F" "*S-1-5-18:F"` in Command Prompt (tools that run under other accounts, such as a sandboxed coding assistant, then cannot read it).
2. **Database password.** The set-up in step 5 asks for it at a hidden prompt and saves it in the file (it is only for the set-up scripts and never sent to Vercel). If you don't know it, reset it under Supabase → **Database → Settings**; nothing else uses it.
3. **Database certificate.** Supabase → **Database → Settings → SSL Configuration → Download certificate**. Step 5 stores it for you with `--ca-file`.
4. **Access code.** Choose a code (at least 10 characters) and type it twice at the hidden prompt; only a scrypt verifier is stored:

   ```bash
   npm run staging:access-code
   ```

5. Run the set-up in a terminal (it asks for the database password, stores the certificate, prepares the database and adds the synthetic demo shop):

   ```bash
   npm run staging:bootstrap -- --ca-file "$HOME/Downloads/prod-ca-2021.crt" --seed
   ```

   It prints names and counts only. It refuses to copy pawaPay credentials unless `.env.local` says `PAWAPAY_MODE=sandbox`, refuses a Supabase URL from a different project than the database, and refuses the transaction-pooler port for the owner connection. Safe to run again.

6. **Staff access in the staging database.** Your Supabase sign-in already exists (same project); grant it a role in the new database, with the user id from Supabase → Authentication → Users:

   ```bash
   npm run staging:staff-grant -- --auth-user-id <uuid> --email <email> --name "<display name>" --role ADMIN --reason "Staging administrator"
   ```

## 3. Vercel project

1. `vercel login` (once; sign in with GitHub as `Joshuahobby`).
2. In this folder: `vercel link` → create a new project named `beautybox` in your personal (Hobby) scope, directory `./`. This creates `.vercel/project.json` (ignored by Git).
3. Verify the linked project. For the pre-split live file only, use the following command. For a dedicated isolated staging project, use the STAGING command under [Vercel settings](#vercel-settings). Owner credentials stay local.

   ```bash
   npm run staging:env-push -- --target production --legacy-prod-staging-file --confirm PRODUCTION
   ```

   Add `--dry-run` first to see the names and lengths that would be sent.
4. Vercel dashboard → the project → **Settings → Git → Connect Git Repository** → GitHub → `Joshuahobby/BeautyBOX` (allow the Vercel GitHub app on that repository). Production branch: `main`.
5. **Settings → Build and Deployment**: Framework Next.js, Node.js 22.x. **Settings → Deployment Protection**: keep Standard Protection.
6. Deploy: **Deployments → Redeploy** (or push to `main`). Settings changes apply only to new deployments.

Branch (preview) deployments get no settings and will not run; that is intended. They still build, because nothing reads server settings while building (the root layout reads `APP_ENV` per request), so the Vercel check on a pull request passes. Every page and API call on a preview then fails with "Invalid server configuration", naming the missing settings but never their values.

## 4. Domains and DNS

1. Vercel → the project → **Settings → Domains**: add `staging.beautyboxmarket.com`, `beautyboxmarket.com` and `www.beautyboxmarket.com`. Let `www` redirect to `beautyboxmarket.com` (either way works: both only show "Launching soon").
2. Cloudflare → `beautyboxmarket.com` → **DNS → Records**: create the records exactly as Vercel's Domains page shows them (typically an `A` record for `@` and `CNAME` records for `www` and `staging`), each with **Proxy status: DNS only** (grey cloud). Replace any existing `A`, `AAAA` or `CNAME` record for `@`, `www` or `staging`; leave `MX` and `TXT` records (e-mail) alone. If there is a `CAA` record, it must allow `letsencrypt.org`.
3. Wait until Vercel shows each domain as valid with a certificate (minutes, sometimes an hour).

## 5. Supabase and pawaPay settings for the staging address

- Supabase → **Authentication → URL Configuration → Redirect URLs**: add `https://staging.beautyboxmarket.com/staff/reset-password` (keep the localhost one for local development). The Site URL can stay as it is.
- pawaPay **sandbox** dashboard → callback URLs for deposits and refunds: `https://staging.beautyboxmarket.com/api/v1/callbacks/pawapay`. Callbacks only prompt a status check; payments are still counted only from pawaPay's own status answer.
- **Scheduler** (once the staging address answers): every minute Supabase Cron calls the job runner with the worker secret kept in Supabase Vault:

  ```bash
  npm run staging:bootstrap -- --scheduler
  ```

  Check: Supabase → **Integrations → Cron** shows `beautybox-jobs-run` succeeding; the staff Operations page shows recent job runs.

## 6. Check before sharing the code

- `https://beautyboxmarket.com` and `www` show "Launching soon"; `https://beautyboxmarket.com/shop` returns to `/`.
- `https://staging.beautyboxmarket.com/shop` shows "Launching soon" without the code; after the code at `/access`, the shop.
- Staff sign-in with the authenticator at `https://staging.beautyboxmarket.com/staff`; the password-reset e-mail link opens the staging page.
- A sandbox order end to end with pawaPay's sandbox test numbers, and a refund (finance page).
- A product photo upload and approval.
- Not indexed: `https://beautyboxmarket.com/robots.txt` disallows everything.

## Opening the launch list (founder decision, DR-045)

The sign-up form stays hidden until all of these are done:

1. Read and approve the notice at `/launch-privacy` (`src/content/launch-privacy.ts`).
2. Choose the contact address shown in it and in the confirmation message (for example `hello@beautyboxmarket.com`, once that mailbox works).
3. Confirm with your adviser what Rwanda's data-protection law (Law No 058/2021) requires before collecting: registration with NCSA as a controller, and authorization for storing the details outside Rwanda (the database is in Ireland).

Then in `.env.staging.local` set `LAUNCH_LIST=open` and `LAUNCH_LIST_CONTACT_EMAIL=<address>`, run `npm run staging:env-push -- --target production --legacy-prod-staging-file --confirm PRODUCTION` and redeploy.

Working with the list (it holds personal data; run on this machine only):

```bash
npm run launch-list -- count
```

`find` and `remove` ask for the e-mail address or number at a prompt (never on the command line, which npm logs keep) for access and removal requests; `export` writes a CSV under `.local/` that only your Windows account can open (delete it once the launch message is sent); `purge --all --yes` deletes the list once the launch message is sent. The 12-month limit is applied automatically by the job runner (every minute). Before any launch SMS, name the SMS provider in the notice.

## Routine changes

- **New code** follows the DR-153 hosted migration steps above.
- **Change the access code** (signs everyone out): `npm run staging:access-code`, `npm run staging:env-push -- --target production --legacy-prod-staging-file --confirm PRODUCTION`, redeploy.
- **Turn the wall off or on**: `SITE_GATE` in the file, push, redeploy. Keep it on until launch.
- **Undo a bad deployment**: Vercel → Deployments → the previous one → **Instant Rollback**.
- **Take the site down**: Vercel → Settings → Domains → remove the domains (or pause the project).

## Staff order archive migration (applied 10 December 2026)

Migration `20261208000000_order_archive` adds nullable `commerce.orders.archived_at`. Before merging this work, apply the migration to staging from a checkout containing only the migrations intended for that deployment, following the staging bootstrap instructions. Do not run bootstrap from a branch containing unrelated unmerged migrations. Older builds ignore the nullable column; leave it in place on rollback. Applied to the hosted database on 10 December 2026 with `npx prisma migrate deploy` (owner connection), before PR #73 merged; see TEST-EVIDENCE.

## Neza pilot migration (not yet applied)

Migration `20261211000000_neza_pilot` (DR-108) is additive. It adds `neza_enabled` (default `false`), `neza_profile`, `neza_currency` and `neza_allowance_micros` (nullable, with non-negative and format checks) to `commerce.settings_versions`, and creates `commerce.neza_months`, `commerce.neza_reservations` and `commerce.neza_daily_counters` with non-negative and allowlist checks, a unique turn key and runtime SELECT/INSERT/UPDATE grants (no DELETE). Every existing settings version reads as Neza disabled. Older builds ignore the columns and tables; leave them in place on rollback. Apply it to staging from a checkout containing only the migrations intended for that deployment, following the staging bootstrap instructions, and do not run bootstrap from a branch containing unrelated unmerged migrations. Applying it does not enable Neza: enabling, the processor profile and the monthly allowance are founder decisions made through Staff Settings.

Migration `20261213000000_neza_chat_events` (DR-114) only widens the allowlist check on `commerce.neza_daily_counters.event` to add the chat events (`MESSAGE_ANSWERED`, `MESSAGE_FIXED`, `MESSAGE_UNAVAILABLE`, `ORDER_CHECK`, `PERSON_OPEN`); every earlier event stays valid, so the previous build keeps working after it is applied. It was applied to the hosted database on 13 December 2026 (see TEST-EVIDENCE). Note: `.env.staging.local` now points at the live shop (`APP_ENV=production`). Follow the DR-153 migration steps above. `npm run staging:bootstrap` refuses a `PRODUCTION` profile, because it would reset the runtime role and record `STAGING` with demo data. Without it the new build still answers, but its counters are dropped (logged as `neza.metric_dropped`).

## Shopper PWA migration and staging steps

14 December 2026 · DR-144 · CC-48. This is a local implementation. A hosted rollout has not been authorized.

1. For acceptance use a separate HTTPS origin, isolated database and fake or sandbox providers. Confirm the deployment profile and database identity independently. The current staging hostname shares the live shop database. Never run `staging:bootstrap` on it. Do not copy production keys to the test environment.
2. Apply `20261214000000_shopper_pwa` in isolation. It adds five false-by-default columns to `commerce.settings_versions`, adds `PUSH_SEND` to `commerce."JobType"` and creates `commerce.push_enrollments` and `commerce.push_deliveries`. It grants the runtime role read, insert and update on those two tables. The migration creates no jobs, credentials or subscriptions.
3. Before any authorized merge, refresh the branch against `origin/main` and follow the DR-153 read-only production check above. Check every pending migration against the merge contents. Once authorized for that database, follow the corresponding DR-153 apply procedure and rerun the read-only check before merging. This applies every pending migration. Stop if anything unrelated is present.
4. Keep every Mobile App setting off during deployment. Verify the served revision using `X-Beautybox-Revision` separately on each host. Follow the [shopper PWA runbook](SHOPPER-PWA.md) for controlled testing, release and rollback. The previous application at `dfaeb5d` understands the earlier schema and job types. Disable push and finish or stop its jobs with the new worker before reverting application code. Leave the additive schema in place.

## Shopping bag control and measurement (DR-210)

Set BAG_DROP_DISABLED=true in the chosen deployment environment and redeploy to stop the animation and confirmation card. Omit it or set it to false to restore them. The header, ordinary cart edits, partial retry and status announcements remain available. No database changes are needed.

For a directional comparison, use scripts/ops/cart-conversion.sql with read-only access. It returns daily Kigali counts of carts, checkouts and payments within 24 hours of cart creation. Compare complete days only, excluding switch days and the first and last partial dates. Match weekdays and note campaigns, catalogue changes and outages. All carts count, including Buy now and carts that never saw the bag. The report cannot attribute a sale to an animation or distinguish repeated visitors. It sends no client events and returns no identifiers (DR-086).
