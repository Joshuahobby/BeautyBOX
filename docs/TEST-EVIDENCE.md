# Test evidence

## BeautyBOX's consent to a new shop merged and live — 31 December 2026

Pull request #143 (DR-224, CC-68) was merged into `main` on 31 December 2026 with a merge commit, on the founder's go-ahead of that day ("Go ahead, apply the migration and merge #143"), after its migration had been applied to the hosted database at 09:31 UTC (see the entry below).

| Check | Result |
| --- | --- |
| CI on the head `2ee4e21` before the merge (09:35 to 10:41 UTC, 66 minutes, the usual length) | 3 of 3 checks passed; no failed or pending check, no open review thread. The run on the head before it, `a3ab615`, was cancelled by the push of `2ee4e21` and never finished; `2ee4e21` adds documents only |
| Shops that have accepted a Seller Agreement version, read-only on the hosted database (10:42 UTC) | 0, so the reworded 11.3 and 11.4 went out under `2026-12-v1` |
| `main` after the merge (10:43 UTC) | `99017e8`; its files are the same as those of `2ee4e21`, the head CI had checked (`git diff` between the two is empty) |
| `X-Beautybox-Revision` on `beautyboxmarket.com` and `staging.beautyboxmarket.com` (10:45 UTC) | `99017e8` on both; at 10:43 UTC both still served `1e63803` |
| `/`, `/shop`, `/sell`, `/vendor/sign-in`, `/staff/sign-in` on both hosts (10:45 UTC) | 200 on each |
| Runtime errors reported for the production project in the hour before 10:47 UTC | None |

**Not run, and why:** a signed-in check of the closed-shop page, the staff section "New shop for the owner" and the two e-mails on either host (it needs a seller sign-in and a staff sign-in and a synthetic closed shop, so it waits for the founder; [steps](DEPLOYMENT.md#beautyboxs-consent-to-a-new-shop-31-december-2026)); the agreement's new sentences were not read on a hosted page, because the agreement is shown only inside the seller application; the hosted database was not read again after the merge, because the merge changes no data.

## BeautyBOX's consent before the owner of a shop it closed applies again — 31 December 2026

DR-224 and CC-68 (contract 1.2.32), on `t3/new-shop-needs-consent`, on top of the returning-seller change (DR-223). An owner who closed their own shop applies for a new shop by themselves; the owner of a shop BeautyBOX closed, or of one they closed while BeautyBOX's notice was in force, applies only after an administrator has given BeautyBOX's consent. Seller Agreement 11.3 and 11.4 are reworded to say so. One migration, `20261231100000_phase2_new_shop_consent`: for the runs in the table it was applied only to the local test databases; it was applied to the hosted database afterwards (see the end of this entry).

All runs were local, in a clean checkout, on Node 22.23.1 and local PostgreSQL test databases that have the new migration (36 applied), on 31 December 2026 between 08:35 and 08:45 UTC, after the fixes that followed the reviews (below).

| Check | Result |
| --- | --- |
| `npx vitest run --project integration` for `contract`, `phase2-returning-seller`, `phase2-staff-close`, `phase2-shop-close`, `phase2-m1-staff-vendors` | 5 files and 155 tests passed; none failed (3 minutes) |
| The new integration tests in that run: 7 in `phase2-returning-seller` ("a shop BeautyBOX closed"), 1 in `phase2-shop-close`, 1 in `contract` (CC-68) | All passed |
| `npx playwright test tests/e2e/phase2-returning-seller.spec.ts tests/e2e/phase2-staff-close.spec.ts` (Chromium, production build) | 9 of 9 passed: the 3 new tests and the 6 that were there |
| `npm run verify` (design tokens, contract check, image hashes, typecheck, lint, unit tests) | Passed; 127 unit files and 1,902 tests, of which `tests/unit/new-shop-consent.test.ts` (new) has 9 |

**What the integration tests show.** The owner of a shop an administrator closed is told first, before anything else that stands in the way, that BeautyBOX closed the shop and that BeautyBOX has to agree; the request to start is refused with 403 and starts nothing. An administrator gives consent: the time is on the closed shop, its version goes up by one, one audit event holds the reason, one e-mail is queued for the owner and it does not contain the reason; the same request again changes nothing. The owner is then held back by nothing. Consent withdrawn: the owner is e-mailed and refused again. Given again, the owner applies, and the reviewer of the new application sees the earlier shop with BeautyBOX's reason; after that neither giving nor withdrawing is possible. Operations, Finance and Support are refused, and so is a request with no sign-in, an empty reason, an unknown action or a stale version. Consent is refused for a shop its owner closed, for a shop that is trading and for a shop that does not exist; the database itself refuses the date on a shop that is not closed. With seller e-mail off, consent is recorded, nothing is queued and the audit says that nobody was e-mailed. **An owner under notice:** an administrator gives notice through the real command and the owner closes the shop with a code; the notice stays on the closed shop, the owner is told that BeautyBOX had given notice and is refused, the staff page offers the consent and says when the notice was given, and after consent the owner applies and the reviewer reads that the owner closed the shop while BeautyBOX's notice was in force. A shop its owner closed with no notice needs nothing. Consent given while the closed shop is still owed money leaves the owner held back by that alone. The owner's request and an administrator's withdrawal sent at the same moment end one way or the other: either the application is started and the withdrawal refused, or the consent is withdrawn and nothing is started.

**What the unit tests show.** Sections 11.3 and 11.4 say what the product does, and the document copy of the agreement has the same two sections. Every closed shop needs consent except one its owner closed with no notice in force, however its reason was written, also when none was; the words that mark the owner's own closing are held, because they are stored on the shop. The two e-mails say what happened and nothing of the reason; the first no longer says "you can apply" as a fact, because the closed shop may still have something to settle. The request body, the administrator-only role and the order of the blocker codes are the same in the contract and on the server.

**What the browser tests show.** On a 320-pixel phone, the owner of a shop BeautyBOX closed reads why nothing is offered and whom to ask, and sees no button. Operations reads "Not given" in the section "New shop for the owner" and is offered nothing. An administrator opens "Give consent", reads that the owner must be told by hand if seller e-mail is off, writes a reason and confirms; the section reads "Given" with the time and offers "Withdraw consent". The owner is then offered "Apply for a new shop" and applies; after that the section says it can no longer be changed. A shop its owner closed has no such section. An owner who closed the shop under BeautyBOX's notice reads that; the staff section says why consent is needed, with the time of the notice, and offers the consent to the administrator. The pages have no sideways scroll, and no serious or critical accessibility finding.

**The code was read by a second reviewer.** A separate agent read the whole change with the question how the owner of a shop BeautyBOX closed could still start a new shop, and what else goes wrong. It found no direct way around the rule, no missing check on the staff route compared with its neighbours, no deadlock with the owner's request and nothing in the migration that the earlier build needs. **It found one gap in the rule, which is fixed and tested:** an owner who had been given 14 days' notice could close the shop themselves before the period ended, and then apply as an owner who left by choice. Now a closed shop that still carries BeautyBOX's notice needs consent too, the owner and the reviewer are told why, and 11.4 says it. Also fixed after its report: the first e-mail promised "you can apply" although the closed shop may still be unsettled; with seller e-mail off an e-mail was queued that could only fail, and the audit counted it as sent; a comment said the recorded reason was only for display, which is no longer true. Its question about the agreement's version is answered in DR-224 and by the count in the [steps](DEPLOYMENT.md#beautyboxs-consent-to-a-new-shop-31-december-2026).

**The screen was read by a second checker.** A separate agent, which had not written the page, compared the new section with the "Close this shop" section and the rest of the staff shop page, after another copy of the check was shown to find a difference planted in a copy of the page (a date written by hand where the page uses its shared date helper). It read 8 files and ran 10 searches. Fixed after its report: one noun for the thing ("consent", beside "Give consent" and "Withdraw consent", as the page says "Give notice" and "Withdraw notice"; before, "agreement" meant both this and the Seller Agreement); the heading without an article, as the other nine; "the same account", the word the seller reads; "only after BeautyBOX has agreed to it", as the owner and 11.4 read; the sentence for a role that cannot act now starts "Your role", as the page's other three; both dialogs say what to do when seller e-mail is off; the dialog's title names the owner in both. Left as they are, with the reason: the button is the plain kind, as in the "Close this shop" section it follows; the section does not show whether the closed shop is settled, which would need the owner's list of open points on the staff page and is noted as open. **The same checker read the section again after those fixes** (5 files, 3 searches) and reported six more points. Fixed: the section has a fact "Why consent is needed", so the closed shop's own page says whether BeautyBOX closed it or its owner closed it under notice, and when the notice was given (`newShopConsent.ownerClosedUnderNoticeAt`); the first sentence names the second case as the owner and 11.4 read it, and ties the two words together ("BeautyBOX agrees by giving its consent here"); the fact reads "Consent to apply for a new shop"; the reviewer's line about an earlier shop no longer carries a date in a second format, and a recorded reason that ends in a full stop no longer shows two; the second e-mail says "withdrawn", the verb of the button. Left as they are: staff read "consent" and the owner reads that BeautyBOX "has agreed", the words of 11.4; a recorded reason starts with a capital letter after the colon, which is older than this change.

**Order of the runs.** The first runs were made before the two reviews (79 integration tests and 8 browser tests passed then). After the reviews these changed: who needs consent (the notice), the owner's sentence, the reviewer's line, the e-mail-off case, the first e-mail, sections 11.3 and 11.4, the staff section's wording, six descriptions in the contract, and the tests. A second set of runs followed (101 integration tests in 4 files, 9 browser tests and `npm run verify` passed). After the second screen check these changed: the staff section, one field of the staff response and of the contract, the reviewer's line, one e-mail and the tests. Every run in the table was made after all of that. The records in `docs/` were written after the runs; `npm run verify` was run once more after them.

**Not run, and why:** the whole integration suite and the whole browser suite of this change locally (CI runs both on the pull request; the files that exercise the changed paths were run); a real e-mail; the screen checks on staging with a synthetic shop ([steps](DEPLOYMENT.md#beautyboxs-consent-to-a-new-shop-31-december-2026): they need a seller sign-in and a staff sign-in, so they wait for the founder). Not rendered by a person: the screens were checked by the browser tests and from the code, not by eye on a phone. When the runs above were made, the DR-037 check and the hosted migration had not been run and the change was not merged or deployed; the two paragraphs below were added afterwards.

**DR-037: the live build on the new schema (31 December 2026, 08:46 to 09:31 UTC, after the entry above was written).** Both hosts served `1e63803`, before and after the run. In the same clean checkout, `1e63803` was checked out with its own generated Prisma client, which does not know the new column, and `npx vitest run --project integration` was run on a local test database that has all 36 migrations, the new one included: **105 files passed and 2 were skipped; 1,836 tests passed and 8 were skipped; none failed** (45 minutes). The checkout was then returned to this branch at `a3ab615` and its Prisma client generated again. Not run for this check: the browser suite of `1e63803` on the new schema.

**The hosted migration (31 December 2026, on the founder's go-ahead of that day: "Go ahead, apply the migration and merge #143").** Run from the checkout at `a3ab615` against the hosted `PRODUCTION` database, with `scripts/ops/hosted-migrate.ts` and the read-only queries in [the steps](DEPLOYMENT.md#beautyboxs-consent-to-a-new-shop-31-december-2026), while both hosts served `1e63803`. The queries run inside `BEGIN READ ONLY` and print names, counts and yes or no only.

| Step (UTC) | Result |
| --- | --- |
| Read-only checks before, 08:57 and again 09:31 | The column was not there (0), nor the check (0); no marketplace shop had accepted a Seller Agreement version (0); no marketplace shop was closed (0) |
| Read-only plan, 09:31 | `35 applied; 1 pending: 20261231100000_phase2_new_shop_consent` |
| Apply with `--apply --confirm PRODUCTION`, 09:31 | `applied 20261231100000_phase2_new_shop_consent` |
| Read-only checks after, 09:31 | The column is there (1) and so is the check (1); no shop has been given consent (0) |
| Read-only plan again, 09:31 | `36 applied; 0 pending` |
| Both hosts after the apply, 09:32 | `X-Beautybox-Revision: 1e63803`; `/`, `/shop`, `/sell`, `/vendor/sign-in` and `/staff/sign-in` answered 200 on each |

**Not run:** a signed-in seller or staff request on a hosted host after the apply (the DR-037 run above covers the live build on the new schema locally); the staging screen checks. This paragraph was written before the merge and says nothing about it. The count of shops that have accepted the agreement is read once more immediately before the merge, because seller applications are switched on in hosted.

## The order cancel, the payout account and the returning seller merged and live — 31 December 2026

Pull requests #139 (DR-221), #140 (DR-222) and #142 (DR-223) were merged into `main` on 31 December 2026, on the founder's go-ahead of that day, in one step with merge commits, after the migration of #142 had been applied to the hosted database at 07:21 UTC (see the entry below).

| Check | Result |
| --- | --- |
| CI on each head before the merge: #139 `bf5e0ba`, #140 `7ff4cd3`, #142 `02be287` | 3 of 3 checks passed on each; no failed or pending check, no open review thread |
| `main` after the merge (08:33 UTC) | `1e63803`; its files are the same as those of `02be287`, the head CI had checked (`git diff` between the two is empty) |
| `X-Beautybox-Revision` on `beautyboxmarket.com` and `staging.beautyboxmarket.com` (08:38 UTC) | `1e63803` on both; at 08:33 UTC `beautyboxmarket.com` still served `cfff24a` |
| `/`, `/shop`, `/sell`, `/vendor/sign-in`, `/staff/sign-in` on both hosts (08:39 UTC) | 200 on each |
| Runtime errors reported for the production project in the hour before 08:40 UTC | None |

**Not run, and why:** a signed-in check of the new seller and staff screens on either host (it needs a seller sign-in and a staff sign-in, so it waits for the founder; the steps are in DEPLOYMENT.md under each change); the hosted database was not read again after the merge, because the merge changes no data and the migration was checked at 07:21 UTC.

## The owner of a closed shop applies for a new shop — 31 December 2026

DR-223 and CC-67 (contract 1.2.31), on `t3/returning-seller-new-shop`, on top of `t3/payout-account-change`. The owner of a closed shop that is settled applies for a new shop with the same sign-in, and goes on reading the closed shop's money and statements. One migration, `20261231000000_phase2_returning_seller`: for the runs in the table it was applied only to the local test databases; it was applied to the hosted database afterwards (see the end of this entry).

All runs were local, in a clean checkout, on Node 22.23.1 and local PostgreSQL test databases that have the new migration (35 applied), on 31 December 2026 (UTC).

| Check | Result |
| --- | --- |
| `npx vitest run --project integration` (the whole suite; started before the fixes listed under "Order of the runs") | 105 files passed and 2 were skipped; 1,835 tests passed and 8 were skipped; none failed (45 minutes) |
| 16 integration files run again after those fixes: `phase2-returning-seller`, `contract`, `phase2-m1-step-up-and-mfa`, `phase2-payout-account`, `phase2-payout-change-notice`, `phase2-pickup-address`, `phase2-shop-close`, `phase2-shop-pause`, `phase2-staff-close`, `phase2-m1-staff-vendors`, `phase2-m2c-vendor-products`, `phase2-m2c-promotions`, `phase2-m2c-shop-status`, `phase2-m2b-vendor-push`, `phase2-m1-workflows`, `phase2-m1-idor` | 16 files and 318 tests passed; none failed (7 minutes) |
| `tests/integration/phase2-returning-seller.test.ts` (new, in that run) | 16 of 16 passed |
| `npx playwright test tests/e2e/phase2-returning-seller.spec.ts tests/e2e/phase2-payout-account.spec.ts tests/e2e/phase2-staff-close.spec.ts tests/e2e/phase2-m1-onboarding.spec.ts` (Chromium, production build, after the fixes) | 27 of 27 passed: the 3 new tests, and 24 of the three specs whose screens this change touches |
| `npm run verify` (design tokens, contract check, image hashes, typecheck, lint, unit tests), after the fixes | Passed; 126 unit files and 1,893 tests |

The two skipped files are the pawaPay sandbox and Supabase Storage tests, which need hosted keys.

**What the integration tests show.** A settled closed shop's owner is told the application can start; a signed-out request and the owner of a shop that is trading are refused. Each thing that stands in the way is named and refuses the start: applications switched off, an order to finish, a payout on its way, money owed to the shop, money the shop owes, a return period still open, an open return request. Starting makes one `DRAFT` shop and one new owner membership for the same sign-in, marks the old membership as superseded, revokes the closed shop's push enrolments, writes one audit event on each of the two shops and leaves the closed shop's row as it was; a Google sign-in stays a Google sign-in. A repeated request with the same key answers with the same shop, also from the new session; two requests at once open one application; the database itself refuses a second current membership for one sign-in. An e-mail address a staff member has, an e-mail address another sign-in has a shop under, an owner whose two-step verification is being reset, credentials that were reset since the page was read and a shop that is no longer closed are all refused, and so is a request that names another shop than the session's; the sixth application of a sign-in in 30 minutes is refused with 429. **Two-step verification:** the time of an earlier reset is carried to the new membership, so a session from before the reset is refused for the new shop; a reset through the closed shop is refused with a sentence that names the newer shop, and works from the newer shop's page. **The earlier shop:** its money, list of months, one month and the month's file answer for the same sign-in, with the session's own shop as `expectedSellerId`; another seller, a shop that is not an earlier one of this sign-in, a random id and an id that only looks like a UUID are all "not found". **Nothing of it can be changed:** the payout-account route refuses the new session, and a request that was already on its way when the owner applied is refused too, because its code was spent and its membership is superseded. **Staff:** the application names the earlier shops with how each closed, the latest first; with three shops in a row the first names none, the second names the first, and both name the shop the owner has now.

**What the browser tests show.** On a 320-pixel phone, the owner of a settled closed shop opens the closed-shop page, reads the "New shop" section, opens the question and leaves it with "Not now" (nothing changes in the database), then confirms: the application page opens, the database has the old membership marked and a new one for a `DRAFT` shop, and the page links to "Your earlier shop" with the date the owner applied again. The earlier shop's page shows its money under the note that nothing of it can be changed, with no link to a payout account and no button to apply; one month's statement opens, its file downloads as CSV for that shop, and the two back links lead to the earlier shop and to the application. The closed-shop page no longer opens for this sign-in, and another seller's shop id answers 404. A closed shop that is owed RWF 4,000 reads "You cannot apply for a new shop yet" with the amount and no button, and with applications switched off it reads "Seller applications are closed for now."; the sign-up page sends a closed shop's owner to the closed-shop page. As an administrator, the new application's page names the earlier shop and how it was closed, and the closed shop's page names the newer one and shows no button to reset two-step verification. Each state was checked for horizontal scrolling and with axe. **The first browser run had 7 of 8 passing:** the eighth failed in its own set-up, which wrote a ledger entry of zero that the database refuses; the set-up was corrected and all tests were run again. The seller application spec was added to the second run because the application page gained the earlier-shop link.

**The screens were read by a second checker.** A separate agent, which had not written the pages, compared the new screens with the existing seller screens of the same kind (the shop-status section, the close-shop and pickup-address screens, the closed-shop page), after it was shown to find a difference planted in a copy (a plain `<button>` where the project uses its `Button`). It read 11 pages and about 44 files. What it found was fixed before the browser run: the error message now comes straight after the heading; "Not now" no longer clears an error; one verb ("apply") and one name for the sign-in ("this account") throughout; the note on an earlier shop's page sits under the title as a notice; each earlier-shop link carries the date the owner applied again; the section is boxed like its neighbours and sits with them in Shop settings. Left as they are, with the reason: the button stays busy until the next page has loaded (deliberate, as elsewhere in the seller app); two things that were so before this change (two first-level headings on the closed-shop page, and the shopper "not found" page for a seller address). **A limit of this check:** the checklist it compared against was written by the author from the reference pages; the plugin's own pattern-finding and planning steps were not run for this change.

**The code was read by a second reviewer.** A separate agent read the whole change and every place in `src/` that reads or writes a seller membership, with the question what goes wrong once a sign-in has two. It found no way to read another shop's money, no place that picks the wrong membership for a session, and nothing in the live build (`cfff24a`) that needs the dropped index. It found three defects, all fixed and tested: a request that was already on its way when the owner applied could still change the closed shop's payout account (the code check did not look at the new column); with three shops in a row the staff page of the first listed the second as "earlier"; and an earlier-shop address that only looked like a UUID gave an error page in place of "not found".

**Order of the runs.** The whole integration suite started before the screen fixes and the three fixes above, and ran on the code as it was then. After it, these changed: `src/modules/vendors/new-shop.ts`, one condition each in `step-up.ts`, `identity.ts` and `notifications.ts` (`superseded_at IS NULL`, which changes nothing while no membership is superseded), a comment in `money.ts`, one description in the contract, the seller components and pages, the wording objects, and the tests. The 16 integration files that exercise those paths, `npm run verify` and the browser run were made after all of them. CI runs the whole suite again on the pull request.

**Not run, and why:** the whole browser suite locally (CI runs it on the pull request; the specs that touch the changed screens were run); a real e-mail; the screen checks on staging with a synthetic shop ([steps](DEPLOYMENT.md#a-closed-shops-owner-applies-for-a-new-shop-31-december-2026): they need a seller sign-in and a staff sign-in, so they wait for the founder). Not rendered by a person: the screens were checked by the browser tests and from the code, not by eye on a phone. When the runs above were made, the DR-037 check and the hosted migration had not been run and the change was not merged or deployed; the two paragraphs below were added afterwards.

**DR-037: the live build on the new schema (31 December 2026, 03:33 to 04:17 UTC, after the entry above was written).** Both hosts served `cfff24a`. In the same clean checkout, `cfff24a` was checked out with its own generated Prisma client, which does not know the new column, and `npx vitest run --project integration` was run on a local test database that has all 35 migrations, the new one included: **102 files passed and 2 were skipped; 1,801 tests passed and 8 were skipped; none failed** (43 minutes). These are the same counts as CI reported for that code on its own schema (the entry "Seller changes merged and live" below). The checkout was then returned to this branch at `75c6f78` and its Prisma client generated again. Not run for this check: the browser suite of `cfff24a` on the new schema.

**The hosted migration (31 December 2026, on the founder's go-ahead of that day).** Run from the checkout at `75c6f78` against the hosted `PRODUCTION` database, with `scripts/ops/hosted-migrate.ts` and the read-only queries in [the steps](DEPLOYMENT.md#a-closed-shops-owner-applies-for-a-new-shop-31-december-2026), while both hosts served `cfff24a`. The queries run inside `BEGIN READ ONLY` and print names, counts and yes or no only.

| Step (UTC) | Result |
| --- | --- |
| Read-only checks before, 07:20 | The column was not there (0); the index to drop was there (1) and was an index, not a constraint (0); no sign-in had two memberships (0 rows) |
| Read-only plan, 07:21 | `34 applied; 1 pending: 20261231000000_phase2_returning_seller` |
| Apply with `--apply --confirm PRODUCTION`, 07:21 | `applied 20261231000000_phase2_returning_seller` |
| Read-only checks after, 07:21 | The column is there (1); no membership is superseded (0); both new indexes are there (2) and the old one is gone (0); the new unique index covers only memberships whose `superseded_at` is empty |
| Read-only plan again, 07:21 | `35 applied; 0 pending` |
| Both hosts after the apply, 07:21 | `X-Beautybox-Revision: cfff24a`; `/`, `/shop`, `/sell` and `/vendor/sign-in` answered 200 on each |

The same read-only count as for DR-221 was read again at 07:20 UTC: no shop's part of a cancelled order is still shown as waiting, open or on hold on the hosted database, and the database holds no marketplace shop part at all. **Not run:** a signed-in seller request on a hosted host after the apply (the DR-037 run above covers the live build on the new schema locally); the staging screen checks. This paragraph was written before the merge and says nothing about it.

## The owner changes the shop's payout account — 31 December 2026

DR-222 and CC-66 (contract 1.2.30), on `t3/payout-account-change`, on top of `t3/order-cancel-ends-shop-parts`. The owner of an approved shop, or of a closed one, reads the shop's payout account and changes it with an e-mailed code. No migration.

All runs were local, in a clean checkout, on Node 22.23.1 and a local PostgreSQL test database, on 31 December 2026 (UTC).

| Check | Result |
| --- | --- |
| `npx vitest run --project integration` (the whole suite) | 104 files passed and 2 were skipped; 1,819 tests passed and 8 were skipped; none failed (44 minutes) |
| `tests/integration/phase2-payout-account.test.ts` (new, in that run; run again alone after one check was added to it) | 10 of 10 passed |
| `tests/integration/contract.test.ts`, `phase2-staff-close.test.ts` and the seller route list in `phase2-m2b-google-identity.test.ts` (changed, in that run) | Passed |
| `npx playwright test tests/e2e/phase2-payout-account.spec.ts tests/e2e/phase2-staff-close.spec.ts` (Chromium, production build) | 5 of 5 passed |
| `npm run verify` (design tokens, contract check, image hashes, typecheck, lint, unit tests) | Passed; 125 unit files and 1,887 tests |

The two skipped files are the pawaPay sandbox and Supabase Storage tests, which need hosted keys.

**What the integration tests show.** An approved shop reads its account masked and changes it with a code for exactly that account: the full number is in no answer, the account is no longer verified, the owner and the contact address are told once, and the audit has no detail of the account. A repeated request with the same key answers the same and spends no second code. A wrong code, a code issued for another account and a shop that changed since the page was read are refused and change nothing. Saving the account that is already there changes nothing and tells nobody. The answer says until when payouts wait, and stops saying it a day later. **A closed shop** with money owed and no account: the owner adds one; a payout is refused with `PAYOUT_DESTINATION_MISSING` before it, with `PAYOUT_COOLDOWN` in the first 24 hours and with `PAYOUT_DESTINATION_UNVERIFIED` after them; Finance checks the account; the payout is then prepared for the whole balance (1,800 RWF, below the usual minimum); when the owner changes the account again while that payout is being prepared, it is cancelled and the money is back in the balance. A closed shop can correct an account Finance had already checked, which Finance then has to check again. A closed shop may ask a code for its payout account and for nothing else (403 for the others). A shop that is still applying and a suspended shop are refused (403). A request without a sign-in, for another shop, from another origin, or with another shop's code is refused.

**What the browser tests show.** On a 320-pixel phone, a closed shop's owner opens "Add a payout account" from the closed-shop page, is told at the field what is missing (the field takes the focus, no code is sent), receives a code in the test mailbox, has a wrong code refused at the code field, and saves the account with the right one: the page then shows the masked number, "Waiting for verification" and until when no payout is made, and the number that was typed is gone from the screen. Back on the closed-shop page the note says BeautyBOX has yet to check the account. At 1,440 pixels an approved shop's owner opens the page from Money (the bar goes back to Money) and from Shop settings (the bar goes back to Shop settings), reaches the code step for a bank account and goes back to change the details without anything being saved. Neither shop can open the other's page. No horizontal scroll, and no serious or critical accessibility finding (axe), at each step. The staff close screen and the closed-shop note say the owner can still add or correct the account.

**The screens were read by a second checker.** A separate agent, which had not written the page, compared the new screens with the two existing screens of the same kind (pickup address and close shop), after it was shown to find a difference planted in a copy. It found four differences, all fixed before the last browser run: the account shown could be an old reading after the server had changed it; the back bar always went to Shop settings, also when the page was opened from Money; a seller adding a first account read "change"; and the verification status was a line of text where the Money screen shows a status pill. Left as they are, with the reason: the validation messages and the back-bar labels of the two older screens are literals in their components, where the new screen keeps them in its copy object.

**Order of the runs.** The whole integration suite started before those four fixes. They changed the form component, the two pages, the link from Money, the wording object and the unit and browser tests; no route or module the integration suite loads changed after its start, apart from the wording object, of which it reads only the closed-shop note. The browser run and `npm run verify` were made after the fixes.

**Not run, and why:** the whole browser suite locally (CI runs it on the pull request; the two specs that touch the changed screens were run); anything on a hosted host (the change is not deployed, and the live database has no marketplace shop that is owed money); a real e-mail, a real payout or pawaPay. Not rendered by a person: the screens were checked by the browser tests and from the code, not by eye on a phone. Not merged and not deployed.

## A whole-order cancel ends the shops' parts — 31 December 2026

DR-221, on `t3/order-cancel-ends-shop-parts` (from `main` at `cfff24a`). When staff cancel a whole order, each marketplace shop's open part of it now ends with the order. No migration and no contract change. The same branch records the founder's statement of 31 December 2026 about the Seller Agreement and the closing e-mails (DR-220): documents and one code comment.

All runs were local, in a clean checkout, on Node 22.23.1 and a local PostgreSQL test database, on 31 December 2026 (UTC).

| Check | Result |
| --- | --- |
| `npx vitest run --project integration` (the whole suite) | 103 files passed and 2 were skipped; 1,808 tests passed and 8 were skipped; none failed (44 minutes) |
| `tests/integration/phase2-order-cancel-shop-parts.test.ts` (new, in that run) | 6 of 6 passed |
| `tests/integration/phase2-payment-shop-stops.test.ts` (one test rewritten, one added, in that run) | 27 of 27 passed |
| `npm run verify` (design tokens, contract check, image hashes, typecheck, lint, unit tests) | Passed; 124 unit files and 1,878 tests |

The two skipped files are the pawaPay sandbox and Supabase Storage tests, which need hosted keys.

**What the new tests show.** With three shops in one order (one waiting for the shop, one accepted, one ready for pickup), a staff cancel sets all three parts to cancelled with the fixed reason "BeautyBOX cancelled the whole order." and one audit event each in the name of the staff member; the shops' lists, detail pages and count of waiting orders follow; the shop cannot accept the part afterwards (409 `ACTION_NOT_ALLOWED`); the reason staff typed and the shopper's name and phone number are not in what the shop reads; the stock comes back once, the stops are cancelled, and the refund is one open cancellation case with no refund recorded per part; the count of orders that stand in the way of closing the shop goes from 1 to 0. A part on hold ends too. A part nobody paid for is left as it is and gets no event. A part that was cancelled earlier keeps its own reason and refund. BeautyBOX's own part follows the order as before and gets no such event. Repeating the cancel with the same key changes nothing.

**The job of DR-219 is now a fallback.** `phase2-payment-shop-stops.test.ts` used to pin that a whole-order cancel left a held part on hold until the job ended it. It now shows the cancel ending both shop parts at once and the job finding nothing to do, and a new test shows the job still ending a held part of an order that was cancelled before this change.

**Hosted database, read only.** On 31 December 2026 at 00:21 UTC, one read-only transaction on the hosted database (profile `PRODUCTION`) counted the parts this change would have ended: marketplace shop parts that are waiting, accepted, ready or on hold on an order that is cancelled: 0. Marketplace shop parts in all: 0. So no old part needs to be corrected, and the branch has no migration.

**Not run, and why:** the browser suite (CI runs it on the pull request; no screen was changed, the shop's order pages only receive a different state); a staff cancel on a hosted host (it needs a staff sign-in and a paid marketplace order, and the live database has no marketplace order); a real payment, refund, SMS or e-mail. A shop is still not told by e-mail or push when BeautyBOX cancels a part of an order: that was so before and is listed in `docs/RELEASE-CHECKLIST.md`. Not merged and not deployed.

## Seller changes merged and live — 30 December 2026

The founder asked for the six seller pull requests to be made mergeable, and then wrote: "When all is fixed, you also merge and run the migration". All times are UTC on 30 December 2026 (two hours later, after midnight, in Kigali). The pull requests are [#129](https://github.com/Joshuahobby/BeautyBOX/pull/129) (Seller Agreement), [#130](https://github.com/Joshuahobby/BeautyBOX/pull/130) (payout-account change notice), [#132](https://github.com/Joshuahobby/BeautyBOX/pull/132) (pickup-address change), [#133](https://github.com/Joshuahobby/BeautyBOX/pull/133) (seller pause and close), [#136](https://github.com/Joshuahobby/BeautyBOX/pull/136) (BeautyBOX closes a shop) and [#137](https://github.com/Joshuahobby/BeautyBOX/pull/137) (a payment and a shop that stops). The steps of the [runbook](DEPLOYMENT.md#pickup-address-change-30-december-2026) were followed in order.

**CI on the six heads, each with `main` (`8d22e59`) merged in.** GitHub Actions passed on all six: `ba97909` (run `52840486665`), `f17bbd2` (`52840486640`), `48434b3` (`52840486740`), `d8301a9` (`52840734673`), `9c1ecc8` (`52840489232`) and `3aa9a62` (`52840488742`). On `3aa9a62`, which holds all six changes: 124 unit files and 1,878 tests passed; 102 integration files passed and 2 were skipped, with 1,801 tests passed and 8 skipped; 417 browser tests passed and 13 were skipped. `Vercel` and `Vercel Preview Comments` also passed. The runs took 63 to 68 minutes, as usual.

**DR-037, the live build on the new schema.** Both hosts served `8d22e59`. Its code, with a Prisma client made from its own schema, ran its whole integration suite on a local database that already had the three new migrations (34 applied):

| Check | Result |
| --- | --- |
| `npx vitest run --project integration` of `8d22e59` on the 34-migration schema | 95 files passed and 2 were skipped; 1,690 tests passed and 8 were skipped; none failed (40 minutes) |

The two skipped files are the pawaPay sandbox and Supabase Storage tests, which need hosted keys.

**Hosted migrations.** Each was run from a checkout of its own branch head, so each plan listed one pending migration and nothing else. Both hosts served `8d22e59` throughout.

| Step on hosted `PRODUCTION` | Result |
| --- | --- |
| Pickup address, checks before (`48434b3`) | Table absent, runtime role `1`, no shop with two active pickup addresses: as expected |
| Read-only plan | `31 applied; 1 pending: 20261230100000_phase2_pickup_address_change` |
| Apply, 22:42:17 | Applied at the first attempt |
| Checks after | Table exists, `0` rows, runtime may not `DELETE` or `TRUNCATE`; plan `32 applied; 0 pending` |
| Shop pause, checks before (`d8301a9`) | Column absent: as expected |
| Read-only plan | `32 applied; 1 pending: 20261230200000_phase2_shop_pause` |
| Apply, 22:42:44 | Applied at the first attempt |
| Checks after | Column exists, `0` shops marked, the check exists; plan `33 applied; 0 pending` |
| Staff close notice, checks before (`9c1ecc8`) | Column absent: as expected |
| Read-only plan | `33 applied; 1 pending: 20261230300000_phase2_staff_close_notice` |
| Apply, 22:43:09 | Applied at the first attempt |
| Checks after | Column exists, `0` shops given notice, the check exists; plan `34 applied; 0 pending` |
| The live build after the three applies, 22:43 | `/` and `/shop` answered 200 on both hosts |

**Merge and deployment.** The six pull requests were merged at 22:44 with merge commits, lowest first; `main` is `f0392a1e13ca412cc96bd0d33fd870afee1e9b8f`, and its files are the same as at `3aa9a62`, the head CI tested. Both hosts answered `X-Beautybox-Revision: 8d22e59…` at 22:45:41 and `f0392a1…` at 22:46:11. On the new build, on both hosts: `/`, `/shop`, `/sell` and `/api/v1/catalog/products` answered 200; `/vendor/settings` and `/vendor/close-shop` sent a signed-out visitor to the seller sign-in, and `/staff` to the staff sign-in. The run on `main` after the merge (`52855540353`) tests the same files as the run on `3aa9a62`.

**Not run, and why:** the runbook's screen checks after the merge (the pickup-address move, the pause, the owner's close, and the staff notice and close, each with a synthetic shop): they need a seller sign-in and a staff sign-in and they create shops on the live database, so they wait for the founder. No hosted setting was changed, no real shop was touched, no payment was made and no e-mail was sent. The legal (RRA/EBM) review of the Seller Agreement is still open.

## A payment and a shop that stops taking orders — 30 December 2026

Branch `t3/payment-after-shop-stops`, on top of `c114f9f` (the tip of `t3/staff-close-shop`, draft PR #136). Committed in one commit together with this entry. **No migration.** Contract change CC-65 (version 1.2.29) changes two descriptions only: the contract stays at 177 paths, 211 operations and 242 schemas. **Not released.**

What changed (DR-219): the rule `takesNewOrders` (approved, switched on, not paused); `lockSellersShared`; a payment that starts holds each marketplace shop of the bag and reads it again as its last lock, and is refused with 409 `STOCK_CHANGED` when one no longer takes orders (`startPayment`); a confirmed payment puts the part of a shop that stopped in between `ON_HOLD` and queues a job that cancels it as the system (`applyVerifiedSuccess`, `holdStoppedShopSlices`, `handleShopStoppedCancel`), also when the paid order waits on a stock hold; a held part gets no rider stop; the staff order page shows "Shop not taking orders" and "Cancel held shop items", and that route now also takes a part that is on hold; `resolveStockHold` refuses to open a held part; the job closes a held part whose order was cancelled as a whole; closing a shop no longer counts parts of a cancelled order.

Run on Windows with Node 22.23.1, no hosted service, synthetic data only, the fake payment, routing and e-mail adapters, in a **clean worktree holding `c114f9f` plus only this change**, on its own copy of the test database (`beautybox_test_sc`, 34 migrations).

- `npm run verify` passed: design tokens, contract check, image check, type generation, TypeScript, ESLint and 1,877 unit tests in 124 files.
- `npx vitest run --project integration tests/integration/phase2-payment-shop-stops.test.ts` (new, 26 tests, all passed). **When the payment starts:** for each of the five ways a shop stops (closed, suspended, paused by its owner, paused by BeautyBOX, switched off), a payment that is queued behind the command holding the shop is refused with `STOCK_CHANGED` once that command commits, and no order, attempt, reservation or job is kept; a command that holds the shop and changes nothing that stops it lets the payment through; the payment also waits for a writer that only updates the shop's row, which the write of the order's parts does not wait for (this is the test that fails when the shared lock is replaced by a plain read); a shop that is not in the bag is never waited for; a closing, a suspension and a pause (the real commands) each wait behind a shared lock held by hand, and two shared locks do not wait for each other; a closing is refused while a payment is in flight and the payment is then confirmed as usual. **When the payment is confirmed:** for each of the five ways, on an order with BeautyBOX's goods and two shops, the stopped shop's part is `ON_HOLD` with no acceptance deadline, acceptance check, "new paid order" notice or rider stop, the hold is audited, the other shop's part opens as usual with two stops planned, the shopper is told the order is confirmed, and after the job runs the part is cancelled with the reason, its two units are back in stock, RWF 2,000 is owed as a `PARTIAL_CANCEL`, and the rest is untouched; the job again and the confirmation again change nothing; the same through the real suspend and owner-pause commands and the provider's own answer; an order whose only shop stopped is cancelled, the whole payment is owed and the shopper is not told it is confirmed; an order whose two shops both stopped goes on with BeautyBOX's own goods; a payment that failed, after which the shop was closed by staff, and that then turns out to have succeeded, is held and cancelled; a confirmation queued behind a suspension holds the part; **a paid order on a stock hold** has the stopped shop's part held and cancelled while the order keeps waiting, `resolveStockHold` is refused while the part is held and afterwards opens only the other shop's part; **a whole-order cancel before the job has run** leaves both shops' parts in the state they had, neither counts against closing its shop any more (each counted before the cancel), and the job then closes the held part with the order without owing anything twice; a shop that stops after the confirmation is left alone; a shop that is only hidden from shoppers gets its part. **When the job cannot cancel:** Operations cancel the held part from the order whatever the shop's status, and are still refused for an open part of a shop in good standing; the job retries on a version conflict and needs nothing for a part that is not on hold or does not exist.
- `npx vitest run --project unit tests/unit/shop-standing.test.ts tests/unit/phase2-m3b2-staff-ui.test.ts` (48 tests, passed; the first file is new): `takesNewOrders` for every standing and how it differs from `mayHandlePaidOrders` (only for a shop its owner paused); the staff screen offers the cancel for a held part whatever the shop's status.
- `tests/integration/phase2-m3b1-multi-checkout.test.ts`: one test changed on purpose. It used to suspend a shop while the payment was on its way and expect the part opened for Operations to cancel by hand. It now suspends the shop after the payment is confirmed, which is the case that rule still covers.
- **Integration, the whole suite:** `npx vitest run --project integration` on the final tree, after the last code change: **102 files passed and 2 were skipped; 1,801 tests passed and 8 were skipped; none failed** (54 minutes). The two skipped files are the pawaPay sandbox and the Supabase Storage tests, which need hosted credentials and are skipped everywhere without them. An earlier whole-suite run on this branch was stopped before it finished, when the review fixes changed the code under it, and is not counted.
- **Mutation checks**, 13 one-line changes made one at a time on the final tree, each file restored from its copy afterwards, **each caught**: not reading the shops again when a payment starts (6 tests fail); reading them without the shared lock (2); holding nothing at the confirmation (13); holding nothing on a stock hold (1); routing the cancel job to the acceptance check (11); giving a held part a rider stop (7); telling the shopper an order with nothing left is confirmed (1); counting a cancelled order's part against a closing (1); leaving a held part of a cancelled order on hold (1); letting `resolveStockHold` open a held part (1); letting a paused shop take new orders (12, and 2 unit tests); letting Operations cancel only a suspended shop's part (1); offering the cancel on the staff screen only for a suspended shop (1 unit test).
- **Independent read.** A second model read the change without my notes, executed nothing, and found no error in the lock order, the money and stock of hold-then-cancel, the worker routing or the notifications. It found four things to fix, all fixed and tested above: a held part left on hold when staff cancel the whole order first, which would also have stopped that shop from ever being closed; the stock-hold path, where a stopped shop's part would still have been opened later; documents that pointed to evidence not yet written (this entry); and payment-start tests that could not tell the shared lock from a plain read (the row-update test above can). Smaller points taken: the contract and the refusal message for the staff cancel now name a part on hold; the test's lock waiter counts only another client's session; the case in which every shop stopped and BeautyBOX's goods remain is tested; the documents say the shop can see a held part instead of that it never reaches the shop.
- **Checked by reading, not by a test:** no command locks a shop's row for update and afterwards waits for a row a payment holds (a closing, a suspension and a pause lock only the shop; product and stock commands hold the shop shared before their lots), so the new shared lock adds no deadlock.

**Not run:** the browser suite (the only screen change is one label and one button on the staff order page; CI runs the browser suite on the pull request); a real payment or the pawaPay sandbox (the fake provider only); a real e-mail; anything on a hosted service; a phone or a screen reader. **Not proven here:** how the change behaves under real concurrent load (the races are made deterministic by holding a lock by hand; nothing was run with many payments at once). **Not built:** an automatic refund of a cancelled part (staff pay it from the refund case); an e-mail to the shopper that part of the order was cancelled; and, found here, when staff cancel a whole order a marketplace shop still sees its part as open. The other two gaps of DR-215 (a closed shop's sign-in, a closed shop's payout account) are unchanged and on the release checklist.

**Brought up to date with main, 30 December 2026 (after the entry above was written).** Main had moved on since this stack of six branches was started: PR #134 (automatic shop web links: DR-218, CC-64, contract 1.2.28) and PR #135 (seller ID upload storage, documents only). Main was merged into each of the six branches, the lowest first (`t3/seller-agreement`, `t3/payout-change-notice`, `t3/pickup-address-change`, `t3/seller-pause-close`, `t3/staff-close-shop`, then this branch), by a merge commit; nothing was rebased and no decision or contract number of either side was changed. The conflicts were all in the shared documents and in the contract builder, where both sides had added text at the same place; code merged without a conflict. The contract file was generated again by the builder on each branch that has contract changes: version 1.2.28 on the three below this one that have them (`t3/pickup-address-change`, `t3/seller-pause-close`, `t3/staff-close-shop`), and 1.2.29 with 177 paths, 211 operations and 242 schemas here, with CC-64 before CC-65. A request that sends `slug` to `PUT /vendor/onboarding` is now refused (CC-64); no test or screen of this stack sent one. Run on the merged trees, same set-up as above: `npm run verify` passed on all six (1,878 unit tests in 124 files on this branch). Integration, chosen files only: on this branch 14 files, 315 tests, all passed (`phase2-payment-shop-stops`, `contract`, `phase2-m1-vendor-onboarding`, `phase2-m1-idor`, `phase2-m1-workflows`, `phase2-staff-close`, `phase2-shop-close`, `phase2-shop-pause`, `phase2-pickup-address`, `phase2-payout-change-notice`, `phase2-m3b1-multi-checkout`, `phase2-m2c-shop-status`, `phase2-m3b2-reads`, `phase2-m2b-google-identity`); on each lower branch the files of that branch's own feature, with the contract test from `t3/pickup-address-change` upwards, all passed. **Not run on the merged trees:** the whole integration suite and the browser suite (CI runs both on each pull request); the 13 hand-made faults were not repeated; nothing hosted.

## BeautyBOX closes a shop — 30 December 2026

Branch `t3/staff-close-shop`, on top of `985f918` (the tip of `t3/seller-pause-close`, draft PR #133). Committed in one commit together with this entry. **One additive migration**, `20261230300000_phase2_staff_close_notice` (one nullable column and a check on it), and contract change CC-63 (version 1.2.27: 175 → 177 paths, 209 → 211 operations, 236 → 242 schemas). **Not released. The migration is applied to no hosted database.**

What changed (DR-216, DR-217): an administrator gives a shop 14 days' notice that BeautyBOX will close it, or takes the notice back (`setStaffCloseNotice`, `POST /staff/vendors/{sellerId}/close-notice`), and closes it for good (`closeShopByStaff`, `POST /staff/vendors/{sellerId}/close`), with that notice once 14 days have run or at once for one of the four reasons in Seller Agreement 11.4; the new capability `vendors.close` (ADMIN only); `StaffVendorDetail.close`; the "Close this shop" section and its dialog on the staff shop page; `sellers.close_notice_given_at`; three draft e-mails (`VENDOR_CLOSE_NOTICE_GIVEN`, `VENDOR_CLOSE_NOTICE_WITHDRAWN`, `VENDOR_SHOP_CLOSED_BY_BEAUTYBOX`); Finance can now check the payout account of a closed shop; the closed shop's own money page no longer promises a payout it will not get. The owner's closing and this one share one routine (`closeShopRows` in `src/modules/vendors/close-shop.ts`). DR-217 (notices and codes share one inbox) is a decision with no code. The text of the agreement is unchanged: the founder approved it.

Run on Windows with Node 22.23.1, no hosted service, synthetic data only. The checks ran in a **clean worktree holding `985f918` plus only this change**, on its own copy of the test database (`beautybox_test_sc`), because the shared checkout also holds another session's unfinished onboarding edits, which made `tsc` and the tests fail or pass for the wrong reason. The browser run needs the shared `beautybox_test` and ran against it, on port 3101.

- `npm run verify` passed: design tokens, contract check, image check, type generation, TypeScript, ESLint and 1,874 unit tests in 123 files.
- `npx vitest run --project integration tests/integration/phase2-staff-close.test.ts` (new, 31 tests): the notice is recorded, e-mailed to the owner and the contact address and audited with its reason, and a replay changes and sends nothing more; the shop stays open, visible and trading while the notice runs and keeps its version; it can be withdrawn (also e-mailed) and given again; a second notice, a withdrawal with none given, a stale version and a shop that is not trading are refused; **with seller e-mail off, or no address to write to, the notice is refused and nothing is recorded** (the 14 days start only when the shop has been told); a suspended shop can be given notice; only an ADMIN can give notice or close (Operations, Finance and Support are refused and nothing changes); an unknown or malformed id and the BeautyBOX seller are 404; closing "with notice" is refused with none given, refused until 14 days have run and allowed from the 14th day, and not after a withdrawal; a notice does not stop an at-once closing; closing hides the shop, ends a pause, e-mails the owner and the contact address, audits the basis and the reason, queues the photo check, and a replay changes nothing; each of the four at-once reasons closes and is recorded; a suspended shop closes and the audit says it was suspended; every identity document not yet deleted is scheduled for deletion 90 days later; a stale version, a closed shop, an application that was never approved, a reason with a phone number and a reused key for another request are refused; BeautyBOX staff cannot open a closed shop; an order paid and not delivered stops the closing, with the count, until it is cancelled, and so does a slice held for stock; **pausing a shop does not hold its orders** (the test drives the real flow: suspend, Operations cancels what the rider has not collected, then close); two closings at once close the shop once; an order paid after the page was opened stops the closing when it is read again under the shop's lock; money owed, a return period, an open return request and an unchecked payout account are warnings that are shown, audited and do not stop it; a closed shop's balance below the usual RWF 5,000 minimum is paid in full once Finance has checked its account (which Finance can do after the closing), and Finance still cannot check a shop that is neither approved nor closed; a shop closed while it owed money, had no account or had an unchecked one is not promised a payout; the close view is shown to an administrator for an approved or suspended shop and to no one once it is closed; the migration takes its lock first with NOWAIT and only adds, the column is empty for every existing shop and only a shop that is trading or closed may set it.
- `npx vitest run --project unit tests/unit/staff-close-shop.test.ts` (new, 12 tests): the number of days in the product, in the e-mail and in the agreement are the same; the four reasons are the agreement's, in its order, with words for each; the e-mails say nothing about the shop's status, so they stay true for an open shop and a paused one; a closed shop is told it owes money, or cannot be paid, in words and with a warning, and never that a future sale will cover a balance; the dialog pre-selects nothing and offers the notice only once the period has run; the request bodies for notice and closing accept what they should and refuse anything else (the typed word, the reason, an unknown field); the published contract takes the same bodies and is for an administrator only.
- **Browser:** `E2E_PORT=3101 npx playwright test tests/e2e/phase2-staff-close.spec.ts` — 3 of 3 passed in a real production build (`next build`, `next start`): an administrator gives notice (the empty reason is refused first), takes it back, gives it again and closes a shop with the typed word, on a phone at 320 px; the section and both dialogs fit 320 px and 1440 px with no horizontal scroll and no critical or serious axe violation, and Escape leaves the dialog; Operations is not offered the section; a shop BeautyBOX closed reads what is true about its money at 320 px (it owes BeautyBOX, or BeautyBOX cannot pay it yet) and is not promised a payout it will not get.
- **Integration, 16 files, 348 tests, all passed together** (7.8 minutes), the files that touch what this change touched: the new `phase2-staff-close` (31) and `contract` (25; its new CC-63 scenario sends both operations over HTTP and checks every answer against the contract: no session, the wrong role, an unknown shop, a stale version, a malformed body, notice before and after the 14 days, an order in the way, a repeat with the same key), `phase2-shop-close` (18, the owner's closing, whose routine is now shared) and `phase2-shop-pause` (11), `phase2-m1-staff-vendors` (54), `phase2-m3a-payouts` (35), `phase2-m3b1-finance-carry` (38), `phase2-m3b2-reads` (25), `phase2-m4a-statements` (13), `phase2-m1-step-up-and-mfa` (26), `phase2-m2b-google-identity` (32; its seller-route list is the test CI found failing below this branch), `phase2-m2c-shop-status` (10), `phase2-pickup-address` (9), `phase2-payout-change-notice` (5), `vendor-identity` (5) and `staff` (11).
- **Mutation checks**, each restored after (the file was compared with its copy each time): 20 one-line changes made one at a time on the final tree, **each caught by 1 to 4 tests**: dropping the 14-day check; letting any staff role give notice or close; showing the close view to every role; making warnings stop a closing (3 tests); skipping the order check when closing (4); not scheduling the identity documents for deletion; closing a shop that was never approved; letting Finance check a suspended shop; leaving a closed shop paused (2); leaving the notice in place when it is withdrawn (3); letting a second notice overwrite the first; letting a notice through with seller e-mail off, and with no address to write to; putting "go on hold" back into the blocker's wording; a notice period of 15 days; a fifth at-once reason (3); a typed word that is not fixed in the schema; telling a shop that owes money it will be paid (2); "stays open" in the withdrawal e-mail; and telling a closed shop that a future sale will cover its debt. Every file was compared with its copy afterwards.
- **Independent read.** A second model read the diff without my notes and found nine problems. All are fixed, most with a test: the screen said suspending a shop holds its orders, and it does not (the wording, and a test of the real flow); a closed shop's own page and money labels still talked as if it would be paid; the payout-account warning did not say a closed shop cannot add one (also on the release checklist); the notice could start its 14 days with no e-mail sent (it is now refused with seller e-mail off or no address); the notice e-mails said the shop "stays open" (they now say nothing about its status); the "closeable from" date left out the time of day; the two notice dialogs got distinct keys so a reason typed in one does not carry over to the other; a comment said the opposite of the code; and a coverage gap. It confirmed the order of the checks (authorization first), the idempotency and lock order, the CHECK constraint, privacy (the reason is audited and is in no e-mail), `reservePayout`'s safeguards, the owner-closing refactor and that the contract matches the code.
- **What CI found on the two branches below this one.** The first CI runs of #132 and #133 failed in one test, `phase2-m2b-google-identity` ("checks every seller route that needs a signed-in seller"), because the new seller routes were missing from its list; I had not run the full integration suite on those branches. Fixed in `623778a` and `985f918`, and that test (32 of 32) passes on this tree. The re-runs of #132 and #133 on those two commits were still running when this was written; the result is in the checks of each pull request, not claimed here.

**Not run:** the full integration suite and the full browser suite on this tree (CI runs both on the pull request); a real e-mail send (the fake adapter only), so the three e-mail texts are untested in a mail client and are draft wording for the founder; anything on a hosted service; a phone or a screen reader (the browser run used Chromium at 320 px and 1440 px). **Not proven here:** that a payment completing in the same instant as a closing cannot open an order for the closed shop (the gap in DR-215 point 3; suspension and pause share it); that a closed shop's sign-in can start a new shop (it cannot yet); that a closed shop can add or correct its payout account (it cannot; Finance can only check an account that is saved). The three are on the release checklist.


## Seller closes the shop — 30 December 2026

Branch `t3/seller-pause-close`, on top of `458bdfc`. Committed in one commit together with this entry, the last on the branch when it was written. **No migration** and contract change CC-62 (version 1.2.26). **Not released.**

What changed (DR-215): the owner of an approved shop closes it for good (`getVendorCloseShop`, `issueCloseShopStepUp`, `closeVendorShop`, `GET` and `POST /vendor/close-shop`, the new step-up action `VENDOR_CLOSE_SHOP`, the screen `/vendor/close-shop` with a link in Shop settings); the five blockers; the e-mail `VENDOR_SHOP_CLOSED`; the access option `allowClosed`, used only by the money and statement routes and by the read-only pages under `/vendor/closed` (a closed shop's owner is sent there from the workspace); Finance's payout list now includes a closed shop with `shopClosed`, and `reservePayout` ignores the minimum for it; a "Shop closed" mark in the Finance panel. Seller Agreement 11.3 and 12.3 and its review brief say so.

Run on Windows with Node 22.23.1, no hosted service, synthetic data only:

- `npx vitest run --project integration tests/integration/phase2-shop-close.test.ts` (new, 18 tests): a shop with no orders and no balance has no blockers and can ask for a code; each blocker stops the closing and no code is sent (an order paid and not delivered, an unpaid order only while a payment is in flight or taken and the order waits on stock, a part of an order delivered without it not at all, a balance below zero with the amount in the message, the return period until 168 hours after delivery and not a second longer, an open return request that outlasts the 168 hours until it is declined, money to be paid with no payout account, or one Finance has not checked or that changed after it was checked); only the owner of an approved shop reads or asks, and a shop suspended after the page opened is refused on the record; closing sets the status, ends a pause, hides the shop, queues the photo check, e-mails the owner and the contact address, audits it, and a repeat with the same key from the ended session changes and sends nothing more; every identity document that is not yet deleted is scheduled for deletion 90 days later; a wrong code, a code for another version and a shop that changed are refused and leave the shop open; an order paid after the code was asked for stops the closing when the blockers are read again under the shop's lock; a closed shop has no workspace but its owner reads the money, and the closing and pause screens refuse it; staff cannot resume, approve, suspend or reject it; its balance of RWF 1,800 is paid in full while an approved shop with the same balance is refused for the minimum.
- **Mutation checks, each restored after:** removing `PAID_PENDING_ACCEPT` from the active states made 2 tests fail; making the return-period test `>` instead of `>=` made the boundary test fail; applying the minimum to a closed shop made the payout test fail; ignoring skipped earnings and dropping the "checked account" test each made 1 test fail.
- `tests/integration/contract.test.ts`: 24 of 24, including the new scenario that sends both operations and the new step-up action over HTTP (no session 401, another shop 409, an order in the way 409 with no code sent, a missing, extra or wrong-action field 422, a stale version 409, a wrong code 401, a lower-case word 422, a repeat with the same key and a new key from the ended session 403, the public shop page 404, the closed owner reading money and statements and refused everything else) and checks each answer against the contract.
- **Independent read.** A second model read the diff without my notes and found five problems. Fixed, each with a test: a shop with an unchecked payout account could close and then never be paid (Finance cannot check a closed shop's account); a closed shop's owner with two-step verification could not finish signing in (`/vendor/mfa` did not accept a closed shop; the contract scenario now calls it); a paid order held for stock did not count as an order to finish; a part of an order delivered without the shop could block closing for ever; closed shops with nothing to settle crowded Finance's list. **Not fixed:** the payment-timing gap in DR-215 point 3.
- With them, 14 integration files, 364 tests: `phase2-m1-staff-vendors`, `phase2-m1-step-up-and-mfa`, `phase2-m3a-payouts`, `phase2-m3a-returns`, `phase2-m3b1-finance-carry`, `phase2-m3b2-reads`, `phase2-m4a-statements`, `phase2-m4b-return-requests`, `phase2-payout-change-notice`, `phase2-pickup-address`, `phase2-shop-pause`, `phase2-shop-close`, `vendor-identity` and the contract test. The exact-keys assertion of Finance's list in `phase2-m3b2-reads` now also expects `shopClosed`.
- `npm run verify` passed: design tokens, contract check, image check, TypeScript, ESLint and 1,862 unit tests in 122 files (including the agreement's figure checks after the 11.3 and 12.3 changes).

**Not run:** the full integration suite; any browser run of the new screens (`/vendor/close-shop`, `/vendor/closed`, the Finance mark), so their layout and the redirect from the workspace of a closed shop are untested; a real e-mail send; anything on a hosted service. **Not proven here:** that a payment completing right after a close cannot open a part of an order for the closed shop (the same gap exists for suspension).

## Seller pause — 30 December 2026

Branch `t3/seller-pause-close`, on top of `2c55232`. Committed as `458bdfc`. One migration (`20261230200000_phase2_shop_pause`, additive) and contract change CC-61 (version 1.2.25). **Not released; the migration was applied only to the local synthetic test database.**

What changed (DR-214): the owner of an approved shop pauses it and opens it again (`getVendorShopStatus`, `setVendorShopState`, `GET` and `POST /vendor/shop-status`, the panel on the seller's Shop tab); the new column `sellers.owner_paused_at` that marks a pause the owner made, with a check that keeps it empty unless the shop is paused; the shared rule `mayHandlePaidOrders` (`src/modules/vendors/standing.ts`), now used by accept, ready, hand-over and cancel, so a shop its owner paused still handles the orders shoppers paid for while a shop BeautyBOX paused or suspended is still refused; staff approve, suspend and resume clear the mark; two e-mail templates; the photo-sync helpers moved from `staff/vendors.ts` to `vendors/public-sync.ts` so both can use them. Seller Agreement 11.1 and its review brief say so.

Run on Windows with Node 22.23.1, no hosted service, synthetic data only:

- `npx vitest run --project integration tests/integration/phase2-shop-pause.test.ts` (new, 11 tests): a pause sets the pause, the owner's mark and its reason, raises the version, audits it and e-mails the owner and the contact address, and a repeat of the same request changes and sends nothing more; opening clears the mark and tells both addresses; a pause hides the shop (`isSellerSellable`) and queues the photo sync only when that changes (a shop shoppers cannot see queues none); a stale version, a change to the state the shop is already in, and opening a pause BeautyBOX set are each refused; a suspended shop and one that is not approved cannot change themselves; staff suspend and resume clear the mark; a shop its owner paused accepts and cancels a paid order, a shop BeautyBOX paused is refused with "Your access to this shop is paused.", and the owner's mark does not override a suspension or a switched-off shop; the migration runs in one transaction, takes its lock first with `NOWAIT` and only adds; the column is empty for every shop and the check refuses a mark on a shop that is not paused, in both directions. **Mutation check:** with `mayHandlePaidOrders` changed to ignore the mark, the two order tests failed; the rule was restored and the file passed again.
- With it, the suites that use the changed rule: `phase2-m3b1-sla-choice`, `phase2-m1-staff-vendors`, `phase2-m1-workflows`, `phase2-m2a-vendor-orders`, `phase2-m3b1-fulfillment-stops`, `phase2-m2c-shop-status`, `phase2-m3a-slice-commands` and `phase2-m1-visibility-parity`: 229 of 229. The existing "paused shop is refused" cases still pass.
- `tests/integration/contract.test.ts`: 23 of 23, including the new scenario that sends both operations over HTTP (no session 401, an unknown state or field 422, another shop 409, a stale version 409, a repeat with the same key, the public shop page answering `PAUSED` and `OPEN`, a pause BeautyBOX set 409, a suspended shop 403) and checks each answer against the contract.
- `npm run verify` passed: design tokens, contract check, image check, TypeScript, ESLint and 1,862 unit tests (including the agreement's figure checks after the 11.1 change).
- `prisma migrate diff` of the local test database against `schema.prisma` reports no difference for the new column. It lists only two foreign keys of `bundle_items`, which this change does not touch.

**Not run:** the full integration suite; any browser run of the new panel (the hosted file storage that the browser specs need cannot be reached from this machine, see the pickup-address entry); a real e-mail send. **Not proven here:** that open carts show "Unavailable" for a paused shop and that Neza skips it; both are existing behaviour of `isPaused` and were not re-tested.

## Pickup-address change — 30 December 2026

Branch `t3/pickup-address-change`, on top of `d3dc911`. Committed as `2c55232`. One migration (`20261230100000_phase2_pickup_address_change`, additive) and contract change CC-60 (version 1.2.24). **Not released; the migration was applied only to the local synthetic test database.**

What changed (DR-213): the table `dispatch_location_changes`; the seller's request with an e-mailed code tied to the exact new address and the version of the pickup point (`issuePickupAddressStepUp`, `requestPickupAddressChange`, `cancelPickupAddressChange`); Operations' confirmation or refusal with a reason (`decidePickupAddressChange`), which updates the shop's one dispatch location in place and raises its version; the notices to the owners and the contact address; the staff overview alert `PICKUP_ADDRESS_CHANGES_WAITING`; the seller screen `/vendor/pickup-address`, a link in Shop settings, and a panel on the staff shop page. The shared notice sender `queueSecurityNotices` now also serves the payout notice.

Run on Windows with Node 22.23.1, no hosted service, synthetic data only:

- `npx vitest run --project integration` on `phase2-pickup-address.test.ts` (9 tests) and `phase2-pickup-address-schema.test.ts` (7 tests): the request waits and the old address stays; the code is tied to the exact address and a replay neither spends it twice nor adds a notice; one waiting request at a time; the owner may withdraw; only OPERATIONS and ADMIN decide; approval updates the same row (no second location is made) and raises its version (that a quote made before a version change is refused at payment, and that a paid order keeps the origin it was quoted from, is shown by the existing `phase2-m3b1-multi-checkout` tests; no test here approves a move and then pays); an out-of-date request can only be sent back; the audit holds no address; the table's constraints, trigger and privileges. The first run found a real bug (a retry of a request that had succeeded was refused because the idempotent replay was checked after the "one waiting" rule); it was fixed and a test now covers it.
- `tests/integration/contract.test.ts`: 22 of 22, including the new scenario that sends every one of the five operations over HTTP (no session 401, the other shop's 404 or empty answer, SUPPORT 403 on the decision, a wrong or other-address code 401, a stale version 409) and checks each answer against the contract.
- With them: `phase2-payout-change-notice`, `phase2-m3b1-finance-carry` and `phase2-m1-step-up-and-mfa` (85 of 85 together), and `ops`, `phase2-m1-vendor-onboarding`, `vendor-identity` and `phase2-m4b-return-requests` (123 of 123).
- `npm run verify` passed: design tokens, contract check, image check, TypeScript, ESLint and 1,862 unit tests.
- `prisma migrate diff` against the schema reports no difference for the new table.

**Not run:** the full integration suite; any browser run of the new screens. The onboarding browser spec (`tests/e2e/phase2-m1-onboarding.spec.ts`) was started and stopped at its first scenario, on a logo upload: `storage_signed_upload_failed: fetch failed` from the hosted file storage that this machine cannot reach. That is unrelated to this change, but it means no browser has opened the seller's pickup-address screen, the Shop settings link or the staff panel. No real e-mail was sent.

## Payout-account change notice — 30 December 2026

Branch `t3/payout-change-notice`, cut from `t3/seller-agreement` (603e005). Committed as `d3dc911`. No migration, API or contract change. **Not released.**

What changed: `updateVendorPayoutDestination` now queues the new seller e-mail `VENDOR_PAYOUT_DESTINATION_CHANGED` for each active owner and, when it differs, the shop's contact e-mail, in the same transaction as the change (DR-212); the audit event records how many were queued. Clause 6.8 of the Seller Agreement and its readable copy say so; the review brief no longer lists it as left out.

Run on Windows with Node 22.23.1, no hosted service, synthetic data only:

- `npx vitest run --project integration tests/integration/phase2-payout-change-notice.test.ts` (new, 5 tests): the owner and the contact address are each told once; one notice when the two are the same address; a replay and an unchanged save add none; each later change adds new notices and the sent rows keep no payload; the audit holds no account number and records `noticesQueued`. The first run failed on the missing notice, then passed.
- `phase2-m3b1-finance-carry` and `phase2-m1-step-up-and-mfa` integration tests still pass (69 of 69 with the new file).
- `npm run verify` passed: design tokens, contract check, image check, TypeScript, ESLint and 1,862 unit tests.

**Not run:** the full integration suite, the browser suite, and any real e-mail send. **Found:** no route or screen lets an approved seller change the payout account, so the notice protects a path only reachable from the domain function today.

## Seller Agreement written — 30 December 2026

Branch `t3/seller-agreement`, cut from `main` at `d0c36a9`. Committed as `603e005`. No migration, API or contract change. **Not released.**

What changed: the full Seller Agreement text (`src/content/seller-agreement.ts`), listed in `PUBLISHED` in `src/modules/vendors/agreement.ts`; the second of the four main points on step 4 ("48 hours for shops with faster payout" in place of "for trusted sellers"); a readable copy and a review brief under `docs/legal/`; `npm run agreement:export`; and a fixture for another agreement version so the "nothing published" refusal can still be tested.

Run on Windows with Node 22.23.1, no hosted service, synthetic data only:

- `npm run verify` passed: design tokens, contract check, image check, TypeScript, ESLint and all 1,862 unit tests across 122 files. `tests/unit/seller-agreement.test.ts` (13 tests) ties the text to `prisma/schema.prisma` (fee, holds, minimum payout, confirmation time), to `RETURN_WINDOW_HOURS`, to the document deletion periods in `kyc-purge.ts`, and to the ledger's own `commissionFor` for the worked example. It also checks the numbering, that every "section N" reference exists, that the four main points agree with the text, and that the readable copy in `docs/legal/` is current.
- `npx vitest run --project integration tests/integration/phase2-m1-vendor-onboarding.test.ts` passed 58 of 58 on the local synthetic `beautybox_test` database, including the refusal while no text is published for the current version (now run with the other-version fixture).

Not run, and why:

- The full integration suite and the Playwright browser suite: left to CI. The browser onboarding test uses the synthetic agreement fixture, so it does not read the real text.
- The real text in the application dialog on a phone, at 320 px and at 200% zoom, and with a screen reader. The dialog scrolls (`max-height: 90dvh`) but its only Close button is at the bottom of a long text; Escape and a tap outside also close it. A browser check is still to do.
- Legal review of any kind. The founder has not approved the text, and counsel, the RRA, Rwanda FDA and a data protection officer have not seen it.

## Automatic shop web links — 30 December 2026

Release branch `feat/automatic-shop-links` at `1ea40b1735fc191caa30272f9071d4bbff7e835f`, based directly on `origin/main` at `d0c36a9` (later merged with `origin/main` at `84e7cdb`). After `npm ci --prefer-offline --no-audit --no-fund`, `npm run contract:check` and `git diff --check` passed. `npm run test:unit -- tests/unit/vendor-onboarding-form.test.ts tests/unit/seller-draft.test.ts tests/unit/vendor-schemas.test.ts tests/unit/vendor-product-form.test.ts` passed all 143 tests across four files.

After CI run 52805022018 passed 396 browser checks and reported one transient `document-title` accessibility violation on `/sell sent` during `router.refresh()`, `tests/e2e/phase2-m1-onboarding.spec.ts` was updated to wait for the `/sell` RSC refresh response and its request lifecycle (`requestfinished` or `requestfailed`) to settle, wait two animation frames, and assert the page title before running axe. On 30 December 2026 on `feat/automatic-shop-links`, `node node_modules/eslint/bin/eslint.js tests/e2e/phase2-m1-onboarding.spec.ts`, `npm run contract:check`, and the full `npm run test:e2e -- tests/e2e/phase2-m1-onboarding.spec.ts` suite (`E2E_PORT=3234`, `LOCAL_PG_PORT=54387`, local production build and isolated local test database) passed all 19 tests in 3.6 minutes. The remaining browser and integration suites for this branch are left to CI.

Initial verification in the working tree on `t3/staff-close-shop`, based on `6b8b7b2c8abdd24afd85d8161cf7cd888c2c2b22` with pre-existing staff closure changes. DR-218, CC-64. No migration for this change. The release branch starts from `d0c36a9` on `main` and excludes the unrelated seller changes.

- `node scripts/contract/build-contract.mjs` regenerated the contract. `npm run contract:check` passed.
- `npm run verify` passed the token, contract, image, TypeScript and ESLint checks and all 1,875 unit tests in 123 files. Tests cover reserved and short names, accents, long links, and ignoring a manual link in an old browser draft.
- `npm run test:integration -- tests/integration/phase2-m1-vendor-onboarding.test.ts tests/integration/phase2-m1-workflows.test.ts tests/integration/phase2-m1-idor.test.ts tests/integration/contract.test.ts` passed all 113 tests on local PostgreSQL. Two simultaneous saves of the same name received different links. The suffix survived a repeat save. A rename updated the link, and a manual link in a request returned HTTP 422.
- With `E2E_PORT=3217`, ran `npm run test:e2e -- tests/e2e/phase2-m1-onboarding.spec.ts --grep "renaming a saved draft|a rejected shop name|a seller applies|an ADMIN opens seller|an ADMIN closes seller"`. The initial run stopped at the desktop logo upload because the server inherited a hosted storage setting and the signed upload request failed. After setting `MEDIA_STORAGE=local` explicitly in the Playwright server configuration, all seven tests passed. Chromium covered applications through approval at widths of 1280, 360 and 320 pixels, plus renaming a draft, autosaving and reloading the link, and error focus on the name.
- `node node_modules/eslint/bin/eslint.js playwright.config.ts src/components/vendor/SellWizard.tsx` and `node node_modules/typescript/bin/tsc --noEmit` passed after the test configuration change.

The checks used synthetic data and a local test database. Only the relevant integration and browser scenarios ran. No hosted deployment or physical device was tested.

## Seller ID upload storage — 30 December 2026

Production logs for the deployed `main` route showed `kyc_upload_target_failed`. The storage adapter on `origin/main` at `d0c36a9` requests a signed quarantine upload URL. The production database had neither default KYC bucket. With the founder's approval, the two buckets `kyc-quarantine` and `kyc-reviewed` were created via the Supabase Storage API. A read-only query of `storage.buckets` confirmed both have `public = false`. Using the locally held production profile and the Supabase client, `createSignedUploadUrl` for a randomly generated quarantine path succeeded; the URL was not printed and no object was uploaded.

The founder then reported that the upload worked. Vercel production request logs show HTTP 200 for the upload-intent request at 16:31:53 UTC and finalization at 16:32:02 UTC on 30 December 2026. Runtime logs showed no error-level records in the ten-minute window ending at 16:33 UTC. This confirms those requests succeeded; it does not independently verify staff review of the document.

Not run by the agent: a browser upload or staff review. Production safety rules prohibit synthetic test data there, and the agent did not use a real ID.

## Signature shopping bag, 29 December 2026

After merging main at fb92a08 on 29 December 2026, source 9c222c0 passed npm run typecheck and npm run test:unit -- tests/unit/bag-drop tests/unit/cart-add-queue tests/unit/bag-assets (35 tests). The full browser and integration suites are left to CI for the merged code.

Original branch feat/bag-signature, based on origin/main 11fab14. The first combined build caught a bad reducer initializer. It was corrected before the browser runs.

- At b6f6f71, npm run verify passed design tokens, contract, image checks, TypeScript, ESLint and all 1,849 unit tests across 121 files.
- At 9f97733, npx playwright test with bag-drop, cart-remove, csp, marketplace-homepage, neza and purchase-flow-part-a specs passed 43 of 45 Chromium checks. The shelf check counted before streaming completed. A separate failure exposed the bag's completed animation moving the confirmation off screen. The follow-up waits for visible buttons and mounts a separate confirmation element. The 37 checks outside bag-drop were not repeated after the focused fixes.
- At b6f6f71, npx playwright test tests/e2e/bag-drop.spec.ts passed all 9 checks on a fresh production build with the test database, strict CSP and simulated providers. Includes the two previously failing scenarios, keyboard Undo focus and Escape, a delayed first write, a simulated second-line refusal, reduced motion, an axe scan and viewport assertions. At 390 by 844, sampled frames spanned 435 ms at badge opacity of at least 0.9 and 417 ms while the bag was below 160 px wide and at least half opaque during exit.
- Ran scripts/ops/cart-conversion.sql with pg against the local synthetic beautybox_test database. Verified query execution and aggregate columns only. No sales impact was measured.
- No hosted services, real payment or real email. Full integration and the remaining browser suites are left for CI. Physical Android, iPhone and screen-reader testing require actual devices or assistive technology. Desktop Chromium at phone size does not establish that experience.

## Phone rehearsal, and the fixes from it — 29 December 2026

Branch `t3/phone-rehearsal-fixes`, cut from `origin/main` at `11fab14`; code at `452391c` and tests at `c31726e`. No migration, API or wording change. **Not released.**

Before the founder's test on real phones, a private copy of the shop (its own database, synthetic products, simulated payments and mailbox, an access code, staff pages closed off) was opened through a temporary Cloudflare address. A script went through the founder's list on an iPhone-like screen (WebKit) and an Android-like screen (Chromium), at 100% and at 200% zoom. It found:

- **Typing that was lost.** On a slow connection, text typed before the page's code arrived stayed on the screen but was not in the form, and disappeared at the next step. This affected sign-in, order tracking, staff and seller sign-in, the access code, the launch list, the quantity on a product page and the seller's pickup code. The shared field now hands such text to its form.
- **Private details in the address.** On the access page, the launch list and the home page's tracking form, a press before the code arrived made the browser send the form itself, with the access code, the e-mail address or the phone number in the page address.
- **200% zoom on a phone (195 px wide).** The footer's e-mail address, two help pages, the box builder, the category list and "Add to cart" were wider than the screen, and the first stars of "Write a review" could not be reached.

| Check | Result |
| --- | --- |
| The new tests on the old code | All 7 failed as expected |
| `npm run verify` at `6e0280c` | Exit 0; 117 unit test files, 1,813 tests |
| Browser tests at `6e0280c` (Chromium): `phone-use`, `phase2-m4b-reviews` | 23 passed |
| Browser tests at `9880fef` (Chromium): `phone-use`, `purchase`, `csp`, and part of `phase2-m4a-account-edges`. Two test files and the style of the review stars were being changed during this run; both suites they belong to were run again, in the row above | 26 passed |
| `layout-a11y`, `marketplace-homepage`, shortly before `a54d65e` | Passed; the one failure in that run was the new 200% zoom test, fixed in `9880fef` |
| The whole list on the private copy with these fixes, both screens at 100% and 200% | With the source of `9880fef`, done four times: guest order, sign-in, saving the order, return request and answer, review and approval, sign-out, account deletion. Nothing off the screen. Repeated at `6e0280c`: three of the four reached "Your account is deleted"; the iPhone-like run at 200% stopped at the last step, see the next row |
| The stopped step, "Delete my account" at 200% on the iPhone-like screen | The script had pressed the button in the first moment after sign-in, before the page was ready. Pressed at that moment it did nothing, six times out of six, and the next press worked every time; pressed after the account page had opened it worked five times out of five |
| Text typed before the code arrives, on the private copy | Kept on both screens |
| `npm run verify` at `452391c` | Exit 0; 117 unit test files, 1,813 tests |
| Browser tests at `452391c` (Chromium): `phone-use`, `layout-a11y`, `marketplace-homepage`, `csp`, `purchase` | 53 passed; the one failure was the new `/checkout` step in `phone-use`, which needed `"Continue to checkout"` from `/cart` first |
| `eslint`, `tsc --noEmit` and `phone-use` after fixing that step and adding the hydration wait (`c31726e`) | 8 passed (Chromium) |
| Private copy rebuilt at `452391c`: `gate-check`, `early`, `wide` | `gate-check`: `all good`; `early`: kept on Chromium and WebKit (`/login`, `/order-access`, `/shop`); `wide`: `over: 0` across `195`, `206` and `320 px` on 6 routes |
| Full phone list on the private copy at `452391c`, both screens at 100% and 200% | All four runs reached `"Your account is deleted"` with zero overflow, zero off-screen controls and zero 404s (`/help/delivery-returns` used in the helper script). Android 100% and 200%: `problems: none`. iPhone-like WebKit 100% and 200% logged benign cancelled RSC-prefetch `"due to access control checks"` lines during navigation (3 and 1 lines); `rehearse.mjs` skipped full-page screenshots only where WebKit exceeds its `32,767 px` cap (`home`, `deleted`, `help returns`) |

Two independent reviews of `a54d65e` found that a kept sign-in or claim code could be mixed up with text typed after a reload, and the two raw fields above; `9880fef` fixes them. `6e0280c` keeps the five review stars at 48 px at 200% zoom, on two rows, instead of making them narrower. Follow-up rehearsals in WebKit at `195 px` found the home `Sort by` select overflowing by `6 px`, the checkout step label overflowing by `4 px` with single-letter-wide summary lines, a tall sticky header covering buttons on scroll, and a narrow security-check box; `452391c` fixes all four, and `c31726e` waits for `Quantity` hydration before clicking `Add to cart` in `phone-use.spec.ts`. Independent read-only cross-model reviews by `gpt-6.3-astra` returned `REQUEST_CHANGES` on `9880fef`, `APPROVE` on `6e0280c`, `REQUEST_CHANGES` (one test wait) on `452391c`, and `APPROVE` on `c31726e`.

**Known limits.** A text area that already holds saved words (a seller's product description, for example) and choice lists still go back to the saved value when they are changed before the code arrives; the change is visibly undone, not silently lost. A button pressed in the first moment, before the code arrives, does nothing and must be pressed again.

**Not run, and why:** real phones (the founder's test comes next; WebKit on Windows is not Safari on an iPhone); the rest of the browser and integration suites (GitHub Actions runs them on the pull request).

## Seller statement fixes deployed — 29 December 2026

[PR #126](https://github.com/Joshuahobby/BeautyBOX/pull/126) was merged to `main` as `11fab14` on the founder's yes, after its three GitHub checks passed at `bbb98a6`. No migration. Both `beautyboxmarket.com` and `staging.beautyboxmarket.com` served `11fab14` (header `X-Beautybox-Revision`) on 28 December 2026 at 22:38 UTC, which is 29 December in Kigali.

| Check on the live shop | Result |
| --- | --- |
| `/`, `/shop`, `/help`, `/cart`, `/login`, `/sell` | `200` |
| `/vendor`, signed out | Sent to sign-in (`307`) |
| The statement addresses, signed out | `401` |
| Vercel runtime errors | None |

**Not checked live:** a statement itself, which needs a seller's or Finance's session. An entry written in the instant around midnight at a month end and saved after it can be missing from a statement opened in that same instant; opening it again shows it.

## Seller statement fixes — 28 December 2026

Branch `t3/phase2-statement-fixes`, cut from `origin/main` at `b8f426f`; code and tests at `a88efcf`. Run on Windows with Node 22 and local PostgreSQL 16, with synthetic data only. No migration, API or wording change. Live since 28 December 2026, 22:38 UTC ([release](#seller-statement-fixes-deployed--29-december-2026)).

It closes what was left from a review of the M4a seller statements (DR-202):

- **Balance around a month end.** The opening balance and the month's entries were read at two moments. A test that moved money between the two reads got a closing balance of RWF 1,600 for a shop that never had more than RWF 1,000. The shop, the opening balance and the entries are now read in one database snapshot, and the name of the downloaded file comes from that same read.
- **A month that does not exist.** `kigaliMonthRange` now refuses one, such as month 13. No screen or address could reach this before.
- **Missing tests.** A sale without a fee, a suspended shop (Finance still gets its file; the shop itself gets `403`) and month 00. Staff without `payouts.read` were already covered.

| Check | Result |
| --- | --- |
| The new tests on the old code | The three for the changed behaviour failed as expected: closing balance 1,600, a file named after the renamed shop, and a range for month 00 |
| `npm run verify` | Passed; 117 unit files, 1,813 tests |
| `tests/integration/phase2-m4a-statements.test.ts` | 13/13 passed, with the ledger still read through its seller index |
| Full integration suite, in four parts with a database each | Passed; 95 files and 2 skipped, 1,690 tests and 8 skipped (the opt-in ones) |
| `npx playwright test tests/e2e/phase2-m4a-statements.spec.ts` (production build, Chromium) | 2/2 passed |

**Not run, and why:** the rest of the browser suite (GitHub Actions runs it on the pull request); a statement on the live site (not released, and it needs a seller's or Finance's session).

## Branded BeautyBOX shopping-bag drop timing & glide fix (DR-209) — 28 December 2026

Branch `fix/bag-drop-timing`, cut from `origin/main` at `3bd2a3c` (verified on Windows with Node 22 and local PostgreSQL 16 against `beautybox_test` with synthetic demo data). Fixes the bag disappearing too quickly on live phones: recalibrates choreography (`BAG_TIMING`, ~2.05 s non-blocking lifecycle with ~600 ms readable hold after catch), switches product-card arc to smooth ease-in-out (`BAG_DROP_ARC_EASE`), adds a mid-flight exit keyframe (`offset: 0.6, opacity: 0.92`) so the bag visibly glides up to the header Cart button instead of fading out in place, removes the competing `runViewTransition` around `setAdded(true)` on product pages, raises asset decode timeout to `1000 ms` with faster idle preloading, enlarges the bag (`208 px` desktop / `176 px` mobile), and styles the `+N` badge in coral for clear legibility.

| Check | Result |
| --- | --- |
| `npm run verify` (tokens, contract v1.2, responsive-image hashes, `next typegen` + `tsc --noEmit`, ESLint, unit tests) | Passed; 117 unit files, 1,813 tests (including 2 new regression tests in `bag-drop.test.ts` and `bag-drop-overlay.test.ts`) |
| `npx playwright test tests/e2e/bag-drop.spec.ts` (production build, Chromium, strict CSP guard) | 5/5 passed + 250 ms mobile filmstrip visual inspection confirming full product arc, coral `+1` hold, and visible glide into the header Cart button |

**Not run, and why:** the rest of the full integration and Playwright suites (GitHub Actions runs them all on the pull request; no server, database, or API module was modified); real physical phone verification after deployment.

## Branded BeautyBOX shopping-bag drop (DR-209) — 26 December 2026

Branch `feat/branded-bag-drop`, synced with `origin/main` (`89c63be`), post-review fix commit `2d2b3d1` (verified on Windows with Node 22 and local PostgreSQL 16 against `beautybox_test` with synthetic demo data). No schema, migration, or OpenAPI contract change. **Not released.**

| Check | Result |
| --- | --- |
| `npm run verify` (design tokens, contract v1.2, responsive-image hashes, `next typegen` + `tsc --noEmit`, ESLint including strict `no-style-prop` CSP rules, unit tests) | Passed; 117 unit files, 1,812 tests (including 20 new tests across `bag-assets.test.ts`, `bag-drop.test.ts`, `bag-drop-overlay.test.ts`, and `bag-drop-callers.test.ts`) |
| `npx next build` | Passed (exit 0) |
| `npx playwright test tests/e2e/bag-drop.spec.ts` (production build, Chromium, strict CSP guard) | 5/5 passed (desktop storefront + PDP photographic bag drop with `naturalWidth > 0` and 0 WCAG 2.1/2.2 A/AA axe violations; rapid double-tap during fly-out + grouped bundle drop; `CartPanel` layering above active bag via `elementFromPoint`, exclusions for `CartPanel`/`/cart` steppers and `Buy now`; 390 px mobile 0 px overflow, soft client `<Link>` navigation cleanup, and mobile PDP `[data-sticky-bottom]` lift; `prefers-reduced-motion: reduce` confirmation pill) |
| `npx playwright test tests/e2e/csp.spec.ts tests/e2e/marketplace-homepage.spec.ts` | 20/20 passed (6/6 strict CSP checks, 14/14 homepage regression checks including portaled `CartPanel` and `CategoriesMenu`) |

**Review.** A fresh whole-branch senior review (`627eb45..8b0b55a`) surfaced 2 critical findings (`.itemMask` `clip-path` clipping viewport flight outside the bag box, and `CartPanel`/`CategoriesMenu` trapped in `StickyHeader`'s `z-index: 30` stacking context), 5 important findings (async decode navigation race, pre-entrance `bagRect` measurement, `Gifts.tsx` partial out-of-stock filtering, `Braids` hidden image + shade photo, and e2e gaps), and 1 re-graded important finding (`computeBagExitKeyframes` accounting for `.bagAnchor`'s `50% 85%` transform-origin). All 8 were fixed with RED→GREEN regression tests in `2d2b3d1`.

**Not run, and why:** the rest of the full Playwright and integration suites (GitHub Actions runs them all on the pull request; no server, database, or API module was modified); real Android and iPhone physical-device feel check and manual screen-reader check (founder/device checkpoint before or after merge).

## Phase 2 Milestone 4 returns fixes deployed — 26 December 2026

[PR #122](https://github.com/Joshuahobby/BeautyBOX/pull/122) was merged to `main` as `627eb458d0e29371cff05989bce30031fa0c58d6` on the founder's yes of 26 December 2026. The merged files are the same as at the branch head `3917404f386db6328bb915b05cdc98d510b82ad0`. The steps of the [runbook](DEPLOYMENT.md#phase-2-milestone-4-returns-fixes-26-december-2026) were followed in order.

**CI on `3917404`** (GitHub Actions run `51875408784`): 113 unit files and 1,792 tests passed; 95 integration files passed and 2 were skipped, with 1,685 tests passed and 8 skipped; 395 browser tests passed and 13 were skipped. `Vercel` and `Vercel Preview Comments` also passed.

**Hosted migration, 26 December 2026.** Run from a checkout of `3917404`. Both hosts served `1f98c69` until the merge.

| Step on hosted `PRODUCTION` | Result |
| --- | --- |
| The runbook's checks before the apply | No such table yet; the runtime role exists; BeautyBOX owes no direct refund (0, RWF 0) |
| Read-only plan | `30 applied; 1 pending: 20261230000000_phase2_m4_direct_refunds` |
| Apply, 12:05 UTC | Applied at the first attempt |
| `beautybox_runtime` on the new table | `SELECT` and `INSERT`; no `UPDATE`, `DELETE` or `TRUNCATE` |
| Triggers on the new table | `2` |
| Read-only plan again | `31 applied; 0 pending` |
| Home page, shop, cart and checkout on both hosts, still the old build | `200` |

**Live read-only checks** on `https://beautyboxmarket.com` and `https://staging.beautyboxmarket.com`, from 12:07 UTC. Both gave the same results:

| Check | Result |
| --- | --- |
| `GET /` | `200`, `X-Beautybox-Revision: 627eb458d0e29371cff05989bce30031fa0c58d6`; no sign-in link on `beautyboxmarket.com` |
| `/shop`, `/cart`, `/checkout`, `/help/privacy`, `/order-access`, `/sell`, `/vendor/sign-in`, `/staff/sign-in`, `GET /api/v1/catalog/products` | `200` |
| `/staff`, `/staff/returns`, `/staff/reviews` and `/staff/finance` without a staff session | `307` to the staff sign-in |
| `/login` and `/account` in Chromium at 390 px; `GET /api/v1/account/session` and `/account/orders` | `404`, accounts stay off |
| `/orders` in Chromium | Goes to `/order-access` |
| `/` and `/shop` in Chromium at 390 px | Load without a script error |
| The newest settings version, read from the database | Version 15: accounts, return requests and reviews are all off |
| Vercel runtime errors, last hour | None |

**Not run, and why:** signed-in staff and seller screens on the live site, so the new Finance form was not opened there (no staff session was used); a direct payment on hosted data (nothing is owed); real phones and a screen reader; a live purchase. CI on the merge commit (run `51945261542`) was still running when this was written; it tests the same files as the run above.

## Phase 2 Milestone 4: returns fixes — 26 December 2026

Branch `t3/phase2-m4-returns-fixes` (DR-208, CC-59). Everything below ran on the code of `a3b906a`, on the founder's Windows computer with Node 22 and local PostgreSQL 16, with synthetic data and the simulated payment provider. It was released later that day (above).

| Check | Result |
| --- | --- |
| `npm run verify` (tokens, contract v1.2.23, images, types, ESLint, unit tests) | Passed; 113 unit files, 1,792 tests |
| All integration tests, in four parallel parts, each on its own database | 95 files passed and 2 skipped; 1,685 tests passed and 8 skipped |
| `npx playwright test phase2-m4b phase2-m4a phase2-m3a-returns orders-staff staff-overview-mobile staff-dashboard-reference detail-audit phase2-m3b2` | 159 passed |
| `prisma migrate deploy` on the local development and test databases | `20261230000000_phase2_m4_direct_refunds` applied on both |

**New tests.** The payout hold with several orders waiting, compared with a calculation of every possible outcome; the staff page after the last request; the missing e-mail address; a refused goodwill refund; a direct payment recorded once, for the whole amount, by Finance or an administrator only, and never changed; an account that cannot be deleted while a direct refund is unpaid; and in the browser, a direct payment from the staff screens to the shopper's order page.

**Review.** An independent review by a separate Claude agent found no critical fault, one important one and six small ones. All are fixed. The important one: an account could be deleted while BeautyBOX still owed the shopper money.

**DR-037, the live build on the new schema.** The application code of `50b2abd`, with a Prisma client made from its own schema, ran on a database that already had the new migration:

| Check | Result |
| --- | --- |
| Integration tests of `50b2abd`: all of M4b, M4a and M3a, and refunds and order access, the pawaPay flow, payments, the staff overview, the orders queue, launch and checkout | 29 files, 670 tests passed |

Both hosts have served `1f98c69` ([PR #121](https://github.com/Joshuahobby/BeautyBOX/pull/121), merged on 26 December 2026) since 00:16 UTC. It adds only documents and one test to `50b2abd`, so the result holds for it.

**Not run, and why:** the other browser tests, which GitHub Actions runs on the pull request; the live build's other integration tests on the new schema, because the migration only adds a table that build does not know; the hosted database, which waits for the founder; pawaPay sandbox and storage tests that need keys (the skipped ones); real phones and a screen reader.

## Reviews after a change-of-mind return (DR-207) — 26 December 2026

The founder decided that a review keeps counting when the buyer later returns the item as a change of mind. The application already does this, so only a test was added, on branch `t3/phase2-m4-release-docs` on top of `b35e66a`, whose application code is that of `50b2abd`.

| Check | Result |
| --- | --- |
| `npx vitest run --project integration tests/integration/phase2-m4b-reviews.test.ts` (local PostgreSQL 16) | 32 passed, 1 of them new |
| The new test with the rating changed on purpose to leave out returned items | Fails, as it should; the change was undone |
| `npx tsc --noEmit`, and ESLint on the changed test | Passed |
| `npx vitest run --project unit` | 113 files, 1,788 tests passed |

**Not run locally, and why:** the other integration tests and the browser tests, because no application code changed. GitHub Actions runs them all on the pull request.

## Phase 2 Milestone 4 approved texts deployed — 25 December 2026

[PR #120](https://github.com/Joshuahobby/BeautyBOX/pull/120) was merged to `main` as `50b2abdff3455555daa4a750764f4906886596a8` on the founder's yes of 25 December 2026. The merged files are the same as at the branch head `0b7871a47cf125e848f98448c0249f4b6f2a13f7`. PR #119 (documents only) is part of it and shows as merged. The steps of the [runbook](DEPLOYMENT.md#phase-2-milestone-4-keeping-periods-25-december-2026) were followed in order.

**CI on `0b7871a`** (GitHub Actions run `51810484946`): 113 unit files and 1,788 tests passed; 94 integration files passed and 2 were skipped, with 1,672 tests passed and 8 skipped; 394 browser tests passed and 13 were skipped. `Vercel` and `Vercel Preview Comments` also passed.

**Hosted migration, 25 December 2026.** Run from a checkout of `0b7871a`. Both hosts served `caa1a01` until the merge, the build that passed the DR-037 check.

| Step on hosted `PRODUCTION` | Result |
| --- | --- |
| The runbook's checks before the apply | `0`, `1`, `0`, `0`, as expected: no return request and no review report yet |
| Read-only plan | `29 applied; 1 pending: 20261229000000_phase2_m4_retention` |
| Apply, 21:44 UTC | Applied at the first attempt |
| The two indexes | `2`, both valid |
| `beautybox_runtime` | `DELETE` on `review_reports` only, of the five tables; no `TRUNCATE` on it |
| Read-only plan again | `30 applied; 0 pending` |
| Home page, shop and product list on both hosts, still the old build | `200` |

**Live read-only checks** on `https://beautyboxmarket.com` and `https://staging.beautyboxmarket.com`, from 21:46 UTC. Both gave the same results:

| Check | Result |
| --- | --- |
| `GET /` | `200`, `X-Beautybox-Revision: 50b2abdff3455555daa4a750764f4906886596a8`; no sign-in link |
| Homepage, "Can I return something?", opened in Chromium at 390 px | "within seven days of delivery: 7 times 24 hours from the moment the delivery is confirmed"; no browser error |
| Homepage, "Do I need an account?", opened the same way | The answer for guests only, because accounts are off |
| `/help/delivery-returns` | Says "7 times 24 hours" |
| `/help/privacy` | The text of 13 December 2026, without sections on accounts, return requests or reviews |
| `/shop`, `/cart`, `/checkout`, `/order-access`, `/sell`, `/vendor/sign-in`, `/staff/sign-in`, a product page, a shop page, `GET /api/v1/catalog/products` | `200` |
| `GET` the reviews of a product and of a shop; return requests and reviews of an order that does not exist; the staff lists of both | `404`, both switches stay off |
| `/staff/returns` and `/staff/reviews` without a staff session | `307` to the staff sign-in |
| `/login` and `/account` as a browser opens them; `GET /api/v1/account/session` and `/account/orders` | `404`, accounts stay off |
| Vercel runtime errors, last hour | None |

**Not run, and why:** the two clean-ups on hosted data (there is nothing to clean yet); signed-in staff and seller screens on the live site (no staff or seller session was used); a live purchase. CI on the merge commit (run `51852493500`) finished later and passed.

## Phase 2 Milestone 4: approved texts and keeping periods — 25 December 2026

Source: branch `t3/phase2-m4-approved-texts`, cut from `1ae43cc` (the code of the live build `caa1a01` with later documents). DR-206; one migration, `20261229000000_phase2_m4_retention`; no API change. Local, synthetic data only, Windows, PostgreSQL 16, Node 22.23.1.

| Check | Source | Result |
| --- | --- | --- |
| `npm run verify` | the commit that adds this entry | 113 files, 1,788 unit tests passed; tokens, contract, images, types and lint pass |
| Full integration suite, in four parts at the same time, each with its own database | `f1a0655` | 1,670 passed, 8 skipped, 0 failed |
| Return and review integration files again, after the review fix | `7e41f43` | 86 passed |
| Browser tests of the files that touch the changed texts and screens (returns, reviews, accounts, homepage, shop information, layout, Neza, CSP, not found, readiness) | `7e41f43` | 175 passed, 0 failed |
| The approved policies | `f1a0655` | Only the sentence about the seven days differs from the text of 13 December 2026: putting the old sentence back gives the old SHA-256 |

**What the new tests prove:** the words of a declined, a cancelled and a completed request are still there one second before 12 months and gone one second after, and nothing else in the row changes; words of an open request stay however old it is; a handled report goes after 90 days and an open one stays; a report of a review its writer removed goes 90 days after the removal; both clean-ups run in the job runner's housekeeping; a report leaves its reason and the visitor's code in no audit event, idempotency record or log; the privacy sections stay after a switch went off and are not there before its first use. Before the migration was applied, the tests of the report clean-up failed for the missing privilege, as they should.

**DR-037, the live build on the new schema.** The integration files of M4b, account identity and the launch list from `caa1a01` ran with that build's own code against a database with the new migration: 155 of 156 passed. The one failure is expected: a test of that build asserts that the runtime role has no `DELETE` on `review_reports`, which is what the migration adds. The build itself never deletes a report, so 0 runtime incompatibilities. Not run: the live build's browser tests on the new schema (two indexes and one privilege change nothing it shows).

**Review.** A second agent reviewed the change. It found that a copy of a report's reason and of the visitor's code would have stayed in the audit log and the idempotency records after the deletion; fixed in `7e41f43` before any report existed. Its smaller findings are fixed too.

**CI on the documents of [PR #119](https://github.com/Joshuahobby/BeautyBOX/pull/119)** (`1ae43cc`, run `51796935967`): 1 browser test failed, 391 passed, 13 skipped, 2 did not run. The failing test (`phase2-m4b-returns.spec.ts`, "off, nothing of it shows") counted a browser console message as a fault. When staff finish the last open request while return requests are off, the page reads itself again and is, by design, not found; Next.js then sometimes also reports that answer as an error it recovered from (React error 441). Reproduced locally in 3 of 12 repeats, each time with the right "not found" screen and no server error. The test now checks that screen and accepts only that message: 12 of 12 repeats passed. That pull request was not run again; its commit is part of this branch.

**Not run, and why:** the full browser suite locally (CI runs it on the pull request); real phones and 200% zoom by hand on a device (founder, before a switch goes on); the clean-ups on hosted data (there are no return requests and no reports yet).

## Phase 2 Milestone 4b deployed — 25 December 2026

[PR #118](https://github.com/Joshuahobby/BeautyBOX/pull/118) was merged to `main` as `caa1a018cd5cc0041048840667eaedfc2a0f1dcf`. The merged files are the same as at the branch head `b3473b35cd64c1fbbf2f9fc4a61d108134a2d349`. The steps of the [runbook](DEPLOYMENT.md#phase-2-milestone-4b-return-requests-and-verified-reviews-25-december-2026) were followed in order.

**CI on `b3473b3`** (GitHub Actions run `51787786372`): 113 unit files and 1,787 tests passed; 94 integration files passed and 2 were skipped, with 1,665 tests passed and 8 skipped; 394 browser tests passed and 13 were skipped. `Vercel` and `Vercel Preview Comments` also passed. The run before it on `27ab5a2` had failed on two browser tests; the entry below says why.

**Hosted migration, 25 December 2026.** Run from a checkout of `b3473b3`. Both hosts served `3b1319f` until the merge, the build that passed the DR-037 check.

| Step on hosted `PRODUCTION` | Result |
| --- | --- |
| Read-only plan | `28 applied; 1 pending: 20261228000000_phase2_m4b_returns_reviews` |
| The runbook's checks before the apply | `0`, `0`, `1`, as required; no payout had been made before M4b (`0`) |
| Apply, 13:58 UTC | Applied at the first attempt; the whole command took 5 seconds |
| Settings columns | Both `boolean`, not null, default `false`; no settings version has either switch on, checked again after the merge |
| Other new columns, new tables, guard triggers, unique indexes | 4, 5, 3 and 3, as required |
| `beautybox_runtime` | `SELECT`, `INSERT`, `UPDATE` on all five tables; no `DELETE`, no `TRUNCATE` |
| Read-only plan again | `29 applied; 0 pending` |
| Home page, shop, cart and product list on both hosts, still the old build | `200` |

**Live read-only checks** on `https://beautyboxmarket.com` and `https://staging.beautyboxmarket.com`, from 14:03 UTC. Both gave the same results:

| Check | Result |
| --- | --- |
| `GET /` | `200`, `X-Beautybox-Revision: caa1a018cd5cc0041048840667eaedfc2a0f1dcf`; no sign-in link |
| `/shop`, `/cart`, `/checkout`, `/order-access`, `/sell`, `/vendor/sign-in`, `/staff/sign-in`, a product page, a shop page, `GET /api/v1/catalog/products` | `200`; the product page shows nothing about reviews |
| `GET` the reviews of a product and of a shop | `404` |
| `GET` return requests and reviews of an order that does not exist, and the staff lists of both | `404` |
| `/staff/returns` and `/staff/reviews` without a staff session | `307` to the staff sign-in |
| `/login` and `/account` as a browser opens them; `GET /api/v1/account/session` and `/account/orders` | `404`, accounts stay off |
| `/orders` as a browser opens it | `307` to `/order-access` |
| `GET /api/v1/vendor/statements` and `/vendor/money` | `401` without a seller session |
| `/help/privacy` | The text of 13 December 2026, without the account section |
| Vercel runtime errors, last 2 hours | None |

**Not run, and why:** signed-in staff and seller screens on the live site, so Staff → Returns, Staff → Reviews and the two new boxes in Staff → Settings were not opened there (no staff or seller session was used); the switches were read from the database; a live purchase.

## Phase 2 Milestone 4b: return requests and verified reviews — 25 December 2026

Source: branch `t3/phase2-m4b`, cut from `origin/main` at `3b1319f1f05408728b5290fc61d1eef3c95c4c30`. Code head of the runs below: `27ab5a28b7d79ecff97ab6cdd3bce4063260629e`; commits after it change documents and three browser-test files only. All runs were local on Windows with Node 22.23.1 and PostgreSQL 16, with synthetic data and simulated providers. **Nothing is merged or deployed, and `20261228000000_phase2_m4b_returns_reviews` has not been applied to any hosted database.**

| Check, all on that commit | Result |
| --- | --- |
| `npm run verify` (tokens, contract, images, types, lint, unit) | Passed: 113 files, 1787 tests |
| Test database rebuilt from the first migration to the last (29) | Passed |
| Full integration suite, in four groups at the same time on databases of their own | Passed: 1665 tests, 8 skipped |
| Full browser suite (`playwright test`, one worker, production build) | Passed: 394 tests, 13 skipped, 55.5 minutes |
| Distance-band and quote-isolation browser configurations | Passed: 24 and 1 tests |
| Contract `1.2.21` compared with `1.2.22` | Paths 156 to 168, operations 184 to 199, schemas 203 to 220; nothing removed |
| The runbook's read-only SQL checks, on the migrated local database | The values after the apply are as written in the runbook |

**About the integration groups.** As for M4a, two tests that read source files by a relative path fail in the groups' own folders (`phase2-m4a-identity`, `phase2-m2b-google-identity`). Both files were run again from the repository root on the same commit and passed completely. The count above takes them as passed.

**Two tests corrected after the first CI run.** CI run 51775245879 on this code head passed everything up to the browser step, where 392 tests passed, 13 were skipped and 2 failed. Both were races in the tests, read from their traces: `phase2-m4a-account-edges.spec.ts` ended a sign-in before the page's own first question about it was answered, so the page rightly left; `shopper-pwa.spec.ts` opened the cart just as the offline page loaded itself again. The tests now wait for those moments, in those two files and in one similar place of `phase2-m4a-accounts.spec.ts`. The shop's code did not change. The changed tests were repeated locally on a production build, six times each: 54 of 54 passed (nine cases).

**Payout holds.** A reviewer ran 42,000 simulated histories of orders, returns, payouts and open requests against the hold: it never held back too little.

**Reviews.** Every task was reviewed by fresh Claude reviewers who had not written the code. Two final reviews of the whole branch found nothing Critical and nothing that would harm the live shop with both switches off. One fix wave followed and was approved by a scoped re-review. The two M4a findings that had to be fixed before accounts open are fixed here: the message that typed delivery details were cleared shows only when they were, and the page is hidden as soon as a sign-out is confirmed.

**Not run, and why:**

- **The hosted migration, and its SQL checks on the hosted database.** They come after CI ([runbook](DEPLOYMENT.md#phase-2-milestone-4b-return-requests-and-verified-reviews-25-december-2026)).
- **Real e-mail and real refunds.** Simulated.
- **Physical phones, a real screen reader and 3G.** Conditions for switching returns or reviews on.
- **A review by a second model family.** Antigravity's quota is used up until about 28 December 2026.
- **`pawapay-sandbox.test.ts` and `storage-supabase.test.ts`.** They need live sandbox and storage credentials.
- **The skipped browser tests** need the settings of the two other browser configurations in the table, and ran there.

## DR-037 live 3b1319f on M4b compatibility check — 25 December 2026

A separate agent ran this check (M4b Task 8B). It is recorded from its report; the author of this entry did not repeat it. Question: does the build that is live keep working once `20261228000000_phase2_m4b_returns_reviews` is applied, before M4b is merged? **Result: yes.** Local only, synthetic data, simulated payments. Live build: `3b1319f`, which differs from the M4a merge `c5cbb97` only in documentation, with its own installation, database client and production build.

- **The live build on the migrated database: 11 of 11 of its own browser tests.** An order placed and paid; a product and a shop viewed; a return recorded (`return_request_id` stays empty); an order from two shops delivered, its payout reserved, approved and recorded as paid; settings saved; a shopper signed in, saved an order and kept a favourite.
- **Then the M4b build on the same database: 2 of 2.** With the switches off, the staff pages answer, and the return and payout written by the live build show. The guest of the live build still opens the order, asks for a return once the switch is on, and staff approve it.
- **Then back to the live build with that request open, as after a rollback: 1 of 1.** The shopper's order and the staff pages answer.

**Observed:** a settings save on the live build sets both new switches back to `false`. The live build does not show open requests and does not hold back their earnings. Both are in the runbook.

**Not run, and why:** the hosted database, the live site and real providers (out of scope); the apply under web traffic; the rest of the old build's tests (a targeted check on a shared computer).

## Phase 2 Milestone 4a deployed — 24 December 2026

Source: `main` at `c5cbb97edc606e328a2f1dccb02f38ea83ba1945`, the merge commit of [PR #116](https://github.com/Joshuahobby/BeautyBOX/pull/116) (head `7ef7e828044b3139bcecc8b3a1e2aaaefacfa91d`).

**CI on `7ef7e82`** (GitHub Actions run `51680371562`, 52 minutes): 104 unit files and 1,577 tests passed; 91 integration files passed and 2 were skipped, with 1,561 tests passed and 8 skipped; 364 browser tests passed and 13 were skipped. `Vercel` and `Vercel Preview Comments` also passed.

**Hosted migration, 24 December 2026.** Run from a checkout of `7ef7e82`. Both hosts served `5371e00` until the merge, the build that passed the DR-037 check.

| Step on hosted `PRODUCTION` | Result |
| --- | --- |
| Read-only plan | `27 applied; 1 pending: 20261225000000_phase2_m4a_accounts` |
| The runbook's checks before the apply | `0`, `0`, `1`, as required |
| Apply, 23:39 UTC | Applied at the first attempt; the whole command took 6 seconds |
| Settings column | `boolean`, not null, default `false`; no settings version has accounts on |
| New tables | 7, with the owner of the rest of the schema; both unique indexes present |
| `beautybox_runtime` | `SELECT`, `INSERT`, `UPDATE` on all seven; `DELETE` only on sessions, codes, addresses and favourites; no `TRUNCATE` |
| Read-only plan again | `28 applied; 0 pending` |
| Home page and product list on both hosts, still the old build | `200` |

**Live read-only checks** on `https://beautyboxmarket.com` and `https://staging.beautyboxmarket.com`, 23:41 to 23:45 UTC. Both gave the same results:

| Check | Result |
| --- | --- |
| `GET /` | `200`, `X-Beautybox-Revision: c5cbb97edc606e328a2f1dccb02f38ea83ba1945`; no sign-in link |
| `/shop`, `/cart`, `/checkout`, `/order-access`, `/sell`, `/vendor/sign-in`, `GET /api/v1/catalog/products` | `200` |
| `/login` and `/account` as a browser opens them | `404` |
| `/orders` as a browser opens it | `307` to `/order-access` |
| `GET /api/v1/account/session` and `/account/orders` | `404` |
| `GET /api/v1/vendor/statements` and `/vendor/money` | `401` without a seller session |
| `/help/privacy` | The text of 13 December 2026, without the account section |
| Vercel runtime errors, last 2 hours | None |

A plain request that does not say it wants a page (for example `curl` without headers) gets `200` with an empty "not found" page and `noindex` for `/login` and `/account`, as for other missing pages (DR-159).

**Not run, and why:** signed-in seller and staff screens on the live site, so the statements were not opened there with real figures (no seller or staff session was used); the switch was read from the database, not from Staff → Settings; a live purchase.

## Phase 2 Milestone 4a: shopper accounts and seller statements — 24 December 2026

The last full run ended on 25 December 2026. Source: branch `t3/phase2-m4`, cut from `origin/main` at `5371e001a36b06d7e79e1634b6ab165cd1c60c98`. Code head of the runs below: `39e0269dca3677c4e693f211249b793b1332d560`. Commits after it change documents and three waiting times in one browser test, which now use the usual 30 seconds; CI runs them. All runs were local on Windows with Node 22.23.1 and PostgreSQL 16, with synthetic data and simulated providers. **Nothing is merged or deployed, and `20261225000000_phase2_m4a_accounts` has not been applied to any hosted database.**

| Check, all on that commit | Result |
| --- | --- |
| `npm run verify` (tokens, contract, images, types, lint, unit) | Passed: 104 files, 1,577 tests |
| Test database rebuilt from the first migration to the last (28) | Passed |
| Full integration suite, in four groups at the same time on databases of their own | Passed: 1,561 tests, 8 skipped |
| Full browser suite (`playwright test`, one worker, production build) | Passed: 364 tests, 13 skipped, 50.5 minutes |
| Distance-band and quote-isolation browser configurations | Passed: 24 and 1 tests |
| Contract `1.2.20` compared with `1.2.21` | Paths 137 to 156, operations 159 to 184, schemas 181 to 203; nothing removed |

**About the integration groups.** Two tests read source files by a relative path, and each group ran in a folder of its own, so these two failed there: "answers 404 on every account route while shopperAccountsEnabled is off" (`phase2-m4a-identity`) and "checks every seller route that needs a signed-in seller" (`phase2-m2b-google-identity`). Both files were run again from the repository root on the same commit and passed completely, 42 of 42 and 32 of 32. The count above takes them as passed.

**Reviews.** Every task was reviewed by fresh Claude reviewers who had not written the code (the founder's choice of 24 December 2026, because the second model's quota was used up). Two final reviews of the whole branch found nothing Critical and no code to change before the merge with accounts off; one fix wave followed and was approved. **Two of its findings must be fixed before accounts go on** and are part of M4b: the message "Delivery details typed at checkout were cleared" can appear when nothing was cleared, and a page of the previous shopper can stay visible for up to 3 seconds while order alerts are being stopped.

**Not run, and why:**

- **The hosted migration, and its SQL checks on the hosted database.** They come after CI ([runbook](DEPLOYMENT.md#phase-2-milestone-4a-shopper-accounts-and-seller-statements-24-december-2026)).
- **Real e-mail, a real Cloudflare Turnstile check and real Google sign-in.** Simulated. The first two are conditions for opening accounts, the third for Google.
- **Physical phones and screen readers,** 200% zoom of the account screens, and 3G. Conditions for opening accounts.
- **`pawapay-sandbox.test.ts` and `storage-supabase.test.ts`.** They need live sandbox and storage credentials.
- **The skipped browser tests** need the settings of the two other browser configurations in the table, and ran there.

## DR-037 live 5371e00 on M4a compatibility check — 24 December 2026

A separate agent ran this check (M4a Task 5B). It is recorded from its report; the author of this entry did not repeat it. Question: does the build that is live on 24 December 2026 keep working once `20261225000000_phase2_m4a_accounts` is applied, before M4a is merged? **Result: yes.** Local only, synthetic data, Node 22.23.1 and PostgreSQL 16.16. Live build: `5371e001a36b06d7e79e1634b6ab165cd1c60c98`, which differs from the M3c merge `ade5391` only in five documentation files. Migration from `e2a91f3`; it is unchanged at `ca3549d`.

- **The migration.** Applied by the real `scripts/ops/hosted-migrate.ts`, with a test-only preload that pointed it at the local database. `27 applied; 1 pending`, then `28 applied; 0 pending`. It took 139 ms on the demo seed, and 76 ms on a database written by the live build while its server ran. A comparison of the whole schema before and after found 120 lines added and none removed or changed, and every existing row was identical.
- **A held lock.** With another session writing to `orders`, it stopped with `55P03`, exit code 1, and left nothing behind.
- **The old build across the apply, without a restart:** 1 of 1 passed. A checkout left open before the apply was paid after it; earlier orders and private links still opened; a support reissue closed the old link; an order went through to delivery; a settings page loaded before the apply still saved; three seller pages and a job run worked.
- **Browser suites of `5371e00` on the migrated database:** 75 of 75 (`purchase` 7, `orders-staff` 31, `vendor-shell` 10, `phase2-m1-onboarding` 18, `phase2-m3b2-marketplace` 9).
- **Integration suites of `5371e00` on their own migrated database:** 18 of 18 files, 306 of 306 tests, none skipped.

**Observed:** a settings save on the old build sets `shopper_accounts_enabled` back to `false`.

**Not run, and why:** the hosted database, the live site and real providers (out of scope); real Supabase staff and seller sign-in (test identities were used); the other 67 integration files and 34 browser spec files of the old build, and its unit tests (a targeted check on a shared computer); the apply under concurrent web traffic.

## Phase 2 Milestone 3c deployed — 23 December 2026

Source: `main` at `ade53914965961767955034a2c9eda25dc8ee52e`, the merge commit of [PR #114](https://github.com/Joshuahobby/BeautyBOX/pull/114) (head `d28feb761600cb620bc1488fd3d45b3e18ec34a1`), merged on 23 December 2026 at 22:10 UTC.

**CI on `d28feb7`** (GitHub Actions run `51433368868`), the first full run of both suites on M3c: 96 unit files and 1,476 tests passed; 83 integration files passed and 2 were skipped, with 1,352 tests passed and 8 skipped (6 pawaPay sandbox, 2 Supabase storage); 291 browser tests passed and 13 were skipped. `Vercel` and `Vercel Preview Comments` also passed.

**Hosted migration.** `_prisma_migrations` records `20261224000000_phase2_m3c_neza_2` as finished on 23 December 2026 at 22:06:21 UTC in one step, not rolled back. Both hosts served `08f3c21` until the merge, the build whose code passed the DR-037 check. The author of this entry did not apply it: it was already applied when this session read the database. **No completed run of the runbook's pre-apply SQL check is on record**; the last recorded attempt was cancelled without output. An earlier read-only plan reported `26 applied; 1 pending`. These read-only checks were run after the apply and before the merge:

| Check on hosted `PRODUCTION` | Result |
| --- | --- |
| `npm run hosted:migrate -- --legacy-prod-staging-file` (no `--apply`) | `27 applied; 0 pending`; every applied checksum matches the branch |
| `settings_versions.neza_marketplace_enabled` | `boolean`, not null, default `false` |
| Current settings: Neza's marketplace switch, `marketplace_enabled` | `false`, `false`; no settings version has Neza's switch on |
| `neza_knowledge_entries` | same owner as the schema, 0 rows, both indexes present with the expected columns |
| `NezaKnowledgeStatus` | `DRAFT`, `PUBLISHED`, `ARCHIVED` |
| `beautybox_runtime` on the new table | `SELECT`, `INSERT`, `UPDATE` granted; `DELETE`, `TRUNCATE` not granted |
| `neza_daily_counters_event_check` | validated, 14 events, the four new ones among them |

**Live read-only checks** on `https://beautyboxmarket.com` and `https://staging.beautyboxmarket.com` at 22:15 UTC:

| Check | Result on both hosts |
| --- | --- |
| `GET /` | `200`, `X-Beautybox-Revision: ade53914965961767955034a2c9eda25dc8ee52e` |
| `GET /shops` | `200` |
| `GET /shops/nonexistent-shop-check` (document request) | `404` |
| `GET /api/v1/shops` | `200`; the body, read on `beautyboxmarket.com`, lists only the first-party seller |
| `GET /api/v1/staff/neza-knowledge` and `/counters` (new in M3c) | `401` without a staff session |
| `GET /staff/neza-knowledge` | redirects to `/staff/sign-in` |
| `GET /api/v1/vendor/money` | `401` |

The first-party seller is still named "BeautyBOX (demo seller record)"; rename it before opening `marketplaceEnabled`.

**Not run, and why:** a live Neza conversation (it would use the hosted AI service and its allowance); signed-in staff screens on the live site (no staff session was used, so the two switches were read from the database, not from Staff → Settings); the native French review; and the Spec §10 physical device checks.

## Phase 2 Milestone 3c (Neza 2.0 Mall Concierge & Injection Hardening) — 23 December 2026

Source: branch `t3/phase2-m3c`, cut from `origin/main` at `08f3c2177d13c19a3a74005e9d7fc02c50fa9382` (the documentation merge of PR #113 on top of the live M3b-2 build `25fc557001c391b899365ffd7f28f2d9f998afa8`). Plan: `8354019e8dc0953864c7713b575333210131cf9a` (`docs/superpowers/plans/2026-12-23-phase2-m3c-neza-2.md`). Code head: `2cd07f80ceee6bcbf39a9e62325cc58eb706df2a`, 10 commits ahead of `origin/main`. All runs were local on Windows with Node 22 and local PostgreSQL 16, using synthetic data and simulated providers only. **Nothing is merged or deployed. Migration `20261224000000_phase2_m3c_neza_2` has not been applied to hosted `PRODUCTION`, and no hosted database, pawaPay endpoint, SMS gateway, real e-mail service or hosted AI service was touched.**

**Who ran what.** The wave results in the first table were run by the M3c build session and are **recorded here as its controller reported them; the author of this entry did not repeat them.** The second table lists what the author of this entry ran on 23 December 2026.

Waves, commits and independent cross-model reviews (`gemini-4-neon`, `high`, read-only), as reported:

| Wave | Commits | Review | Verification as reported |
| --- | --- | --- | --- |
| **A — Task 1:** schema, migration `20261224000000_phase2_m3c_neza_2`, knowledge admin API, `nezaMarketplaceEnabled`, additive chat card schemas, CC-56 (`v1.2.20`) | `f1ed90544b956b3e915070231e20b4e966f2c108`, fixes `9b12b11e1e765b8fde2b1a9295718076f69984e6` | First review `REQUEST_CHANGES`: 0 Critical, 3 Important, 5 Minor (explicit keyset pagination, `ORDER_REFERENCE` and `CREDENTIAL` false positives, `label` at most 300 characters, SQL `btrim`, CRLF normalization, regression tests). Fix commit re-reviewed **`APPROVE`**: 0 Critical, 0 Important, 0 Minor | On `9b12b11`, Postgres port `54391`: `npm run verify` exit 0 (`94` unit files, `1,395` tests); 5 targeted integration files, `89` tests passed (`phase2-m3c-schema-knowledge.test.ts` grew from 27 to 37 tests); `npm run contract:check` exit 0. On `f1ed905`: 10 neighbouring integration suites, `250` tests passed |
| **B — Task 2:** Neza 2.0 engine, mall concierge tools and adversarial hardening | `fb0a458c5d7ff867093c0ff08230d1f41bc5f458`, fixes `b0675cb5499ec01772260beef6094a74e19bd23b` | First review `REQUEST_CHANGES`: 0 Critical, 3 Important, 4 Minor (bare web addresses with subdomains; a money-only `currencyNumbers()` check that keeps counts and dates apart from RWF prices; in `checkCrossShopAttribution()`, the first-party name "BeautyBOX" and longest-name-first matching of overlapping shop names). Fix commit re-reviewed **`APPROVE`**: 0 Critical, 0 Important, 2 non-blocking Minor notes (how the `RANGE` word connector binds; ranges written with the currency after the amounts) | On `b0675cb`, Postgres port `54392`: `npm run verify` exit 0 (`95` unit files, `1,445` tests, including `50` adversarial tests in `phase2-m3c-neza-adversarial.test.ts`); 5 integration files, `97` tests passed, including `19` in `phase2-m3c-neza.test.ts`. On `fb0a458`: 6 Neza integration files, `109` tests passed |
| **B — Task 3:** chat cards, `/staff/neza-knowledge`, the Settings switch, staff sidebar link and icon, shopper app `/shops` cache | `7bc6f3eceb8d0a533793b5f6e3b62cdaf7e1baca`, fixes `53532a07f2d07c4134941fdd6ca521084b0b3f18` | First review `REQUEST_CHANGES`: 0 Critical, 2 Important, 5 Minor (a shop and a product with the same slug colliding in the saved-page store, fixed by the `shop:` prefix; the missing desktop sidebar link and icon in `StaffClient.tsx`; a test with `pwaBrowse = false`; guard order in `formatNezaKigaliDateTime`; guards for corrupted `sessionStorage`; `.pill` wrapping at 200% zoom). Fix commit re-reviewed **`APPROVE`**: 0 Critical, 0 Important, 2 non-blocking Minor notes | On `53532a0`, static and unit checks only: `npm run verify` exit 0 (`95` unit files, `1,426` tests); `npx next build --experimental-build-mode compile` exit 0; a headless Chromium check of the pill's reflow passed (`0px` overflow with 200% text at 320px) |
| **B merged** | `8260f122dcf1eb10202762c485150f790865e12e` | — | `npm run db:generate` and `npm run verify` exit 0 (`96/96` unit files, `1,476/1,476` tests) |
| **C — Task 4A:** browser tests `tests/e2e/phase2-m3c-neza2.spec.ts` | `12219d737bac527647ea0525125ead79e3b6fda2`, fixes `2cd07f80ceee6bcbf39a9e62325cc58eb706df2a` | First review `REQUEST_CHANGES`: 0 Critical, 4 Important, 5 Minor (an unawaited counter-range fetch racing the axe scan; a race creating IndexedDB version 1; `afterAll` error isolation and an `ALL_OFF` baseline; `awayFromKigaliMidnight()` widened to 23:54–00:02). Fix commit re-reviewed **`APPROVE`**: 0 Critical, 0 Important, 2 non-blocking Minor notes | On `12219d7`: `39/39` browser tests passed (`phase2-m3c-neza2` 12, `neza` 6, `shopper-pwa` 15, `csp` 6). On `2cd07f8`, Postgres port `54395`, `E2E_PORT=3195`: `npm run verify` exit 0 (`96` unit files, `1,476/1,476` tests); `npm run test:e2e -- tests/e2e/phase2-m3c-neza2.spec.ts tests/e2e/neza.spec.ts` exit 0, `18/18` passed in 2.4 minutes (12 M3c and 6 `neza`) |
| **C — Task 4B:** DR-037 check of the live build | — | — | Passed: see [the next section](#dr-037-live-25fc557-on-m3c-compatibility-check--23-december-2026) |

What the M3c suites cover: `tests/unit/phase2-m3c-neza-adversarial.test.ts` and `tests/integration/phase2-m3c-neza.test.ts` are the Neza 2.0 adversarial suite, in English and French: indirect prompt injection through shop-written text, a price said next to the wrong shop, and the privacy of the assistant's history. `tests/integration/phase2-m3c-schema-knowledge.test.ts` covers the migration, the runtime role's privileges, the database checks, role refusals, the entry lifecycle, replays, conflicts, the plain-words refusals, audit rows and the read index's plan. `tests/e2e/phase2-m3c-neza2.spec.ts` covers the concierge in English and French, the switch off, a knowledge entry reaching Neza only while it is published, the Settings switch, the staff screen for each role, offline shop pages in the shopper app, 320px to 1440px and 200% zoom, the content security policy, console errors and axe WCAG 2.2 AA.

Run by the author of this entry on 23 December 2026, on the code head `2cd07f8` plus the seven documentation files of Wave D (no code, schema, contract or test file changed):

| Command or check | Exit | Result |
| --- | --- | --- |
| `npm ci`, then `npm run db:generate` | 0 | 860 packages installed; Prisma Client 7.10.1 generated |
| `npm run verify` (tokens, contract, images, typecheck, lint, unit), run three times | 0, 1, 0 | First and third runs: all steps passed, unit tests `96/96` files, `1,476/1,476` tests. **The second run failed (exit 1):** 2 unit tests timed out at the 5-second limit, `client-address.test.ts` ("is the only place that reads X-Forwarded-For") and `phase2-m0-capabilities-and-promise.test.ts` ("has zero hardcoded '3 hours' / '3 heures' strings"); both read many source files. Run alone straight after, the two files passed `25/25` in 1.1 s, and the third full run passed. No code or test file differs from `2cd07f8`, so this is read as a slow-disk timeout on this machine, not a regression; it is not proven |
| `npm run contract:check` | 0 | The generated contract matches `docs/api/API-Contract-v1.2.openapi.json` (version `1.2.20`) |
| The contract compared with `origin/main` (`08f3c21`) by a script that reads both JSON files | 0 | Version `1.2.19` to `1.2.20`. Paths `132` to `137`, operations `153` to `159`, schemas `175` to `181`. 0 operations and 0 schemas removed; 0 existing paths changed. The only changed existing schemas are `Settings` (one added optional property) and `NezaChatReply` (four added optional properties; `required` lists unchanged). These are the numbers in [CC-56](CONTRACT-CHANGES.md) |
| The runbook's SQL checks ([DEPLOYMENT.md](DEPLOYMENT.md#phase-2-milestone-3c-neza-20-23-december-2026)) on a local synthetic database: `LOCAL_PG_PORT=54397 npm run setup:local -- --reset` | 0 | 27 migrations finished, 0 rolled back. The post-apply checks returned every expected value: `boolean, NO, false`; `false, false`; `0`; `true`; `0`; `2`; `1`; `1`; `{DRAFT,PUBLISHED,ARCHIVED}`; `true, true, true, false, false`; `true, 14, true`. The pre-apply checks returned their expected values (`0`; null; `0`; `1, 10`; `0`; `1`; `false`) in a pre-apply state made inside one transaction that was then rolled back; the post-apply checks passed again afterwards. The local cluster was stopped at the end |
| `GET /` on `https://beautyboxmarket.com` and `https://staging.beautyboxmarket.com` (read-only, 20:20 UTC) | 0 | Both HTTP `200` with `X-Beautybox-Revision: 08f3c2177d13c19a3a74005e9d7fc02c50fa9382`: the live shop is M3b-2 with its documents, not M3c |
| `git diff 25fc557 08f3c21 --stat` | 0 | 4 files, all under `docs/`: the live build has the same code as `25fc557` |
| `git diff HEAD^ HEAD --check` on the documentation commit | 0 | Clean |

**Not run, and why:**

- **The full integration suite on `2cd07f8`.** Only the targeted files above were run on the fix commits. The full suite runs in GitHub Actions on the pull request, which is not open yet.
- **The full browser suite.** Locally only `phase2-m3c-neza2`, `neza`, `shopper-pwa` and `csp` ran on `12219d7` (39 of 39), and `phase2-m3c-neza2` and `neza` on `2cd07f8` (18 of 18). The remaining browser specs wait for CI.
- **Integration and browser tests on `53532a0`.** That fix commit was checked by `verify`, a compile-only build and the static reflow check; its screens were first run in a browser in Wave C.
- **The author's own repeat of the wave results.** Only the checks in the second table were run for this entry.
- **A real AI model.** The tests use the synthetic chat model (`src/adapters/neza/agent.ts`, profile `synthetic-v1`) or a scripted model reply; no request went to the hosted AI service. The suites prove what the server does with an attack or a wrong reply; they do not show how the hosted model itself responds to one.
- **Spec §10 physical devices.** No Android phone or iPhone was used: no screen reader on a device, no installed shopper app offline on a device, no 3G.
- **Isolated `STAGING` dark runs.** Isolated staging does not exist yet (DR-175).
- **Any switch change on the live shop.** `nezaMarketplaceEnabled` does not exist there yet; `marketplaceEnabled` and every shop's `visible_to_shoppers` were not touched.
- **The hosted migration.** Not applied. The read-only plan and the runbook's SQL checks were not run on the hosted database; they were run on local synthetic databases only.
- **The Kigali-midnight wait.** `awayFromKigaliMidnight()` makes the browser tests wait for 00:02 when they start between 23:54 and 00:02 in Kigali. Every run was outside that window, so the waiting branch was not exercised.
- **`NOWAIT` under live traffic.** The migration was applied only to local databases with no other traffic, so the `55P03` failure and retry were not exercised.
- **The native French review** of the fixed concierge wording (`src/modules/neza/concierge-copy.ts`) and the French chat labels. It is open (DR-196, P2-G4).
- **`pawapay-sandbox.test.ts` and `storage-supabase.test.ts`.** They need live sandbox and storage credentials, which are not used here.

## DR-037 live 25fc557 on M3c compatibility check — 23 December 2026

The controller of the M3c build session ran this check (Wave C, Task 4B) on 23 December 2026 and reported it. **It is recorded here as reported; the author of this entry did not repeat it.** It answers whether the build that is live keeps working on a database that already has the M3c migration, which is the state between the hosted apply and the merge (DR-037). The build checked is `25fc557001c391b899365ffd7f28f2d9f998afa8` (M3b-2). Both shop hosts served `08f3c2177d13c19a3a74005e9d7fc02c50fa9382` on 23 December 2026 at 20:20 UTC, which changes four documentation files and no code on top of `25fc557`. Local only, on Postgres port `54396`, with synthetic data; no hosted database was touched.

| Step | Result as reported |
| --- | --- |
| **Step A.** The database, migrated from the M3c branch at `8260f122dcf1eb10202762c485150f790865e12e` (the migration and all code are the same at the code head `2cd07f8`, which adds only the browser test file) | `27/27` migrations finished, `0` rolled back. `20261224000000_phase2_m3c_neza_2` finished with `applied_steps_count = 1` |
| The schema after the apply | `commerce.settings_versions.neza_marketplace_enabled` is `boolean`, `NOT NULL`, default `false`. `commerce.neza_knowledge_entries` exists (owner `bb_owner`) with the unique btree index `neza_knowledge_entries_slug_locale_key (slug, locale)` and the btree index `neza_knowledge_entries_locale_status_topic_updated_idx (locale, status, topic, updated_at DESC, id DESC)`. `beautybox_runtime` privileges on it: `SELECT=true`, `INSERT=true`, `UPDATE=true`, `DELETE=false`, `TRUNCATE=false`. `commerce.neza_daily_counters_event_check` is validated and has all 14 events: the 10 existing ones plus `ZERO_MATCH_CATEGORY`, `NOT_SURE`, `HANDOVER` and `VENDOR_ONBOARDING` |
| **Step B.** The live build's integration suites, from a detached checkout of `25fc557` with its own Prisma client (`npm run db:generate`), against that database, with no reset | **`PASS`: 6 of 6 suites, 111 of 111 tests, in 139.21 s.** `neza-chat` 14, `neza-budget` 9, `suppliers-settings` 11, `phase2-m3b2-reads` 25, `phase2-m3b1-multi-checkout` 35, `contract` 17 |
| Schema errors | **0.** No query, write or constraint of the live build failed on the M3c schema |
| Warnings | 1, unrelated: a `DeprecationWarning` from `pg@9.0` |

**Limits of this check, as reported and as the author of this entry reads them:**

- **Six suites, not the whole suite.** They were chosen because they use what the migration changes (settings saves, the Neza counters and the Neza chat) and the main shop paths (multi-shop checkout, marketplace reads, the contract). The rest of the live build's integration suite, its unit tests, its browser tests and `next build` were not run in this check. The M3b-1 check ran the whole integration suite; this one did not.
- It tested `25fc557` reading and writing its own data. It did not test the live build against rows only M3c writes, such as a counter row with one of the four new events, a settings version with Neza's switch on, or a knowledge entry. No such row can exist before the merge.
- The database had no live traffic. The migration takes `NOWAIT` locks and may need a retry under real traffic in a way an empty database does not show.
- If the live build has a code change other than `25fc557` when the migration is applied, the check must be repeated for that revision ([runbook](DEPLOYMENT.md#phase-2-milestone-3c-neza-20-23-december-2026)).

## Phase 2 Milestone 3b-2 deployed — 23 December 2026

Source: `main` at `25fc557001c391b899365ffd7f28f2d9f998afa8`, the merge commit of [PR #112](https://github.com/Joshuahobby/BeautyBOX/pull/112) (head `8fd7e47869f54c4e3b0e28ce5502644088b1c1bc`, zero database migrations, merged with a merge commit on 23 December 2026). All three checks passed on `8fd7e47869f54c4e3b0e28ce5502644088b1c1bc` (`Build, data and browser checks` in GitHub Actions run `51373014063`, job `158722577109`; `Vercel`; and `Vercel Preview Comments`). The first CI run (`51363613214` on `c422dca`) failed only on two `1300px` category-row wrap assertions (`marketplace-homepage.spec.ts:86` and `phase2-m3b2-marketplace.spec.ts:832`) under Linux font metrics, fixed in `8fd7e47` (`Layout.module.css`).

Read-only checks on `https://beautyboxmarket.com` and `https://staging.beautyboxmarket.com` after the Vercel production deploy (23 December 2026, ~16:21 UTC):

| Check | Result on both hosts |
| --- | --- |
| `GET /` | HTTP `200`, `X-Beautybox-Revision: 25fc557001c391b899365ffd7f28f2d9f998afa8` |
| `GET /shops` | HTTP `200`, body contains `"Marketplace shops coming soon"` |
| `GET /shops/nonexistent-shop-check` (`Accept: text/html`, `Sec-Fetch-Dest: document`) | HTTP `404` |
| `GET /shops/beautybox` (first-party slug, `Accept: text/html`, `Sec-Fetch-Dest: document`) | HTTP `404` (matches `marketplaceEnabled = false`, DR-189) |
| `GET /api/v1/shops` | HTTP `200`, returns only the first-party seller (`slug: "beautybox"`, `name: "BeautyBOX (demo seller record)"`, `isFirstParty: true`, `productCount: 74`); zero third-party shops |
| `GET /api/v1/vendor/money` (new in M3b-2) | HTTP `401` without a seller session |
| `POST /api/v1/cart/save-shop` (new in M3b-2; no session, no `Origin`) | HTTP `403` |
| `GET /api/v1/vendor/app` | HTTP `200`, `{"pushKey":null,"support":{"whatsapp":"+250788641811","phone":"+250788641811"}}` |
| `GET /api/v1/mobile-app` | HTTP `200` |

Note: non-document requests to `/shops/nonexistent-shop-check` without `Accept: text/html` or `Sec-Fetch-Dest: document` bypass `isDocumentRequest` in `src/server/missing-page.ts` and stream HTTP `200`, as designed for router fetches/prefetches.

**Follow-up spotted live:** the hosted first-party seller row currently carries the display name `"BeautyBOX (demo seller record)"` (`slug: "beautybox"`). Rename it before opening `marketplaceEnabled`.

**Not run, and why:** signed-in marketplace flows on live (every marketplace switch stays off), any hosted database write or migration (zero migrations in M3b-2), Spec §10 physical Android and iPhone checks, isolated `STAGING` dark runs (isolated staging does not exist yet, DR-175), real pawaPay deposits/refunds/payouts, and real SMS or e-mail sends.

## Phase 2 Milestone 3b-2 (marketplace UI) — 23 December 2026

Source: branch `t3/phase2-m3b2`, cut from `origin/main` at `bccb807e87cb86d51ef54d79eb8ed2b3d162c1ef`, code head `b2ec0061e07079c83297cd0b347220ce26feaed8`. All runs were local on Windows with Node 22 and local PostgreSQL 16 (`beautybox_test`) using synthetic data and simulated providers only. **Zero database migrations; nothing has been pushed, merged or deployed, and no hosted database, pawaPay endpoint, SMS gateway or real e-mail service was touched.**

Summary of waves and independent cross-model reviews (`gemini-4-neon`, `high`, read-only):

- **Wave A — reads, `save-shop`, seller money and CC-55 (`37e9cad`, fixes `b96a85a`):** reviewed (0 Critical, 2 Important, 5 Minor — all fixed and verified in `b96a85a`). Full integration suite on `37e9cad` passed `81` files, `2` skipped (`1,294` passed, `8` skipped); targeted integration on `b96a85a` passed `4/4` files (`67/67`: `phase2-m3b2-reads`, `contract`, `phase2-m3b1-indexes`, `phase2-m3b1-stock-visibility`) and `npm run verify` exited `0` (`91` unit files).
- **Wave B — Task 2 storefront (`46782d8`, merged `7f02922`, fixes `30e6e14`), Task 3 seller app (`99c7f7b`, fixes `da42a07`), Task 4 staff ops/finance (`8390419`, merged `1a1e24e`, fixes `e4ecb7e`):** each reviewed independently with 0 Critical findings; all Important and Minor fixes applied (`da42a07` `npm run verify` `92` files / `1,302` tests; `e4ecb7e` `93` files / `1,347` tests; `30e6e14` `94` files / `1,393` tests).
- **Wave C — Task 5 Spec §7.0 CSS/platform hardening and Playwright marketplace E2E (`f11541d`, merged `8628682`, fixes `b2ec006`):** initial review returned `REQUEST_CHANGES` (1 Critical `isPublicShopSlug` first-party off-switch parity, 4 Important, 3 Minor). All eight findings were fixed in `b2ec006` and re-reviewed as **`APPROVE`** (0 Critical, 0 Important; 2 non-blocking Minor observations logged in `PROGRESS.md`).

Verification on final code head `b2ec0061e07079c83297cd0b347220ce26feaed8` (`LOCAL_PG_PORT=54385`, `E2E_PORT=3185`):

| Command or check | Exit | Result |
| --- | --- | --- |
| `npm run verify` (tokens, contract `v1.2`, images, typecheck, lint, unit) | 0 | All steps passed. Unit tests: `94/94` files, `1,394/1,394` tests passed |
| `npx vitest run --project integration tests/integration/phase2-m3b2-reads.test.ts` | 0 | `1/1` file, `25/25` tests passed (including new `isPublicShopSlug` SQL checks for off-switch and open states) |
| Playwright 6 regression specs (`csp`, `layout-a11y`, `neza`, `not-found`, `purchase`, `vendor-shell`) | 0 | `55/55` passed inside the `b2ec006` run before updating `weekHours(true)` in `phase2-m3b2-marketplace.spec.ts` |
| `npx eslint tests/e2e/phase2-m3b2-marketplace.spec.ts` | 0 | Clean (after updating `weekHours(true)` to close today and tomorrow so `parseHours` accepts it) |
| `npx playwright test tests/e2e/phase2-m3b2-marketplace.spec.ts` | 0 | `9/9` passed (`3.3m`): off switch, shops & multi-shop cart, two-shop order to paid payout, pilot visibility, `Item Out of Stock` (`DELIVER_REMAINING` and `CANCEL_REST`), category row `1024px–1440px`, `320px–1440px` + `200%` zoom with CSP/console/axe WCAG 2.2 A/AA, and Neza launcher exclusions |
| `npm run db:local -- stop`, `status`, port check | 0 | Postgres stopped (`not running`); ports `54385` and `3185` clear |
| `git diff --check` | 0 | Clean (CRLF warning only on `tests/unit/phase2-m0-capabilities-and-promise.test.ts`) |

**Not run, and why:**

- **Full integration suite on `b2ec006`:** last run in full on Wave A (`37e9cad`: `81` passed, `2` skipped; `1,294` passed, `8` skipped). Only `phase2-m3b2-reads.test.ts` was re-run on `b2ec006`; the full integration suite runs in GitHub Actions on the PR.
- **Full Playwright E2E suite:** only the 7 specs above (`64/64` tests across the two runs) were executed locally on `b2ec006`. The remaining browser specs run in GitHub Actions on the PR.
- **`pawapay-sandbox.test.ts` and `storage-supabase.test.ts`:** skipped locally because live sandbox/storage credentials are not used here.
- **DR-037 compatibility check:** not required for M3b-2 because M3b-2 adds zero database migrations.
- **Hosted deployment, switch changes, physical phones (Spec §10), isolated `STAGING` dark runs, and real pawaPay/SMS/e-mail:** not run; `marketplaceEnabled` and every shop's `visibleToShoppers` remain off on hosted `PRODUCTION`.

## Phase 2 Milestone 3b-1 deployed — 23 December 2026

Source: `main` at `cb0e6f22c4a721ee92dc8e042c29264d4791226e`, the merge commit of [PR #110](https://github.com/Joshuahobby/BeautyBOX/pull/110), merged with a merge commit on 23 December 2026 after `20261222000000_phase2_m3b1_marketplace_engine` had been applied to hosted `PRODUCTION` (see [hosted migration evidence](#phase-2-milestone-3b-1-hosted-migration--23-december-2026)). All 35 commits on `t3/phase2-m3b1` were rewritten before push so author and committer match `Joshuahobby <gashua02@gmail.com>` with no attribution trailers (`TREE_IDENTICAL=True`; earlier local build-session commit IDs cited below such as `f088875`, `da63682` and `79509c7` are pre-rewrite ancestors mapped to normalized PR head `a15cace92dedf927015800eb0d93727c1fa5c57b`). All three checks passed on `a15cace92dedf927015800eb0d93727c1fa5c57b` (`Build, data and browser checks` in GitHub Actions run `51187684696`, job `158098374638`; `Vercel`; and `Vercel Preview Comments`).

Read-only checks on `https://beautyboxmarket.com` and `https://staging.beautyboxmarket.com` after the Vercel production deploy (23 December 2026, ~10:07 UTC):

| Check | Result on both hosts |
| --- | --- |
| `GET /` | HTTP `200`, `X-Beautybox-Revision: cb0e6f22c4a721ee92dc8e042c29264d4791226e` |
| `GET /api/v1/vendor/orders` (new in M3b-1) | HTTP `401` without a seller session |
| `GET /api/v1/staff/payouts` (new in M3b-1) | HTTP `401` without a staff session |
| `POST /api/v1/orders/00000000-0000-4000-8000-000000000000/choice` (new in M3b-1; no session, no `Origin`) | HTTP `403` |
| `GET /api/v1/vendor/app` | HTTP `200`, `{"pushKey":null,"support":{"whatsapp":"+250788641811","phone":"+250788641811"}}` (seller alerts off) |
| `GET /api/v1/mobile-app` | HTTP `200` (shopper app unchanged) |

**Not run, and why:** signed-in marketplace flows (no M3b-2 screens yet and every marketplace switch stays off), physical Android and iPhone checks, real pawaPay deposits/refunds/payouts, isolated `STAGING` dark runs (isolated staging does not exist yet, DR-175), and any switch change (`marketplaceEnabled` stays `false` and locked; every shop's `visible_to_shoppers` stays `false`). No setting was changed by this documentation pull request and no data was written.

## Phase 2 Milestone 3b-1 hosted migration — 23 December 2026

Source: branch `t3/phase2-m3b1` at normalized head `a15cace92dedf927015800eb0d93727c1fa5c57b` (PR #110 after all three CI checks passed in GitHub Actions run `51187684696`, job `158098374638`), up to date with `main` (`88eaf6e0350390826d99d8db411fa53e1ef61984`, 0 commits behind). Both live shop hosts served `88eaf6e0350390826d99d8db411fa53e1ef61984` before the apply, matching the DR-037 compatibility check ([evidence](#dr-037-live-88eaf6e-on-m3b-1-compatibility-check--22-december-2026)).

The SQL checks ran inside `BEGIN READ ONLY; ... ROLLBACK;` through the same target resolution, TLS CA verification and `PRODUCTION` profile guard as `hosted:migrate`, printing JSON values and counts only (no secrets or connection URLs).

| Step | Command / check | Result |
| --- | --- | --- |
| Live shop before merge | `Invoke-WebRequest -Method Head` on `https://beautyboxmarket.com` and `https://staging.beautyboxmarket.com` | HTTP `200` on both, `X-Beautybox-Revision: 88eaf6e0350390826d99d8db411fa53e1ef61984` |
| Initial Silverback Mall pin check (held the apply) | Read-only hosted `commerce.dispatch_locations` query | Caught `-1.96617, 30.124285` (2,438 m east of `DISPATCH_POINT` `-1.968846, 30.102513`). Apply held until the founder updated the active location in Staff → Settings |
| Pre-apply read-only plan | `npm run hosted:migrate -- --env-file "C:\Users\Public\Joshua Backup\BeautyBOX\app\.env.staging.local" --legacy-prod-staging-file` | Deployment profile `PRODUCTION`; `25 applied; 1 pending: 20261222000000_phase2_m3b1_marketplace_engine`; `read-only run: nothing changed` |
| Pre-apply SQL checks (`BEGIN READ ONLY`) | M3b-1 runbook queries (after founder pin update) | `activeLoc`: `Silverback Mall` (`id: f1d3f8b2-4938-423e-a8a1-f530a30d0897`, `lat: -1.968846`, `lng: 30.102513`, `settings_version: 15`, `loc_version: 5`, `is_active: true`, `approval_state: APPROVED`, `marketplace_enabled: false`); `ordersWithMultipleFulfillments`: `0`; `fulfillmentIndexes`: `["fulfillments_order_id_key", "fulfillments_order_id_sequence_key"]`; `slaIndexes`: `["vendor_orders_sla_open_idx"]` |
| Apply | `npm run hosted:migrate -- --env-file "C:\Users\Public\Joshua Backup\BeautyBOX\app\.env.staging.local" --legacy-prod-staging-file --apply --confirm PRODUCTION` | Exit `0`: `applied 20261222000000_phase2_m3b1_marketplace_engine` |
| Post-apply SQL checks (`BEGIN READ ONLY`) | All 12 M3b-1 runbook queries | `fulfillmentsOrderIdKey`: `0`; `fulfillmentsOrderIdSequenceKey`: `1`; `newTableIndexes`: `4`; `vendorOrdersSlaOpenIdx`: `1`; `vendorOrdersSlaDeadlineActiveIdx`: `0`; `tenantTriggers`: `2`; `visibleToShoppersDefault`: `"false"`; `visibleSellers`: `0`; `fulfillmentStops`: `0`; `deliveryQuoteLegs`: `0`; `latestSettings`: `version: 15`, `marketplace_enabled: false`, `max_inter_vendor_spread_km: 12`, `max_bag_total_units: 20`, `max_bag_bulky_items: 2`; `runtimeDeletePrivileges`: `stops_del: false`, `legs_del: false` |
| Re-run read-only plan | `npm run hosted:migrate -- --env-file "C:\Users\Public\Joshua Backup\BeautyBOX\app\.env.staging.local" --legacy-prod-staging-file` | Deployment profile `PRODUCTION`; `26 applied; 0 pending` |

**Not run, and why:** isolated `STAGING` apply (isolated staging does not exist yet), dark runs on the live database (DR-175 allows dark runs only after the isolated staging split is verified), and any switch change (`marketplaceEnabled` stays off and locked; every shop's `visible_to_shoppers` stays `false`).

## Phase 2 Milestone 3b-1 final fix wave — 22 December 2026

Source: branch `t3/phase2-m3b1-final-fixes`, cut from `da63682fadde9af2dafff2cb9a24c8fecc2beef0` (the M3b-1 branch with its Task 10 documents). The wave is the one commit on top of it; that commit also adds this entry, so its own id is in the hand-off report and not here. All runs were local, on 22 December 2026 (the full integration run started late that evening and it and the last checks ended after midnight, early on 23 December 2026), on Windows with Node 22.23.1, against a local PostgreSQL 16 on port `54376` with synthetic data and simulated providers. **Nothing is pushed, merged or deployed, and nothing was read from or written to a hosted database, pawaPay or a real e-mail or SMS service.** The wave changes no migration and no table.

What the wave changes (DR-188; the text of CC-54 amended in place), one item for each finding of the review of the whole branch:

- **Critical 1.** A shop's part of a split order can be cancelled while it still waits at the shop for a later trip, although the first trip has left and the order is `DISPATCHED`. Before, the 60-minute acceptance cancel was refused for ever and the job went to Operations. When the cancel leaves only delivered trips, the order becomes `DELIVERED`.
- **Critical 2.** `POST /orders/{orderId}/choice` now uses the order's private-access rule (RF-22): a guest session cut off by a support reissue is refused, and an order session from a private tracking link can answer without a guest cookie.
- **Important 3.** A shop cancelling its own slice is checked for good standing before any lock and again under the seller lock, taken last (DR-011).
- **Important 4.** A closed refund case that owes a mandatory amount again, after Finance settles a mismatch for less than the provider reported, is opened again.
- **Minors 1 to 5.** The reason guard on `cancelSuspendedSliceAndDispatch`; the fixed order of the dispatch-point read behind the acceptance clock; the fee parts on `OVERRIDE_DELIVERY_FEE` without a current quote; no clearing of the e-mail address on a marketplace order; a pickup shown as locked from its attempt count; and payment attempts read in ascending id by `cancelOrder`.

| Command or check | Exit | Result |
| --- | --- | --- |
| `npm ci` | 0 | 860 packages; the Prisma client generated |
| `LOCAL_PG_PORT=54376 npm run setup:local -- --reset` | 0 | A new local cluster on `127.0.0.1:54376`; all 26 migrations applied to the development and test databases; `beautybox_test: ready` |
| `node scripts/contract/build-contract.mjs`, then `npm run contract:check` | 0 | Contract version 1.2.18 regenerated with the amended CC-54 descriptions; "v1.2 matches generated additions to the pinned v1.1 baseline" |
| `npx vitest run --project integration tests/integration/phase2-m3b1-finance-carry.test.ts tests/integration/phase2-m3b1-api-idor.test.ts tests/integration/phase2-m3b1-sla-choice.test.ts` | 0 | 3 files, 113 of 113 tests passed. These hold the new regression tests |
| The same finance-carry file with the one call to `reopenCaseOwingMoney` taken out of `reconcileRefundCases`, `-t "reopens a closed"` | 1 | Both tests failed as they should: the `PARTIAL_CANCEL` case and the `RETURN` case stayed `CLOSED`. The call was put back and the tests pass |
| `npx vitest run --project integration tests/integration/phase2-m3b1-indexes.test.ts` | 0 | 14 of 14 passed at 10,000 orders. The five active-stop reads, with the new read of a slice's stops on a dispatched order (`awaitsLaterTrip`), each use `fulfillment_stops_order_id_id_idx` with 0 sequential scans |
| `npm run verify` (design tokens, contract check, image hashes, typecheck, lint, unit tests), after every edit | 0 | Every step passed. Unit tests: 90 files passed; 1,265 of 1,265 tests passed |
| `npx vitest run --project integration` (the full suite, once, on the final code) | 0 | 80 files passed, 2 skipped (82); 1,269 tests passed, 8 skipped (1,277); 1,475.59 s. 0 failed |
| `phase2-m3b1-races.test.ts`, inside the full run | 0 | Every test in the file passed. Each race test fails on any deadlock, lock timeout, statement timeout or unexpected error (it reads PostgreSQL's deadlock counter and every failed attempt), so there were 0 of each |
| `LOCAL_PG_PORT=54376 node scripts/db/local-postgres.mjs stop`, then `status` | 0 | Stopped; `status` answers "not running" |
| `git diff --check` | 0 | No output |

The new regression tests, by file:

- `phase2-m3b1-sla-choice.test.ts`: the 60-minute cancel of a slice waiting on a second trip (stock released, the stop closed and its code cleared, the `PARTIAL_CANCEL` obligation of 7,500 RWF); the same with the first trip already delivered (the order `DELIVERED`, one audit, the order alert queued, a return of the delivered shop's item accepted); staff and the shop cancelling a waiting slice; four cancels refused for good that go to `NEEDS_REVIEW` at once (a collected pickup, a trip that has left, a dispatched order with no stop, a delivered order); six ways a shop or member is out of good standing, each refused with nothing changed; the seller lock taken last; a suspension, a two-step reset and a deactivation that commit while the cancel waits for the seller lock, each refused with the whole cancel rolled back; a guest cut off by a reissue, an order session answering alone, a session of another order, and a reissue that commits while the answer waits; the reason guard; the e-mail rule; and the fee parts.
- `phase2-m3b1-api-idor.test.ts`: over HTTP, the choice route with an order-session cookie and no `bb_guest` cookie (200), a guest cut off by a reissue (404, the same answer as a missing order), no cookie (401); a shop out of good standing cancelling (403, nothing changed); a reason with a phone or account number on `cancel-suspended-slice` (422); and a pickup shown as locked from its attempt count.
- `phase2-m3b1-finance-carry.test.ts`: a closed `PARTIAL_CANCEL` case and a closed `RETURN` case reopen when 1,000 RWF is uncovered again, the follow-up refund settles it and the case closes again; a discretionary case stays closed.
- `phase2-m3b1-indexes.test.ts`: the plan of the new stop read.

**Not run, and why:**

- **The new tests against the old code,** except the refund-case test in the table. The split-trip test this wave replaces asserted the old behaviour (`NEEDS_REVIEW`), and the others were written with their fixes.
- **A test of the dispatch-point order.** The database allows one active dispatch point for a shop (`dispatch_locations_one_active_per_seller`), so a second active point cannot be created to show the order. The change fixes the order only.
- **The browser tests (Playwright) and a production build (`next build`).** They run in CI when the pull request opens; neither has run on this branch. This wave adds no screen.
- **`pawapay-sandbox.test.ts` and `storage-supabase.test.ts`** (the 8 skipped tests). They need live pawaPay sandbox and Supabase storage credentials and skip without them.
- **Every hosted step:** the Silverback Mall pin check, the pre-apply SQL checks, the read-only `npm run hosted:migrate` plan and the apply. This work did not connect to the hosted `PRODUCTION` database.
- **The DR-037 check again.** The wave changes no migration, so the schema the live build was checked against (the entry below) is the same.
- **Real pawaPay, real SMS and real e-mail, physical phones, and any switch change.** None was called, sent, used or changed.

Seen and left alone, because it is outside the findings: the shopper's own reason on `CANCEL_REST`, and staff reasons on `resolveStockHold` and on a staff `cancelVendorOrder`, are also stored as a slice's `cancellationReason`, which the shop can read, without the identifier check that `cancelSuspendedSliceAndDispatch` now has.

## DR-037 live `88eaf6e`-on-M3b-1 compatibility check — 22 December 2026

The controller of the M3b-1 build session ran this check on 22 December 2026 and reported it. **It is recorded here as reported; the author of this entry did not repeat it.** It answers whether the build that is live, `88eaf6e0350390826d99d8db411fa53e1ef61984` (M3a with its documents), keeps working on a database that already has the M3b-1 migration, which is the state between the hosted apply and the merge (DR-037). Local only, on port `54375`, with synthetic data; no hosted database was touched.

| Check | Result as reported |
| --- | --- |
| The database | All 26 migrations applied from the M3b-1 branch at `f088875`, 26 of 26, ending with `20261222000000_phase2_m3b1_marketplace_engine`. Prisma's migration table is `public._prisma_migrations` |
| The schema after the apply | `fulfillments_order_id_key` is absent (the migration drops it). `fulfillments_order_id_sequence_key`, `fulfillment_stops` and `delivery_quote_legs` are present |
| The live build's own integration suite, from a checkout of `88eaf6e` with its own Prisma client, against that database (two runs) | **Main run (72 files, excluding `phase2-m0-fulfillment-compat.test.ts`):** 69 passed, 1 failed, 2 skipped; 1,016 passed, 1 failed, 8 skipped. **Compat file alone (1 file, unmodified):** 0 passed, 1 failed; 2 passed, 1 failed. **Combined (73 files):** 69 passed, 2 failed, 2 skipped; 1,018 passed, 2 failed, 8 skipped. Skipped: `pawapay-sandbox` (6 tests) and `storage-supabase` (2 tests), which need live credentials |
| The failures | Two, both expected, both schema assertions that the dropped index `fulfillments_order_id_key` still exists: `phase2-m0-schema.test.ts:76` (in the 72-file main run) and `phase2-m0-fulfillment-compat.test.ts:121` (in the separate 1-file compat run; that file's cleanup recreates the legacy index, so it ran separately to keep the main run on the dropped-index schema). A temporary copy of the second file with only its lines that drop and recreate the index removed passed 3 of 3 with the index absent |
| The schema fingerprint after the run | 1,542 objects, unchanged: the live build's suite altered nothing in the schema |
| Runtime incompatibilities | **0.** No query, write or constraint of the live build failed on the M3b-1 schema |

**Limits of this check, as reported:**

- It tested `88eaf6e` reading and writing its own data. It did not test the live build reading rows only M3b-1 writes, such as an order with more than one rider trip. No such row can exist before the merge, and the runbook checks for none.
- The database was empty of live traffic. Commands that take `NOWAIT` locks may be retried under real traffic in a way an empty database does not show.
- The unit tests, the browser tests and `next build` of the live build were not run in this check.

## Phase 2 Milestone 3b-1: the marketplace engine — 22 December 2026

Source: branch `t3/phase2-m3b1` at `f088875f81e9cbf1f02b986c4a184a5326e33819`, 32 commits ahead of `main` and 0 behind (`main` is `88eaf6e0350390826d99d8db411fa53e1ef61984`, fetched on 22 December 2026). The commit that adds this entry changes seven documentation files and no code. **Nothing here is pushed, merged or deployed, and nothing was read from or written to any hosted database.** The migration `20261222000000_phase2_m3b1_marketplace_engine` is in Git only.

The commit ids below are the ids on the branch on 22 December 2026. Correcting the commit authors before the push (see [PROGRESS](PROGRESS.md)) rewrites the branch, so these ids will change; the documentation follow-up records the new ones.

**Runs made during the build.** The task agents and the controller of the M3b-1 build session made these runs on 22 December 2026, each on the commit in its row, against local test databases on the ports shown. They are recorded here as that session reported them. The author of this entry did not repeat them.

| Commit | Command or check | Result as reported |
| --- | --- | --- |
| `a141c05` (Tasks 1 to 7 merged; database port `54372`) | `npm run verify` | Passed: 90 unit test files, 1,265 tests |
| `a141c05` | The full integration suite | 77 files passed, 2 skipped; 1,210 tests passed, 8 skipped |
| `bdad3e4` (Task 9 and the active-stop index fix; port `55346`) | `npm run verify` | Passed: 90 files, 1,265 tests |
| `bdad3e4` | Five integration files: `phase2-m3b1-indexes`, `phase2-m3b1-races`, `phase2-m3b1-sla-choice`, `phase2-m3b1-fulfillment-stops`, `phase2-m3a-returns` | 145 of 145 tests passed |
| `bdad3e4` | The six race tests, with a connection pool of 3 | 0 deadlocks, `pg_stat_database.deadlocks` unchanged (+0), 0 lock timeouts, 0 statement timeouts, 0 serialization retries, 0 unexpected errors |
| `bdad3e4` | `EXPLAIN` plans of the four active-stop reads | All four moved from a sequential scan to `fulfillment_stops_order_id_id_idx` (0.026 to 0.112 ms, 3 to 9 buffers hit) |
| `0dbee3b` (Task 8; port `54373`) | `node scripts/contract/build-contract.mjs` | Contract version 1.2.18 generated |
| `0dbee3b` | The integration suite in four shards | Shard 1: 317 passed. Shard 2: 239 passed. Shard 3: 385 passed; two guard tests were fixed and re-run, 47 of 47 passed. Shard 4: 284 passed, 8 skipped |
| `0dbee3b` and `f088875` (Task 8, then the `stopOf` index fix and the UUID guards; ports `54373` and `55346`) | `npm run verify` | Passed: 90 files, 1,265 tests. The report gives one result for these two commits and does not say which it ran on |
| `f088875` (port `55346`) | Four integration files: `phase2-m3b1-api-idor`, `phase2-m3b1-indexes`, `contract`, `phase2-m2b-google-identity` | 77 of 77 tests passed. The index plans passed 13 of 13; the `stopOf` read in `vendor-views.ts` ran in 0.075 ms with 12 buffers hit |

Tasks 1 to 5 were each reviewed and fixed on their own branches before they were merged (Task 1 `98a291c`; Task 2 `f2c3af1`; Task 3 `5dc698b` and `6ec4685`; Task 4 `d50070d`, `26c27f8` and `c3ece9b`; Task 5 `eb61ca8`, `ceaab2f` and `88d8e82`). All of those commits are ancestors of `a141c05`, so the full run on `a141c05` covers them.

**Checks made for this entry** on 22 December 2026, on Windows with Node 22.23.1, from a checkout of `f088875` with the documentation changes:

| Command or check | Result |
| --- | --- |
| `curl -sI https://beautyboxmarket.com/` and `curl -sI https://staging.beautyboxmarket.com/`, at 20:59 UTC | HTTP 200 on both, `X-Beautybox-Revision: 88eaf6e0350390826d99d8db411fa53e1ef61984`. The live shop is on the M3a build; M3b-1 is not deployed |
| `git fetch origin main`, then `git rev-list --left-right --count origin/main...HEAD` | `main` is `88eaf6e`; the branch is 0 behind and 32 ahead |
| `git merge-base --is-ancestor` for every commit named in the first table | Each is an ancestor of `f088875` |
| Reading `docs/api/API-Contract-v1.2.openapi.json` with a script | Version `1.2.18`; 19 new paths with 20 operations; `Error.payoutCode` has 13 values; `fulfillmentId` is on `ASSIGN_RIDER`, `HAND_OVER`, `CONFIRM_DELIVERY` and `RECORD_FAILED_ATTEMPT`; `OrderCommand` has no `OVERRIDE_DELIVERY_FEE` variant |
| A search of the branch for the index names the runbook checks | `fulfillments_order_id_sequence_key` is the index that stays. No index named `fulfillments_order_id_idx` exists in the branch, so the [runbook](DEPLOYMENT.md#phase-2-milestone-3b-1-the-marketplace-engine-22-december-2026) does not check for one |
| `npm ci --no-audit --no-fund`, then `npm run db:generate` | Exit 0 for both |
| `npm run verify` (design tokens, contract check, image hashes, typecheck, lint, unit tests) | Exit 0. Every step passed; the unit tests: 90 files passed, 1,265 tests passed |
| `git diff --check` | Exit 0, no output: no whitespace errors in the seven changed files |

**Not run, and why:**

- **The full integration suite on the merged head `f088875`.** It ran in full on `a141c05`, and in four shards on the Task 8 branch (`0dbee3b`); Task 9's files ran on `bdad3e4`. After Tasks 8 and 9 were merged, only the four files in the last row of the first table ran. CI on the pull request will be the first full run of the merged head.
- **Any integration test for this entry.** This entry's commit changes documentation only, and no test database was set up in its checkout.
- **`pawapay-sandbox.test.ts` and `storage-supabase.test.ts`** (the 8 skipped tests). They need live sandbox credentials and skip without them.
- **The browser tests (Playwright) and a production build (`next build`).** M3b-1 has no screen. Both run in CI when the pull request opens; neither has run on this branch.
- **The DR-037 compatibility check:** the live build `88eaf6e` run against a database that has the M3b-1 migration. Not run yet. It is required before the migration is applied to the hosted database, because the migration drops a unique index (`CONTRACT` #2). **Run later on 22 December 2026: see the DR-037 entry above.**
- **Every hosted step.** The Silverback Mall pin check, the pre-apply SQL checks, the read-only `hosted:migrate` plan and the apply have not been run. This work did not connect to the hosted `PRODUCTION` database; the M3a entry below records it at 25 applied migrations.
- **An isolated `STAGING` apply and any dark run.** Isolated staging does not exist yet (DR-175).
- **Real pawaPay, real SMS and real e-mail.** None was called or sent (AGENTS.md safety rules).
- **Physical phone checks.** There is nothing new to open on a phone until M3b-2.
- **Any switch change.** No setting was read or changed on any host, and this work turned nothing on. `marketplaceEnabled` cannot be turned on in Staff → Settings, and every shop's `visibleToShoppers` starts off.

**Known follow-ups, none blocking** (the full list with explanations is in [PROGRESS](PROGRESS.md), under "Known follow-ups from M3b-1"): an index on `vendor_payouts (created_at DESC, id DESC)` when payout history grows; `vendor_orders_sla_open_idx` has no application reader yet; a refund settled with `RECORD_EXTRA_SHORTFALL` stores the paid amount plus the shortfall as its amount; `OVERRIDE_DELIVERY_FEE` is missing from the contract's `OrderCommand`; a narrow timing gap when a choice re-opens while its deadline job is leased; a locked pickup stop raises no Operations alert, and reading the dispatch brief is not recorded; `sellableVerifiedStock` in `src/modules/catalog/admin.ts` repeats the stock rule; and the wording of `VENDOR_ORDER_PAID` and `VENDOR_ORDER_SLA_REMINDER` is a draft until the founder and legal review it.

## Phase 2 Milestone 3a deployed — 22 December 2026

Source: `main` at `035f659e95e267c4c02b858f899d833fc0564608`, the merge commit of [PR #108](https://github.com/Joshuahobby/BeautyBOX/pull/108), merged with a merge commit on 22 December 2026 after both hosted migrations had been applied. All three checks passed on the PR head `8491876ca9b89d663b684193f5e48ba515e5016b` (`Build, data and browser checks` in GitHub Actions run `50913413493`, job `157163645929`; `Vercel`; and `Vercel Preview Comments`).

Read-only checks on `https://beautyboxmarket.com` and `https://staging.beautyboxmarket.com` after the Vercel production deploy:

| Check | Result on both hosts |
| --- | --- |
| `GET /` | HTTP 200, `X-Beautybox-Revision: 035f659e95e267c4c02b858f899d833fc0564608` |
| `GET /api/v1/vendor/app` | HTTP 200, `{"pushKey":null,"support":{"whatsapp":"+250788641811","phone":"+250788641811"}}` (seller alerts off) |
| `GET /api/v1/staff/orders/00000000-0000-4000-8000-000000000000/returns` (new in M3a) | HTTP 401 without a staff session |
| `POST /api/v1/staff/orders/00000000-0000-4000-8000-000000000000/returns` (no session, no `Origin`) | HTTP 403 |
| `GET /api/v1/vendor/products` | HTTP 401 without a seller session |
| `GET /shop-worker.js` and `GET /api/v1/mobile-app` | HTTP 200 (shopper app unchanged) |

**Not run, and why:** a signed-in staff return recording on the live shop, physical Android and iPhone checks, real pawaPay refunds or payouts, and any switch change (`marketplaceEnabled`, `vendorSignupEnabled`, `vendorPushEnabled`, `VENDOR_GOOGLE_SIGN_IN` and the five shopper app switches all stay off). No setting was changed and no data was written.

## Phase 2 Milestone 3a hosted migration — 22 December 2026

Source: branch `t3/phase2-m3a` at `8491876ca9b89d663b684193f5e48ba515e5016b` (PR #108 after CI passed), up to date with `main` (`1c58166d780f1eea08a2440612d8be4fdc83d16f`, 0 commits behind). Both live shop hosts served `1c58166d780f1eea08a2440612d8be4fdc83d16f` before the apply, matching the DR-037 compatibility re-run ([evidence](#phase-2-milestone-3a-final-head--21-december-2026)).

The SQL checks ran inside `BEGIN READ ONLY; ... ROLLBACK;` through the same target resolution, TLS CA verification and `PRODUCTION` profile guard as `hosted:migrate`, printing JSON counts only (no secrets).

| Step | Command / check | Result |
| --- | --- | --- |
| Pre-apply read-only plan | `npm run hosted:migrate -- --env-file "C:\Users\Public\Joshua Backup\BeautyBOX\app\.env.staging.local" --legacy-prod-staging-file` | Deployment profile `PRODUCTION`; `23 applied; 2 pending: 20261221000000_phase2_m3a_financial_core, 20261221000100_phase2_m3a_slice_backfill`; `read-only run: nothing changed` |
| Pre-apply SQL checks (`BEGIN READ ONLY`) | M3a runbook queries | `twoOpenCasesPerReceipt`: `0`; `thirdPartyUnslicedLines`: `0`; `thirdPartySlices`: `0`; `badOrderRefUnsliced`: `0`; `backfilledWithoutPaidAt`: `0`. Counts: `10` orders, `0` existing slices |
| Apply | `npm run hosted:migrate -- --env-file "C:\Users\Public\Joshua Backup\BeautyBOX\app\.env.staging.local" --legacy-prod-staging-file --apply --confirm PRODUCTION` | Exit `0`: `applied 20261221000000_phase2_m3a_financial_core`, `applied 20261221000100_phase2_m3a_slice_backfill` |
| Post-apply SQL checks (`BEGIN READ ONLY`) | M3a runbook queries | `slicesMissingCommission`: `0`; `vendorLedgerEntries`: `0`; `vendorPayouts`: `0`; `refundObligations`: `0`; `m3aTriggers`: `3`; `ordersMissingEffectiveDelivery`: `0`; `unslicedOrderRevisions`: `0`. Repeated four blocking pre-apply checks: `0, 0, 0, 0`. Counts: `10` orders, `11` backfilled slices |
| Re-run read-only plan | `npm run hosted:migrate -- --env-file "C:\Users\Public\Joshua Backup\BeautyBOX\app\.env.staging.local" --legacy-prod-staging-file` | Deployment profile `PRODUCTION`; `25 applied; 0 pending` |
| Live shop before merge | `curl.exe -sI` on `https://beautyboxmarket.com` and `https://staging.beautyboxmarket.com` | HTTP 200 on both, `X-Beautybox-Revision: 1c58166d780f1eea08a2440612d8be4fdc83d16f` |

**Not run, and why:** isolated `STAGING` apply (isolated staging does not exist yet), dark runs on the live database (DR-175 allows M3a dark runs only after the isolated staging split is verified), and any switch change.

## Phase 2 Milestone 3a pre-PR fixes and read-only hosted pre-checks — 22 December 2026

Source: `t3/phase2-m3a` from `bb568fa` (`main` at `1c58166`), plus the changes committed with this entry. All local checks ran on Windows with Node 22.23.1. Hosted checks were strictly read-only against `PRODUCTION` through `.env.staging.local` (`--legacy-prod-staging-file`); nothing was applied or written to any hosted database.

What changed:

- `scripts/lib/ops-target.ts` and `scripts/ops/hosted-migrate.ts`: added `hasNonTransactionalSql(sql)` so `--` comments, nested `/* ... */` comments, `'...'` literals, `E'...'` escape strings and `$tag$...$tag$` dollar-quoted blocks containing `CONCURRENTLY` or `VACUUM` do not falsely block transactional migrations. Neither M3a `migration.sql` file was edited. Added unit tests in `tests/unit/ops-env-safety.test.ts` (including both real M3a migration files).
- `src/components/staff/ModerationDecision.tsx`: replaced `"When ticked while pausing,"` with `"When the answer is Yes,"` to match the Yes/No Rwanda FDA choice, with matching assertions in `tests/unit/moderation-decision.test.ts`.
- Docs updated: `docs/CONTENT-REVIEW.md` (remaining M3a copy approved on 22 December 2026), `AGENTS.md` (synthetic-data rule updated past G2 / DR-105), `docs/PROGRESS.md` and `docs/RELEASE-CHECKLIST.md` (stale final-review/final-head wording replaced).

| Check | Exit | Result |
| --- | --- | --- |
| Live revision check (`curl.exe -sI`) | 0 | `https://beautyboxmarket.com` and `https://staging.beautyboxmarket.com` both returned HTTP 200 with `X-Beautybox-Revision: 1c58166d780f1eea08a2440612d8be4fdc83d16f` |
| Read-only pre-apply SQL checks (`BEGIN READ ONLY`) on `PRODUCTION` | 0 | Two OPEN refund cases per receipt: `0`; third-party unsliced order lines: `0`; third-party slices: `0`; non-standard unsliced order references: `0`; past-acceptance revisions without `paid_at`: `0`. Database counts: `10` orders, `0` existing slices |
| `npm run hosted:migrate -- --env-file "C:\Users\Public\Joshua Backup\BeautyBOX\app\.env.staging.local" --legacy-prod-staging-file` (before scanner fix) | 1 | `PRODUCTION`, `23 applied; 2 pending`, stopped falsely on `-- No CONCURRENTLY;` comments in both M3a migrations |
| `npm run hosted:migrate -- --env-file "C:\Users\Public\Joshua Backup\BeautyBOX\app\.env.staging.local" --legacy-prod-staging-file` (after scanner fix) | 0 | `deployment profile PRODUCTION`; `23 applied; 2 pending: 20261221000000_phase2_m3a_financial_core, 20261221000100_phase2_m3a_slice_backfill`; `read-only run: nothing changed. To apply, add --apply --confirm PRODUCTION` |
| `npm run verify` | 0 | Design tokens up to date; contract v1.2 matches; 64 image sources and 192 variants match; `next typegen` and `tsc --noEmit` pass; ESLint passes; unit tests: 89 files passed, 1,140/1,140 tests passed |

**Not run, and why:**

- **Hosted migration `--apply`.** Waits for GitHub Actions CI to pass on the draft PR.
- **Full integration and Playwright suites.** Run by GitHub Actions CI on the draft PR; neither M3a `migration.sql` file changed since `1528e43` (1,020/1,028 integration with 8 external skips, 35/35 returns/catalogue/CSP browser tests, and DR-037 re-run 806/814 on `1c58166`).

## Phase 2 Milestone 3a final head — 21 December 2026

Source: `1528e43` on `t3/phase2-m3a`, which merges the final fix wave (`7f29605`) into `f6dc848`; `main` was at `1c58166`. The commit that adds this entry changes documents only. Controller runs, local on Windows with Node 22.23.1, synthetic data and simulated providers; nothing was run against a hosted database, pawaPay or a real e-mail or SMS service.

| Command | Exit | Result |
| --- | --- | --- |
| `LOCAL_PG_PORT=55346 npm run setup:local -- --reset`, then `npm run db:generate` | 0 | both databases rebuilt from empty with every migration, including the edited `20261221000000` and `20261221000100` |
| `npm run typecheck` | 0 | pass |
| `npm run lint` | 0 | pass |
| `npm run contract:check` | 0 | v1.2 matches |
| `npm run test:unit` | 0 | 89 files; 1,137/1,137 tests |
| `npm run test:integration` (full suite) | 0 | 71 files passed, 2 skipped (73); 1,020 tests passed, 8 skipped (1,028); the race suite passed, so 0 deadlocks |
| `E2E_PORT=3148 npx playwright test tests/e2e/phase2-m3a-returns.spec.ts tests/e2e/phase2-m2c-catalogue.spec.ts tests/e2e/csp.spec.ts`, after the integration run and not alongside it | 0 | 35 passed (3.1 min) |
| **DR-037 compatibility re-run.** The live build `1c58166` in a separate local worktree, with both migrations copied in exactly as at `1528e43`; `LOCAL_PG_PORT=54350 npm run setup:local -- --reset` applied both to its dev and test databases; then `npm run test:integration` | 0 | 61 files passed, 2 skipped (63); 806 tests passed, 8 skipped (814). The same as the first run before the fix wave, so no live-build test depends on what the fix wave changed in the migrations |

**Not run, and why:**

- **The full Playwright suite.** Only the returns spec and the two specs that open the moderation pages were run; the FDA Yes or No answer is covered by a unit test of the markup, not by a browser test.
- **A rollback to the M2c build.** The Prisma enum failure in the DEPLOYMENT rollback notes was found by reading the runtime.
- **The 8 skipped integration tests,** which need sandbox or hosted-storage credentials.
- **The hosted migration.** It waits for the founder (DR-037 checkpoint): first the read-only plan with the M3a pre-checks in DEPLOYMENT, then `--apply`.

## Phase 2 Milestone 3a final fix wave — 21 December 2026

Source: branch `t3/phase2-m3a-final-fix`, from `f6dc848`. The code under test is `19bdb32`; the commit after it adds only this entry and two document lines. All runs were local, on Windows with Node 22.23.1, against local PostgreSQL on port 54343 with synthetic data and simulated providers. Nothing was run against a hosted database, pawaPay or a real e-mail or SMS service.

What the wave changes (DR-177, DR-178 and DR-181 amended; CC-53 amended):

- the approved RWF wording;
- the refund money rules B1 to B5 and ruling R20;
- ruling R19's delivery-time fallback for returns;
- a shop cancel that checks the actor first;
- payout approval that honours holds and destination changes;
- the lock-order fixes and the `CONFIRM_DELIVERY` timeouts;
- the backfill and tenant-guard migration edits;
- the Yes or No answer for a Rwanda FDA reason.

Each code fix was first proven by a new test that failed on the old code. The failing and passing runs are listed in the fix-wave report.

| Command | Exit | Result |
| --- | --- | --- |
| `npm run typecheck` | 0 | pass |
| `npm run lint` | 0 | pass |
| `npm run contract:check`, after `node scripts/contract/build-contract.mjs` regenerated the CC-53 descriptions | 0 | v1.2 matches |
| `npm run test:unit` | 0 | 89 files; 1,137/1,137 tests |
| `npx vitest run --project integration` (full suite, once) | 0 | 71 files passed, 2 skipped (73); 1,020 tests passed, 8 skipped (1,028); 960 s. `phase2-m3a-races.test.ts` passed; it fails on any deadlock (it reads PostgreSQL's counter and every failed attempt), so there were 0 deadlocks |
| `E2E_PORT=3147 npx playwright test tests/e2e/phase2-m3a-returns.spec.ts tests/e2e/phase2-m2c-catalogue.spec.ts tests/e2e/csp.spec.ts`, after the integration run and not alongside it | 0 | 35 passed (3.1 min) |

**Not run, and why:**

- **The DR-037 re-run and the final-head evidence.** The controller runs them after this wave.
- **The full Playwright suite.** Only the returns spec and the two specs that open the moderation pages were run. None of them chooses the FDA answer. That answer is covered by `tests/unit/moderation-decision.test.ts`, which checks the markup, not a browser.
- **A rollback to the M2c build.** The Prisma enum failure in the DEPLOYMENT rollback notes was found by reading the runtime, not by running an M2c build.
- **The 8 skipped integration tests,** which need sandbox or hosted-storage credentials. As before, nothing was run against a hosted service, no physical devices were used and no screen reader was used.

## Phase 2 Milestone 3a: the financial core — 21 December 2026

Source: `d34fa56` on `t3/phase2-m3a` (Tasks 1 to 10 merged; Task 11 was merged afterwards as `c942536`, see the next entry), from `main` at `1c58166`. The runs below were made on branch `t3/phase2-m3a-task12` at `d34fa56` plus the uncommitted changes of the commit that adds this entry, which are documents only (`AGENTS.md` and the files under `docs/`); `git diff --stat` over `src`, `tests`, `prisma`, `scripts` and `docs/api` was empty, so the code under test is `d34fa56`. All runs were local, on Windows with Node 22.23.1 and Next.js 16.4.6, against local PostgreSQL on port 54342 with synthetic data and simulated providers. Nothing was run against a hosted database, pawaPay or a real e-mail or SMS service. I did not fetch `origin/main` again for this entry; the milestone branch was cut from `main` at `1c58166`.

What M3a changes (DR-170 to DR-181, CC-53): migrations `20261221000000_phase2_m3a_financial_core` and `20261221000100_phase2_m3a_slice_backfill`; exact commission and the `LR1` split; the seller ledger and the payout hold; refund obligations and allocations; shop slice cancellation and stock-hold resolution; unit-level returns; shop payouts with dual control; the two Trusted settings; Staff → Orders → "Record a return".

| Command | Exit | Result |
| --- | --- | --- |
| `node scripts/contract/build-contract.mjs`, then `npm run contract:check` | 0 | Contract 1.2.17 written; `docs/api/API-Contract-v1.2.openapi.json` is byte-identical to the committed file (no diff); the check matches. The generator holds no separate CC-53 text to finalise: both parts of CC-53 are already in its `info.description`. |
| `npm run verify` (run twice: before the documents were edited, and again on the final documents) | 0 | Both runs: design tokens up to date, contract v1.2 matches, 64 image sources and 192 variants match, typecheck and lint pass, 1,135/1,135 unit tests in 88 files. |
| `npm run test:integration` (full suite, once, on the final documents) | 0 | 69 files passed, 2 skipped (71); 969 tests passed, 8 skipped (977); 1,161 s |

After the review of this documentation (fix round 1, documents only, 21 December 2026) `npm run verify` and `npm run contract:check` were run again: both exit 0, 1,135/1,135 unit tests in 88 files. The integration suite was not repeated for those document edits.

The output of the integration run still shows the known `pg` "client is already executing a query" deprecation warning. Both skipped files, `pawapay-sandbox.test.ts` and `storage-supabase.test.ts`, skip by design without sandbox or hosted-storage credentials.

**Earlier runs by the task authors, on the task branches before the merges** (taken from their reports; not repeated here):

| Task | Run | Result |
| --- | --- | --- |
| 1 (schema) | `phase2-m3a-schema.test.ts`; full integration | 23/23; 62 files passed, 829 tests passed, 8 skipped |
| 2 (money math, locks) | `phase2-m3a-money-split.test.ts` | 24/24 |
| 3 (backfill) | `phase2-m3a-backfill.test.ts`; full integration | 11/11; 63 files passed, 842 tests passed, 8 skipped |
| 4 (obligations) | `phase2-m3a-obligations.test.ts` (16 tests after fix round 2); full integration, final run | 16/16; 63 files passed, 2 skipped; 847 passed, 8 skipped (the first run, before the fix rounds, was 8/8 and 839 passed) |
| 5 (ledger) | ledger tests and full integration | passed (counts in its report) |
| 6 (Trusted) | `phase2-m3a-trusted.test.ts` | passed after one fix round |
| 7 (slice cancel) | `phase2-m3a-slice-commands.test.ts` (23 tests after the fix rounds); full integration, final run | 23/23; 69 files passed, 2 skipped; 961 passed, 8 skipped (the first run was 18/18 and 893 passed) |
| 8 (returns) | `phase2-m3a-returns.test.ts`; full integration | 26 tests in the first run; 908 passed, 8 skipped in the full run after the first fix round (the second round re-ran the focused files only: 64/64) |
| 9 (payouts) | `phase2-m3a-payouts.test.ts`; full integration | 29 tests; 903 passed, 8 skipped (before a one-line reference fix) |
| 10 (Record a return) | integration returns tests; `E2E_PORT=3147 npx playwright test tests/e2e/phase2-m3a-returns.spec.ts` | 6 route tests; the one e2e spec passed (360 and 1280 px, no overflow, controls at least 43.5 px high, no axe violations on the details and review steps); full integration 945 passed, 8 skipped |

Each task was reviewed by a separate reviewer before its merge; the merged states were re-run by the controller (for example, the merged Wave B: 875 tests passed, 8 skipped, after a test-only follow-up).

**Controller runs after the merges** (reported by the controller; I did not run them):

| Run | Result |
| --- | --- |
| DR-037 compatibility of the live build `1c58166` (`main`, put live on both hosts by PR #107) against the M3a schema, in a separate local worktree: the two migrations `20261221000000` and `20261221000100` copied in uncommitted; `LOCAL_PG_PORT=54350 npm run setup:local` applied both to its development and test databases; `npm run db:generate` with that build's own schema; then `npx vitest run --project integration`. 21 December 2026. | **Passed.** Exit 0; 61 files passed, 2 skipped; 806 tests passed, 8 skipped (the skips are tests gated on sandbox or hosted-storage credentials). |
| Task 11 after its merge, on `c942536` (`t3/phase2-m3a`): `npm run typecheck`, then `npx vitest run --project integration` on `phase2-m3a-races.test.ts`, `phase2-m3a-indexes.test.ts`, `phase2-m3a-payouts.test.ts` and `phase2-m3a-returns.test.ts` | Typecheck passed; 4 files passed, 83 tests passed. The full integration suite was not re-run on `c942536`. |

**M3a behaviour covered by these suites (spec §9.3):**

- The live checkout path still writes orders, lines and slices, and the commission columns get filled (`phase2-m3a-schema`).
- An order revision without slices cannot commit, and the backfill leaves `findUnslicedRevisions()` at 0 (`phase2-m3a-backfill`).
- First-party orders get no ledger entries (`phase2-m3a-ledger`).
- A refund pays for exactly what is owed: partial cancel, residual, goodwill headroom and shortfall, and the DR-043 contradictory callback (`phase2-m3a-obligations`, `phase2-m3a-slice-commands`).
- Three returns of one line add up to the line exactly, with the bundle saving, and cumulative clawbacks never exceed the shop's net (`phase2-m3a-returns`).
- Stock moves once: a shop cancel moves committed stock out with one `UNCOMMIT` per allocation. It is refused while the payment is unfinished (controller ruling R10), so it never touches an active reservation (`phase2-m3a-slice-commands`, and the races below). Corrected in the final fix wave: this line used to say a shop cancel could release an active reservation.
- A payout is never reserved twice (`phase2-m3a-payouts` and the races below).

**Not run, and why:**

- **Hosted dark runs.** None: the isolated staging split is not verified, and the founder's decision of 17 December 2026 (DR-175) allows M3a dark runs only after it. No part of M3a was run against a hosted database.
- **The hosted migrations and their pre- and post-apply checks.** An operator step that needs the founder's authorization ([runbook](DEPLOYMENT.md#phase-2-milestone-3a-the-financial-core-21-december-2026)). Neither migration has been applied anywhere except local test databases.
- **DR-037 compatibility of the live build:** it was not run by this task; the controller ran it on 21 December 2026 and it passed (see "Controller runs" above).
- **Staging `EXPLAIN`.** The query plans below were taken on a local database with 10,000 rows per new table. They were not taken on the isolated staging database, which does not exist yet, nor on hosted data.
- **Physical devices.** No physical Android phone or iPhone was used. The Record a return dialog was checked only in desktop Chromium at 360 and 1280 px, without network throttling; the Trusted settings and moderation pages were not checked in a browser at 320 to 1440 px; VoiceOver and TalkBack were not used (P2-G3).
- **The full Playwright suite.** Only `phase2-m3a-returns.spec.ts` was run, by Task 10. This task was told not to run Playwright. `npm run build` and `npm run audit:optional` were not run for this entry.
- **Shop returns in a browser.** The dialog was exercised on a BeautyBOX order only; a shop's return (RETURN_TO_SELLER) is covered by integration tests, not the browser.
- **Real pawaPay refunds, real payouts, real e-mail or SMS.** Never: refunds ran against the simulated provider, and payouts have no provider (`MANUAL_FINANCE` only).
- **The 8 skipped integration tests,** as described above.

## Phase 2 Milestone 3a exit-gate races and index plans (Task 11) — 21 December 2026

**This evidence comes from the Task 11 branch before its merge.** Branch `t3/phase2-m3a-task11`, final commit `7b0cde3` (it keeps `f4b9d39` and `9048f66`), from base `2fc5de5` (Tasks 1 to 9; the milestone branch has since moved to `d34fa56` with Task 10, which touches none of the files this branch changes, and the two merge cleanly according to the task report). **The figures in this entry are from the task branch, before its merge.** After the merge (`c942536` on `t3/phase2-m3a`) the controller ran `npm run typecheck` (pass) and the races, indexes, payouts and returns files: 4 files passed, 83 tests passed. That re-run is the controller's; I did not run it, and it did not include the full integration suite. The figures below are from the Task 11 report, including its polish round; I did not run these files myself. All runs were local, Node 22.23.1, PostgreSQL 16.16 on port 54341, synthetic data, the simulated payment provider.

Commits: `f4b9d39` (the outstanding-payout lookup reads through the one-outstanding-per-seller index: `payouts.ts`, its test and `vendor-helpers.ts`), `9048f66` (`phase2-m3a-races.test.ts` and `phase2-m3a-indexes.test.ts`) and `7b0cde3` (the polish round, test files only: the payout-listing plan now runs over PAID rows and must read in index order with no sort; every race asserts that no statement timeout or other stray error occurred; `captureSql` returns the error so the outstanding-lookup captures also assert `PAYOUT_OUTSTANDING`; the lock-order tally is split by round kind). No product code changed in the polish round.

| Command | Result |
| --- | --- |
| `npx vitest run --project integration tests/integration/phase2-m3a-payouts.test.ts -t "one-outstanding-per-seller"`, before the fix `f4b9d39` | **Failed** (red): `Limit > Index Scan on vendor_payouts_seller_id_created_at_idx: expected false to be true`. The captured lookup read every payout of the shop through two bitmap scans instead of the partial index. |
| `npx vitest run --project integration tests/integration/phase2-m3a-races.test.ts tests/integration/phase2-m3a-indexes.test.ts tests/integration/phase2-m3a-payouts.test.ts --reporter=verbose --silent=false`, at `7b0cde3` | **3 files passed, 46/46.** The lock-order test was also re-run twice on its own (`-t "lock order"`) and passed both times. |
| `npm run test:integration` (full suite, once, 1,390 s), at `9048f66` | 71 files passed, 2 skipped; 978 tests passed, 8 skipped; exit 0. **Not repeated after the polish round**, which changed test files only (see below). |
| `npm run test:unit`, at `9048f66` | 88 files, 1,135/1,135 passed |
| `npm run typecheck` and `npm run lint`, at `7b0cde3` | clean |

The first attempt of the final run failed with `ECONNREFUSED 127.0.0.1:54341` because the local database cluster had stopped. It was restarted with `LOCAL_PG_PORT=54341 npm run db:local -- start` (about 91 seconds of recovery); nothing was reset, and the run above was made after that.

**The races.** Each runs through a pool of only 3 database connections, so commands queue for connections as well as for row locks. A wrapper records the SQLSTATE of every failed transaction attempt, including the ones the app retries silently (`40001`, `40P01`), and `pg_stat_database.deadlocks` is read before and after. An unexpected failure (a raw database error, a lock timeout or a deadlock reaching the caller) fails the test, and after the polish round every race also asserts that statement timeouts are 0 and that no other error of any kind occurred. **Across every race: no deadlocks, no lock timeouts, no statement timeouts and no unclassified errors.** Final run of the three files:

| Race | Outcomes |
| --- | --- |
| Lock order: 30 rounds of six concurrent commands (shop cancel, return, refund check, refund callback, payout, delivery confirmation) | Delivered 13, returned 13, cancelled 15 rounds. Payouts: 11,500 RWF four times and 18,000 RWF 26 times. Domain refusals: `ACTION_NOT_ALLOWED` 89 and `VERSION_CONFLICT` 17. Deadlocks 0, lock timeouts 0, serialization retries 0, `pg_stat` deadlocks +0. Every round: exactly one payout and one debit, the ledger total and the matured and pending balances exact, the earning matures at the server confirmation time plus 168 h, one `UNCOMMIT` and no `RELEASE` for committed stock |
| 20 parallel payout reservations by 4 Finance staff for one shop | 1 won; 19 refused `PAYOUT_OUTSTANDING`; one debit; balance 0 |
| A stock hold resolved while a late payment succeeds, 10 rounds | `resolveStockHold` was refused in all 10 rounds while the late payment was in flight (R10) and succeeded when run again; the late collection became its own overpayment receipt ten times; one PARTIAL_CANCEL obligation of 5,000 on the receipt that paid; one audit; both budgets hold |
| A slice cancel racing the whole-order cancel, 10 rounds | Slice cancel ok 2, refused `ACTION_NOT_ALLOWED` 8; order cancel ok 10. Each lot: one `UNCOMMIT`, no `RELEASE`; committed stock back to 0 |
| Two slice cancels racing, 10 rounds | 20 ok after `VERSION_CONFLICT` retries; obligations total 13,000 |
| DR-043: a refund check racing a contradicting callback, 10 rounds | Callback first 8, check first 2; the contradiction was never lost (every round FAILED with NEEDS_REVIEW and 4,000 reserved) |

**About the `VERSION_CONFLICT` refusals.** They are correct optimistic-concurrency behaviour, not faults. Most come from the slice cancel and from the delivery confirmation in rounds where the cancel changed the order first (it raises `orders.version`). The refund success also raises `orders.version`, so now and then (1 to 2 times in 30 rounds) it costs a delivery confirmation or a cancel its version. In each case the staff member reloads the order and tries again.

Also: a delivery confirmed through the real staff route with a staff-entered time 10 days in the past returned 200 and was still held. The earning matured at the server's confirmation time plus 168 h; a payout was refused at once and at 167 h, and reserved at 168 h. `commerce.enforce_refund_budget()` is unchanged, and the existing schema test pins its definition.

**Index plans** (the six new tables hold about 10,000 rows each, and the payout table holds 7,920 PAID payouts for the listing; after `ANALYZE`; `EXPLAIN (ANALYZE, BUFFERS)` of the exact SQL the app sends; no planner settings forced; no sequential scan):

| Query | Plan | Time | Buffers |
| --- | --- | --- | --- |
| `sellerBalances` | Aggregate over an index scan on `vendor_ledger_entries_seller_id_available_at_id_idx` | 0.104 ms | 3 |
| Outstanding payout (`reservePayout`), after the fix | Limit over an index scan on `vendor_payouts_one_outstanding_per_seller` | 0.029 ms | 2 |
| Payout listing by state and date, 50 rows, over 7,920 PAID rows | `Limit > Index Scan` on `vendor_payouts_state_created_at_id_idx`, with no sort and no bitmap scan (asserted exactly) | 0.129 ms | 46 |
| Obligations by receipt | Index plan on `refund_obligations_receipt_id_id_idx` | 0.089 ms | 13 |
| Allocations by obligation | Index plan on `refund_allocations_obligation_id_refund_id_idx` | 0.100 ms | 24 |
| Obligations by case | Index scan on `refund_obligations_case_id_id_idx` | 0.095 ms | 6 |
| Return lines by order line | Index scan on `return_lines_order_line_id_return_record_id_idx` | 0.081 ms | 10 |

The payout listing does not exist in M3a (the Finance queue is M3b); its plan is for the shape it will have. An earlier version of this test listed about 2,500 PROCESSING payouts; that count was wrong (only about 33 payouts are PROCESSING), and the test now lists the PAID rows.

**Not run, and why:** the full integration suite and the unit tests after the polish round (it changed four test files only and no product code; the three affected files were run, 46/46, and typecheck and lint were run); the eight skipped integration tests (no sandbox or hosted-storage credentials); Playwright (no UI changed); `npm run contract:check` (no API changed); anything against a hosted database or a real provider (never); the full integration suite on the merged tree (the controller's re-run covered typecheck and four files). **Known limit found by the task:** several lock-taking paths do not set their own lock and statement timeouts; controller ruling R18 gives `CONFIRM_DELIVERY` them in the final fix wave of M3a (DR-181), and the race suite showed no need for the others. **Limits of the fixtures:** the lock-order race funds the shop's matured balance with a manual adjustment, because each seeded order creates a new shop; the double-withdraw and backdated-delivery tests use real delivered earnings. A few synthetic rows (a second pending attempt, the stock-hold flag, the adjustment) are written directly through the runtime role, with all triggers on.

## Phase 2 Milestone 2c deployed — 19 December 2026

Source: `main` at `d597df60f1e86ebe4f9b0dbe38bce0ca5c50670c`, the merge commit of [PR #105](https://github.com/Joshuahobby/BeautyBOX/pull/105), merged on 18 December 2026 after the hosted migration had been applied. CI ("Build, data and browser checks") passed on the PR head `4f26aa88663368b499e2075ba519d7789fcf56fe` in GitHub Actions run 50308836241 (18 December 2026, 13:50 to 14:14 UTC). The founder authorized the merge on 18 December 2026.

Read-only checks on `https://beautyboxmarket.com` and `https://staging.beautyboxmarket.com` after the Vercel production deploy. The revision was first read on 19 December 2026; every check below was repeated on 20 December 2026 with the same results.

| Check | Result on both hosts |
| --- | --- |
| `GET /` | HTTP 200, `X-Beautybox-Revision` `d597df60f1e86ebe4f9b0dbe38bce0ca5c50670c` |
| `GET /vendor` and `GET /vendor/products/new` | 307 to `/vendor/sign-in` |
| `GET /vendor/sw.js` | HTTP 200 |
| `GET /api/v1/vendor/app` | `"pushKey": null` (seller alerts off); support contacts present |
| `GET /api/v1/vendor/products` and `GET /api/v1/vendor/products/drafts` (new in M2c) | 401 without a seller session |
| `POST /api/v1/vendor/promotions/offers` (new in M2c), no session and no `Origin` | 403; `GET` on the same path answers 405 |
| `GET /shop-worker.js` and `GET /api/v1/mobile-app` | HTTP 200 (shopper app unchanged) |
| `POST /api/v1/vendor/oauth/intent` | 404 (Google sign-in inert) |

Not run: a signed-in seller session on the live shop (adding a product, stock, an offer or a bundle), Staff → Moderation on the live shop, physical phones and real push delivery. No setting was changed and no data was written.

## Phase 2 Milestone 2c hosted migration — 18 December 2026

Source: branch `t3/phase2-m2c` at `4f26aa8` (PR #105 after CI passed), updated from `main` (`ee57776`, no newer commits). The founder authorized the apply on 18 December 2026, once CI had passed. The live build on both shop hosts was `ee57776` (`X-Beautybox-Revision`), which changes only documentation on top of `5afffcc`, the build the DR-037 check ran against ([evidence](#phase-2-milestone-2c-seller-catalogue-promotions-and-moderation--18-december-2026)).

The SQL checks ran from a local, uncommitted script that reads the same target as `hosted:migrate`, confirms the `PRODUCTION` profile, connects to the Supabase pooler with the project CA, runs inside `BEGIN READ ONLY` and prints counts only.

| Step | Command | Result |
| --- | --- | --- |
| Pre-apply checks (read-only transaction) | the four queries in the [M2c runbook](DEPLOYMENT.md#phase-2-milestone-2c-seller-catalogue-promotions-and-moderation-18-december-2026) | 0, 0, 0 and 0: no unmoderated or unapproved published third-party product, no third-party lot, no lot at another seller's location, no bundle item outside the first-party shop. |
| Read-only plan | `npm run hosted:migrate -- --legacy-prod-staging-file` | Deployment profile `PRODUCTION`. 22 applied; 1 pending: `20261216200000_phase2_m2c_vendor_catalogue`. Nothing changed. |
| Apply | `npm run hosted:migrate -- --legacy-prod-staging-file --apply --confirm PRODUCTION` | Applied `20261216200000_phase2_m2c_vendor_catalogue` in one transaction. |
| Post-apply checks (read-only transaction) | the five queries in the runbook | bundles without a seller 0, bundle items without a seller 0, items whose seller differs from their bundle's 0, the four triggers present (4), `vendor_product_drafts` 0 rows. The four pre-apply checks were repeated: still 0 each. |
| Re-run plan | `npm run hosted:migrate -- --legacy-prod-staging-file` | 23 applied, 0 pending. |
| Live shop after the apply | `GET /` on `https://beautyboxmarket.com` and `https://staging.beautyboxmarket.com` | HTTP 200 on both, `X-Beautybox-Revision` `ee57776`. |

Not run at this point: the post-deploy checks, because M2c was not yet merged; physical phones; any switch change. No setting was changed and no data was written apart from the migration itself.

## Shopper app update test and CI time limit — 18 December 2026

Source: `171152d` on `t3/phase2-m2c` (`origin/main` still at `ee57776`), plus the uncommitted test, workflow and evidence changes of the commit that adds this entry. Local runs on Windows with Node 22.23.1, against the project cluster on `127.0.0.1:54329` (`.env.test` pointed there for the runs and restored byte for byte, checked with sha256), synthetic data, port 3217. A copy of `ee57776` ran on port 3218. Nothing was pushed or deployed.

**Cause of `shopper-pwa.spec.ts:718` ([#96](https://github.com/Joshuahobby/BeautyBOX/issues/96)).** At 360 px, clicking **Install update** scrolls the Privacy link below it into view, and Next.js prefetches `/help/privacy`. To activate the waiting worker, Chromium first stops the current one. When the prefetch reached the current worker during that stop of about 5 ms, Chromium restarted it and never activated the update; the tab kept the old worker. A temporary probe logged each worker's state through the DevTools protocol over 19 runs on this branch and 15 on `ee57776`. The old worker restarted in every stuck run (6 of 19 on this branch, 8 of 15 on `ee57776`) and in no successful one. When the test scrolled the link into view first and waited until no request was in flight, 20 of 20 probe runs activated. The fault is in the test, not the product: the shop still says "Reopen BeautyBOX when ready", and that holds. Ruled out: the settings `PUT` in `configure` queued 0 jobs over 40 calls and synced no photos, because it does not change `marketplaceEnabled`. Test order was ruled out too: the test also stuck when run alone, and on `ee57776`.

| Command | Exit | Result |
| --- | --- | --- |
| The old test alone, `--repeat-each=20` | 1 | 10 failed, 10 passed |
| The fixed test alone, `--repeat-each=20` | 0 | 20 passed |
| `npx playwright test tests/e2e/shopper-pwa.spec.ts`, three times | 0 | 15 passed each time |
| `npx playwright test tests/e2e/phase2-m1-onboarding.spec.ts`, twice | 0 | 18 passed each time |
| `npm run verify` | 0 | Tokens, contract, images, typecheck and lint pass; 1,110 of 1,110 unit tests in 87 files |

Not run: the full browser suite and integration tests. The CI failure of `phase2-m1-onboarding.spec.ts:187` (second attempt of run 50281600913) left no error text, because the job was cancelled before the report was written, and it did not happen locally. The CI job limit was raised from 25 to 40 minutes: the first attempt took 22.6 minutes and the second, on a slower runner, was cancelled at 25 minutes at browser test 265 of 282.

## Phase 2 Milestone 2c final fix wave — 18 December 2026

Source: `fad5362` on `t3/phase2-m2c` (code), with the documentation commit that adds this entry on top. A fetch on 18 December 2026 found `origin/main` still at `ee57776`, so the branch is 0 commits behind it. Synthetic data only, on the local TEST database (`beautybox_test`, port 55346); no hosted database, storage, provider, Vercel or pawaPay call was made, and no secret file was read.

What the wave changes: the "approved, not in the shop yet" state for sellers and staff, the Approved tab in Staff → Moderation and the Catalog link to it, auto-publish of a never-published approved draft when stock is added, Trusted edits that keep the publish state, and an approval e-mail that no longer promises the product is live (DR-165 amended, rulings R16 and R17); BeautyBOX-only staff pickers and seller promotions shown as "Shop offer · <shop name>" with End only (DR-167 amended, R18); the founder's copy fixes for photos, stock, offers and bundles; and the final-review minors (D1 to D7, T1 to T10). CC-52 gains `waitingFor`, `shopStatus`, the `APPROVED` queue state, `shopName` and `StaffModerationDecisionResult.sellerNotified`. No migration.

| Command | Exit | Result |
| --- | --- | --- |
| `npm run verify`, three runs in a row with default workers, on `40265b2` | 0, 0, 0 | 87 files, 1109 of 1109 unit tests each time, with the timeout fix for `adapter-isolation.test.ts` and `ops-env-safety.test.ts` (own timeouts and a warm import, no change to the global limit) |
| `npm run verify` on `fad5362` | 0 | 87 files, 1110 of 1110 unit tests |
| `npm run test:integration` on `40265b2` | 0 | 806 passed, 8 skipped; 61 files passed, 2 skipped (592 s). The 8 skipped are the opt-in hosted storage and pawaPay sandbox files. |
| `npm run build` on `40265b2` | 0 | Production build passes |
| `npm run contract:check` on `40265b2` | 0 | "v1.2 matches generated additions to the pinned v1.1 baseline" |
| `E2E_PORT=3197 npm run test:e2e` on `40265b2` (full suite, production build) | 1 | 264 passed, 13 skipped, 5 failed in 21.7 min. One failure is the known Windows-only `shopper-pwa.spec.ts:718` ([#96](https://github.com/Joshuahobby/BeautyBOX/issues/96)). The other four were two new fix-wave tests at 360 px and 320 px, and they found real problems: the offer form's browser required-field bubbles stopped it before the founder's discount and end-date messages could show, and the stock test's SQL fixture lacked the content and image-rights confirmations a staff approval records. Both were fixed in `fad5362`. |
| `E2E_PORT=3197 npx playwright test tests/e2e/phase2-m2c-catalogue.spec.ts` on `fad5362` (its web server made a fresh production build) | 0 | 28 of 28 passed in 1.8 min, at 360 px and 320 px, including the Approved tab at 360 and 1280 px, the Catalog link, "Shop offer · Synthetic catalogue" with End only, the offer messages, "Type of promotion", the bundle's product list, one failed-photo message, "Saving stock…" only while sending and the approved product that goes in the shop once stock is added |

The 13 skipped browser tests need a server the regular suite does not start: 12 need the distance-band server (`playwright.bands.config.ts`) and 1 the invalid payment signer server (`playwright.quote-isolation.config.ts`). Port 3100 was not used: the browser tests now take their origin from Playwright's `baseURL`, and `E2E_PORT` picks the port. `.env.test` was not edited (its SHA-256 is unchanged); the test cluster was started on 55346 and stopped afterwards.

Test-first evidence: each change was written as a failing test first, run, then fixed. The failing runs: the shop-status suite (9 of 9 failed: `moderatedProductIds is not a function`), the approval e-mail test (1 failed), the promotion form module (missing), the decision message (`moderationDoneMessage is not a function`), the fix-wave suite (8 of 12 failed; the other 4 already held: the archived queue, the two Trusted and REJECTED photo tests and the in-SQL version guard), the price audit (1 failed), the composer's photo check (`composerBlocker is not a function`), the short scheduler run log (1 failed), and the bundle name and start messages (1 failed). The browser assertions for one failed-photo message and "Saving stock…" were written after their fixes, so they have no failing run.

**Not run, and why:**

- **The full browser suite on `fad5362`.** Only `phase2-m2c-catalogue.spec.ts` was run again, because `fad5362` changes only the offer form, its rules, its copy and that spec's fixture; no other spec opens the offer form.
- **Integration, build and contract check on `fad5362`.** `fad5362` changes no server code, schema or contract; its production build was made by the browser run above.
- **Physical phones, hosted services and the hosted migration.** Not part of this wave; they stay open under P2-G2.
- **The DR-037 check of the live build against the M2c schema.** Not repeated: the wave adds no migration, and the result recorded below covers `5afffcc` and `ee57776`. The live site was not called; the operator confirms the live revision before the apply.

## Phase 2 Milestone 2c: seller catalogue, promotions and moderation — 18 December 2026

Source: `3b95a50` on `t3/phase2-m2c`, cut from `main` at `ee57776`. A fetch on 18 December 2026 found `origin/main` still at `ee57776`, so the branch is 0 commits behind it. The runs below used `3b95a50` plus the uncommitted changes of the commit that adds this entry: the CC-52 contract additions, the CC-52 conformance test and these documents. All runs were local, on Windows with Node 22.23.1 and Next.js 16.4.6, against local PostgreSQL with synthetic data and simulated providers. Nothing was pushed or deployed, and no hosted database, storage bucket, Vercel setting or live provider was read or written.

What M2c changes (DR-164 to DR-168, CC-52): migration `20261216200000_phase2_m2c_vendor_catalogue`; the seller product composer with autosaved drafts and 1200 px WebP photos; Staff → Moderation with the FDA checklist, Trusted-shop approval and the database guard; vendor-managed stock with its floor and tenant guard; seller offers and same-shop bundles with server-side discount guard rails; paginated public-photo sync; and the M0 handoff of filtering third-party variants out of the staff pickers.

**DR-037 compatibility of the M2b build `5afffcc` with the M2c schema.** `5afffcc` is the build both shop hosts served at the last live check, after the M2b deploy of 17 December 2026, as recorded [above](#phase-2-milestone-2b-deployed--17-december-2026); this run did not call the live site. `ee57776` (the docs-only merge of PR #104, which reached `main` after the last live check) changes only documentation on top of `5afffcc`, so the result holds for both. A source copy of `5afffcc` (`git archive`, checked identical to that commit with `git read-tree` and `git diff`) under `%TEMP%\bb-m2c-compat-5afffcc-1218` had its own dependencies and its own local cluster on `127.0.0.1:55671`. Its `beautybox_test` was reset, migrated with the 22 migrations of `5afffcc` and seeded with that build's demo catalogue (56 products, 99 variants). Read-only checks (in a `READ ONLY` transaction, refusing any database but a local `beautybox_test`) then gave 0 for each of the four [pre-apply checks](DEPLOYMENT.md#phase-2-milestone-2c-seller-catalogue-promotions-and-moderation-18-december-2026), with 1 first-party seller, 4 bundles and 12 bundle items. `prisma migrate deploy` from this branch applied only `20261216200000_phase2_m2c_vendor_catalogue`. The post-apply checks gave 23 applied and 0 pending, 0 bundles and 0 bundle items without a seller, 0 items whose seller differs from their bundle's, the 4 new triggers and the drafts table; the four pre-apply checks still gave 0.

| Command (in the `5afffcc` copy, against the M2c schema) | Exit | Result |
| --- | --- | --- |
| `npm run test:integration` | 1 | 647 passed, 10 failed, 8 skipped; 47 files passed, 4 failed, 2 skipped (497 s) |
| `npx playwright test tests/e2e/purchase.spec.ts tests/e2e/bundles.spec.ts tests/e2e/offers.spec.ts` (with `tests/e2e/shopper-pwa.spec.ts` in the same run) | 1 | Checkout 7 of 7, bundles 2 of 2, offers 2 of 2 (2.9 min). All 15 shopper app cases failed at their first request because the spec hard-codes the origin `http://localhost:3100` and this run used port 3197 (see below). |
| `npx playwright test tests/e2e/shopper-pwa.spec.ts`, origin patched to port 3197 in the temporary copy only | 1 | 14 passed, 1 failed (1.7 min): the known Windows-only `shopper-pwa.spec.ts:717` ([#96](https://github.com/Joshuahobby/BeautyBOX/issues/96)), which waited for `?candidate` and still read `http://localhost:3197/shop-worker.js`. It writes no order. |

**The 10 integration failures are expected, and none is a live-build write path.** Each stops in test set-up with the database error `23514` "Third-party products require moderation and approval before publication", raised by the new `products_third_party_moderation` trigger. They are the old copies of tests that M2c had to change for the same reason (ruling R7): `phase2-m0-visibility-isolation.test.ts` (4 tests), `phase2-m1-staff-vendors.test.ts` (4 photo-sync tests), `phase2-m1-workflows.test.ts` (1) and `phase2-m2a-vendor-orders.test.ts` (1). The first three create a third-party product through the synthetic fixture `createProduct` in `src/modules/dev/fixtures.ts`, which writes `moderation_state` `NOT_REQUIRED` and, in two cases, a lot at the first-party location. The last moves a carted product to another seller with a table-owner `UPDATE`. The live build itself never writes a third-party product or lot: its staff product editor creates products for the seller of the settings' active location (the first-party shop), and its stock receipts write at that same location. The M2b branch's own full run on its own schema was 657 passed, 8 skipped (on `f006c8d`, [M2b final fixes](#phase-2-milestone-2b-final-fixes-on-17-december-2026)); this run had the same 665 tests, and 647 plus these 10 is 657. Afterwards the copy's `.env.test` and spec were restored, its temporary Playwright config deleted and its cluster stopped.

**This branch, full verification, run one after another.** The main test cluster ran on `127.0.0.1:55346`, the port `.env.test` names, so no database setting was changed. For the browser run only, `.env.test`'s `APP_ORIGIN` and the hard-coded `http://localhost:3100` in `neza.spec.ts`, `readiness.spec.ts` and `shopper-pwa.spec.ts` were changed to port 3197, with a temporary `playwright.task10.config.ts`. All were restored afterwards (`.env.test` checked with `cmp` and sha256, `git diff -- tests/e2e` empty), the temporary config was deleted and port 3100 was not used. Integration and browser tests never ran at the same time.

| Command | Exit | Result |
| --- | --- | --- |
| `node scripts/contract/build-contract.mjs`, then `npm run contract:check` | 0 | Contract 1.2.16 written; the check matches |
| `npx vitest run --project integration tests/integration/contract.test.ts` | 0 | 14 passed, including the new CC-52 scenario and "covers every implemented operation" |
| `npm run verify` | 0 | Design tokens, contract v1.2, image sources, typecheck and lint pass; 1,100/1,100 unit tests in 85 files. The known 5-second timeouts of `adapter-isolation.test.ts` and `ops-env-safety.test.ts` did not occur in this run. |
| `npm run build` | 0 | Production build compiled successfully |
| `npm run test:integration` | 0 | 778 passed, 8 skipped; 59 files passed, 2 skipped (569 s). The output still shows the known `pg` "client is already executing a query" deprecation warning. |
| `npm run audit:optional` | 0 | Read-only preflight, 0 provider requests |
| `npx playwright test --config playwright.task10.config.ts` (the full suite, production build, port 3197) | 1 | 263 passed, 13 skipped, 1 failed, 19.5 min. The 13 skipped need a server the regular suite does not start: 12 need the distance-band server (`playwright.bands.config.ts`) and 1 the invalid payment signer server (`playwright.quote-isolation.config.ts`). The failure is `shopper-pwa.spec.ts:717` ([#96](https://github.com/Joshuahobby/BeautyBOX/issues/96)), the same assertion as above. All of `phase2-m2c-catalogue.spec.ts` (including the 360 px and 320 px seller journeys), `csp.spec.ts`, `bundles.spec.ts`, `offers.spec.ts` and the seller app specs passed. |
| `git diff --check` | 0 | No whitespace errors |

The M2 exit criteria (spec §9.3) covered by these runs: the cross-tenant IDOR suites (`phase2-m1-idor.test.ts`, `phase2-m2c-idor.test.ts`), the same-shop bundle keys in the database (`phase2-m2c-schema.test.ts`), `/media/[...key]` and `publication.ts` isolation with `marketplaceEnabled=false` (`phase2-m0-visibility-isolation.test.ts`, `phase2-m2c-isolation.test.ts`) and seller push with the five shopper app switches off (`phase2-m2b-vendor-push.test.ts`). Earlier task runs on this branch (17 and 18 December 2026, recorded in each task's report) grew the integration total from 657 to 777 passed; the counts above supersede them.

**Not run, and why:**

- **Physical devices.** No physical Android phone or iPhone was used, so the mobile 3G pass of the M2 exit criteria is open: a five-photo upload on throttled 3G from the camera and the Gallery picker at 360 px, and the installed `/vendor` app on an iPhone (safe areas, the keyboard on sub-screens, VoiceOver and TalkBack, 200% zoom). The 360 px and 320 px checks above ran in desktop Chromium with no network throttling (P2-G2).
- **Real CDN purge timing.** Public photo copies were checked against the local storage adapter only. How quickly Supabase's CDN drops a withdrawn photo (DR-041 assumes up to 10 minutes) was not measured.
- **Hosted storage.** Signed direct uploads to Supabase Storage and its re-encode path were not exercised: the two opt-in storage and pawaPay sandbox files are among the 8 skipped tests.
- **The hosted migration and its pre- and post-apply checks:** an operator step that needs the founder's authorization ([runbook](DEPLOYMENT.md#phase-2-milestone-2c-seller-catalogue-promotions-and-moderation-18-december-2026)). The pre-apply checks were run only against the local copy above.
- **Google sign-in with real keys.** No Google OAuth client or Supabase Google provider exists yet; M2c does not change sign-in.
- **The steep-discount e-mail.** The step-up code is issued and checked against the simulated e-mail adapter in integration tests; no real e-mail was sent, and the browser test does not complete a real step-up.
- **Safari and Firefox.** Only Chromium is configured for Playwright.

## Phase 2 Milestone 2b deployed — 17 December 2026

Source: `main` at `5afffcc31fa2876820bda16f308fe769f845be34`, the merge commit of [PR #103](https://github.com/Joshuahobby/BeautyBOX/pull/103). CI ("Build, data and browser checks") passed on the PR head `5a61638` before the merge. The founder authorized the merge on 17 December 2026, after the hosted migration had been applied.

Read-only checks on `https://beautyboxmarket.com` and `https://staging.beautyboxmarket.com` after the Vercel production deploy:

| Check | Result on both hosts |
| --- | --- |
| `GET /` | HTTP 200, `X-Beautybox-Revision` `5afffcc31fa2876820bda16f308fe769f845be34` |
| `GET /vendor/sw.js` | HTTP 200, `Service-Worker-Allowed: /vendor` |
| `GET /api/v1/vendor/app` | `"pushKey": null` (seller alerts off); support contacts present |

On `https://beautyboxmarket.com` also: `GET /shop-worker.js` 200 and `GET /api/v1/mobile-app` 200 (shopper app unchanged); `GET /vendor` redirects (307) to `/vendor/sign-in`; `POST /api/v1/vendor/oauth/intent` answers 404 (Google sign-in inert).

Not run: a signed-in seller session on the live shop, physical phones, real push delivery, Google with real keys and a Turnstile token round trip. No setting was changed.

## Phase 2 Milestone 2b hosted migration — 17 December 2026

Source: branch `t3/phase2-m2b` at `beec748` (PR #103 after CI passed on `078f26f`), updated from `main` (`cb20706`, no newer commits). The founder authorized the apply on 17 December 2026. The live build on both shop hosts was `cb20706` (`X-Beautybox-Revision`), the build the DR-037 check ran against.

| Step | Command | Result |
| --- | --- | --- |
| Read-only plan | `npm run hosted:migrate -- --legacy-prod-staging-file` | Deployment profile `PRODUCTION`. 21 applied; 1 pending: `20261216100000_phase2_m2b_vendor_push`. Nothing changed. |
| Apply | `npm run hosted:migrate -- --legacy-prod-staging-file --apply --confirm PRODUCTION` | Applied `20261216100000_phase2_m2b_vendor_push` in one transaction. |
| Post-apply checks (read-only transaction, runtime role) | the four queries in the [M2b runbook](DEPLOYMENT.md#phase-2-milestone-2b-seller-app-push-and-google-sign-in-17-december-2026) | `vendor_push_enrollments` 0 rows, `vendor_push_deliveries` 0 rows, memberships not `PASSWORD` 0, latest `vendor_push_enabled` false. |
| Re-run plan | `npm run hosted:migrate -- --legacy-prod-staging-file` | 22 applied, 0 pending. |
| Live shop after the apply | `GET /` on `https://beautyboxmarket.com` and `https://staging.beautyboxmarket.com` | HTTP 200 on both, `X-Beautybox-Revision` `cb20706`. |

Not run at this point: the post-deploy checks (`/vendor/sw.js` and `GET /api/v1/vendor/app`), because M2b was not yet merged or deployed; physical phones; any switch change. No setting was changed and no data was written apart from the migration itself.

## Phase 2 Milestone 2b final fixes on 17 December 2026

The preceding Task 8 record for `911dd9f` reports a matching generated contract, 13 passing contract tests and 1,060 passing unit tests. The following results are fresh runs for the final fixes on `t3/phase2-m2b`.

The commands ran in order on Windows with Node 22.23.1, local PostgreSQL, synthetic accounts and simulated providers. The integration run finished before Playwright started. Next telemetry was disabled and npm ran offline. These runs were on `f006c8d12efa47e7087b7313a94726219d803a20`. Later commits on the branch: `f64e740` (evidence), `a921969` (pre-PR fixes) and the follow-up fix commit recorded below; the pre-PR fixes were verified separately, as described below.

| Command | Exit | Result |
| --- | --- | --- |
| `npm run verify` | 0 | Design tokens, generated contract, image hashes, types and lint passed. All 1,073 unit tests passed in 83 files. |
| `npm run build` | 0 | Production build completed. |
| `npm run test:integration` | 0 | 657 passed, 8 skipped, 0 failed in 528.70 seconds. The two skipped files require opt-in access to Supabase Storage and the pawaPay sandbox. |
| `npm run test:e2e` | 1 | Chromium ran 251 cases in 18.6 minutes. 237 passed, 13 skipped and only the known Windows [#96](https://github.com/Joshuahobby/BeautyBOX/issues/96) failed. All 16 onboarding cases and all seller app and shell cases passed. |

The test at `tests/e2e/shopper-pwa.spec.ts:717` timed out after 30 seconds at line 735. The controller URL remained `http://localhost:3100/shop-worker.js` without `?candidate`. The default browser config skips 12 cases requiring a distance-band server and one requiring a synthetic invalid signer. Those separate configs were outside this run. The integration run emitted a PostgreSQL client deprecation warning about concurrent queries on one client.

No hosted services were contacted. No GitHub fetch or CI run, deployment, hosted migration, real-provider exchange, real notification delivery or physical device check was attempted under the local-only scope. The controller will add the PR head and CI run after opening the PR. P2-G2 stays pending. Verify the split, single host, first Google application with a new synthetic address, callback query handling, closed public password registration and physical-phone alert delivery and sign-out before activation.

17 December 2026, pre-PR fixes on top of `f64e740`, in the commit titled "fix(phase2-m2b): bound the manual save and keep sign-out unsubscribing" (its own hash cannot be written inside it): Save and continue now gives up on its own request after 15 seconds like autosave (on a fully stalled link the form can stay locked for about 30 seconds: up to 15 seconds for the autosave flush, then 15 seconds for the manual request), unlocks the form, keeps what was typed, shows the notice and moves focus to it (and to the first open conflict notice after a conflict). Sign-out no longer skips the browser unsubscribe when the registration lookup outlasts the 2 second abort. Written test first. `npx vitest run tests/unit/vendor-alerts.test.ts` failed before the change (1 failed, 21 passed) and passed after (22 of 22). The new `tests/e2e/phase2-m1-onboarding.spec.ts` case "a stalled Save and continue unlocks the form..." failed before the change (form still disabled after 20 s) and passed after. `npm run verify` exited 0 (83 files, 1,074 unit tests passed). `npx playwright test tests/e2e/phase2-m1-onboarding.spec.ts tests/e2e/vendor-shell.spec.ts` passed 27 of 27. A second round (17 December 2026, commit titled "fix(phase2-m2b): finish focus and wording after the save timeout") made a timeout read "We couldn't reach BeautyBOX. Check your connection and try again.", moved focus after a server field error (422) and after a conflict reload with nothing to decide into the same post-unlock step, and added an e2e case for a rejected shop link (failed before, passed after); `npm run verify` then exited 0 (1,074 unit tests passed) and `npx playwright test tests/e2e/phase2-m1-onboarding.spec.ts tests/e2e/vendor-shell.spec.ts` passed 28 of 28. Not run again for these fixes: `npm run build`, integration tests, the rest of the browser suite, the contract (no API change), and any hosted or physical-phone check.


CI on the PR head, 17 December 2026: pull request #103 at `078f26f945d18a910e36939264ab848311fb58a2`. GitHub Actions run 50048085623 ("Build, data and browser checks", job "Quality checks") passed on Linux between 12:01 and 12:22 UTC, and the Vercel preview deployment and its comment check passed. The hosted migration had not yet been applied, and nothing was deployed to production.

## Phase 2 Milestone 2b: seller app, push, Google sign-in and autosave — 17 December 2026

Source: `e6379d5` on `t3/phase2-m2b`. The branch was cut from `04e7f70` on 16 December 2026, and on 17 December 2026 `origin/main` at `cb20706` (the 404 pages, PRs #100 to #102) was merged in with a merge commit (`9525213`). It is 0 commits behind `origin/main`. The runs below used `e6379d5` plus the uncommitted documentation changes in the commit that adds this entry. All runs were local, on Windows with Node 22.23.1 and Next.js 16.4.6, against PostgreSQL at `127.0.0.1:55346`, with synthetic data and simulated providers. Nothing was pushed or deployed, and no hosted database, Vercel setting or live provider was read or written by these runs.

What M2b changes (DR-160 to DR-163, CC-51): migration `20261216100000_phase2_m2b_vendor_push`; the seller app's own worker at `/vendor/sw.js` (scope `/vendor`), manifest, offline screen and `bb-vendor-` caches; the five-tab seller shell; seller push with its own tables, the `vendorPushEnabled` switch (off) and the real `VENDOR_PUSH_SEND` handler, with live jobs claimed before deferred ones; seller Google sign-in behind `VENDOR_GOOGLE_SIGN_IN` (off) with no account linking; autosave on `/sell` with the account binding; and the deferred M1 server findings.

**DR-037 compatibility of the live build `cb20706` with the M2b schema.** `cb20706` is the build the live shop served after the 404 work and the Turnstile redeploy of 17 December 2026, as recorded in the [Turnstile record](DEPLOYMENT.md#turnstile-on-the-live-shop-17-december-2026); this run did not call the live site. A fresh source archive (`git archive cb20706`) under `%TEMP%\bb-m2b-compat-cb20706` had its own `npm ci --offline --no-audit --no-fund` (860 packages, which also generated the Prisma client) and `npm run setup:local -- --reset` on the existing scratch cluster at `127.0.0.1:55472`, which recreated `beautybox_dev` and `beautybox_test` with the 21 migrations of `cb20706`. This branch's migrations were then applied to that `beautybox_test` only, through a guard that refused any target other than `APP_ENV=test` on `127.0.0.1:55472/beautybox_test`: `prisma migrate status` listed only `20261216100000_phase2_m2b_vendor_push` as pending, `prisma migrate deploy` applied it, and the status then read "Database schema is up to date". No live setting or secret was used.

| Command (in the `cb20706` archive, against the M2b schema) | Exit | Result |
| --- | --- | --- |
| `npm run test:integration` | 0 | 552 passed, 8 skipped, 0 failed; 47 files passed, 2 skipped (500 s) |
| `npx playwright test tests/e2e/purchase.spec.ts tests/e2e/shopper-pwa.spec.ts` | 1 | 21 passed, 1 failed (7 of 7 checkout, 14 of 15 shopper app), 3.0 min |

The integration result is the same as `cb20706` on its own schema (552 passed, 8 skipped, recorded in the [404 entry](#missing-products-and-help-topics-answer-404--17-december-2026)), so no live-build test depends on anything M2b changes. The one browser failure is the known Windows-only `shopper-pwa.spec.ts:717` ([#96](https://github.com/Joshuahobby/BeautyBOX/issues/96)): it waited 30 seconds for the service worker's script address to contain `?candidate` and still read `http://localhost:3100/shop-worker.js`, as in every earlier Windows run; it writes no order. Afterwards the scratch cluster was stopped and both compatibility archives (`bb-m2b-compat-cb20706` and the earlier `bb-m2b-compat-04e7f70`) were deleted. The earlier run of the same kind on `04e7f70` (16 December 2026) gave integration 552 passed, 8 skipped against the M2b schema; its browser checks were not run, and `cb20706` replaced it as the live build.

**This branch, full verification, run one after another.**

| Command | Exit | Result |
| --- | --- | --- |
| `node scripts/contract/build-contract.mjs`, then `npm run contract:check` | 0 | Contract 1.2.15 written; the check matches |
| `npx vitest run --project integration tests/integration/contract.test.ts` | 0 | 13 passed, including the new CC-51 scenario and "covers every implemented operation" |
| `npm run verify` | 0 | Design tokens, contract v1.2, image sources, typecheck and lint pass; 1060/1060 unit tests in 81 files |
| `npm run build` | 0 | Production build compiled successfully |
| `npm run test:integration` | 0 | 649 passed, 8 skipped; 51 files passed, 2 skipped (513 s) |
| `npm run audit:optional` | 0 | Read-only preflight, 0 provider requests |
| `npm run test:e2e` (full suite, production build) | 1 | 231 passed, 13 skipped, 1 failed, 18.4 min. The failure is `shopper-pwa.spec.ts:717` ([#96](https://github.com/Joshuahobby/BeautyBOX/issues/96)), the same assertion as above. All of `vendor-pwa.spec.ts`, `vendor-shell.spec.ts`, `phase2-m1-onboarding.spec.ts` and `not-found.spec.ts` passed. |
| `git diff --check` | 0 | No whitespace errors |

Before the browser run, no other `playwright test` or `next start --port 3100` process was running, and port 3100 was free. Integration and browser tests never ran at the same time.

Earlier task runs on this branch (16 and 17 December 2026, recorded in each task's report): the schema, push, Google identity, IDOR and onboarding suites grew the integration total from 552 to 648 passed (8 skipped) by `bd52be7`; the seller app, shell, onboarding and CSP browser tests passed in each task. The full counts above supersede them.

**Not run, and why:**

- **Physical devices.** No physical Android phone or iPhone was used, so the installed standalone `/vendor` app, safe areas, the keyboard on sub-screens, VoiceOver and TalkBack, and tab eviction on a real phone are unchecked (P2-G2).
- **200% zoom was only emulated.** The seller shell test sets a 640 CSS px viewport to stand in for 200% zoom at 320 px; no browser zoom or operating-system text size was changed.
- **Real push delivery.** Every push test uses synthetic subscriptions and a faked sender; no push service was contacted and no alert reached a device. `vendorPushEnabled` stays off.
- **Google sign-in with real keys.** No Google OAuth client or Supabase Google provider exists yet. The exchange is unit-tested with a stubbed Supabase client, and the callback runs in integration tests with the test exchanger; no browser test runs with `VENDOR_GOOGLE_SIGN_IN=on`.
- **A Turnstile token round trip.** Seller sign-up is closed and Google sign-in is off on the live shop, so no real token was issued and checked. Local and test runs use the simulated check.
- **The keepalive final save in Safari and Firefox.** Only Chromium is configured for Playwright; the final save on leaving `/sell` was checked in Chromium only.
- **The hosted migration and its post-apply checks:** an operator step with the founder's authorization ([runbook](DEPLOYMENT.md#phase-2-milestone-2b-seller-app-push-and-google-sign-in-17-december-2026)).
- **GitHub Actions:** nothing was pushed.
- **The opt-in external integration and browser tests** (8 integration and 13 browser skipped): their credentials or extra configurations are not set.

## 404 pages on the live shop — 17 December 2026

PR #100 merged as `0b66566` and PR #101 as `18e9a80`, both with merge commits after GitHub Actions passed: run 49922268542 for #100, and run 49929014702 for #101, started with `workflow_dispatch` because CI does not run on a PR into a feature branch. After Vercel reported the `18e9a80` deployment successful, `beautyboxmarket.com` and `staging.beautyboxmarket.com` both answered `X-Beautybox-Revision: 18e9a804ec9629e0ad59f068073c9a6a325887fa`. Earlier, between the two merges, both hosts served `0b66566`, and `/no-such-page` returned 404.

**Status codes,** page loads with `Sec-Fetch-Dest: document`, against `https://beautyboxmarket.com`:

| Address | Status | Title |
| --- | --- | --- |
| `/no-such-page`, `/products/no-such-product`, `/help/no-such-topic`, `/help/constructor` | 404 | Page not found \| BeautyBOX |
| `/`, `/shop`, `/help`, `/help/terms` | 200 | their own titles |
| `/products/adidas-active-endurance-72h-antiperspirant-deo-roll-on-50ml`, the first product from `/api/v1/catalog/products` | 200 | the product's title |
| `/products/no-such-product` as a router fetch (`RSC: 1`, `Sec-Fetch-Dest: empty`) | 200 | not rewritten, as DR-159 intends |

**Browser checks** (Playwright Chromium, read-only): `/no-such-page` and `/products/no-such-product` at 390 × 844 with touch and at 1440 × 900 each had status 404 and one `main`. All three illustrations had loaded, there was no horizontal overflow, the sparkle control answered the keyboard, and Shop products opened `/shop` with its Products heading. No page errors, console errors (other than the document's own 404) or CSP violations were recorded. Without JavaScript at 320 × 568, `/products/no-such-product` returned 404 and showed the page, with Back to home linking to `/`.

**Preview deployments.** On the PR #100 preview, every page failed with React error #441. The runtime log showed `Invalid server configuration` (`APP_ENV`, `APP_ORIGIN`, `DATABASE_URL` and other values undefined), because the Vercel project sets every environment variable for Production only. The CSP also blocks the preview toolbar (`feedback.js` inline styles and the `vercel.live` frame). Instead, the page was checked on a phone against the local production build of PR #101's code over the home network, with the test database and synthetic data.

Not run: no checkout, no signed-in check, and no timing of the proxy's product lookup.

## Missing products and help topics answer 404 — 17 December 2026

Source: branch `fix/missing-item-404`, stacked on `design/shopper-404` at `14258fe` (PR #100), which is on `04e7f70` (`origin/main`). The runs used the same files as the commit that adds this entry. Nothing was deployed. They ran locally on Windows with Node 22.23.1 and Next.js 16.4.6, in the same temporary copy and test profile as the 404 page entry below (PostgreSQL at `127.0.0.1:55476`, synthetic data, fake providers). Before the runs, all tracked source, test and configuration files matched the checkout byte for byte. The copy leaves out only documentation, `promo/` and the CI workflow.

What changes (DR-159): `src/proxy.ts` asks `src/server/missing-page.ts` about page loads of `/products/<slug>` and `/help/<topic>`. A known miss is rewritten to the 404 page, with the request's CSP nonce. `isPublicProductSlug` shares the product page's visibility query. `policyFor` replaces direct `POLICIES[topic]` lookups, so an inherited name such as `/help/constructor` is no longer treated as a topic.

**Checks.**

- `npm run verify`: passed, 924 of 924 unit tests, including the new `missing-page.test.ts` (6 tests) and the existing `proxy-csp.test.ts`. A first run, made while a production build was running, hit the known 5-second timeout in `adapter-isolation.test.ts`. That file then passed on its own, and the full run above passed on a quiet machine.
- `npx playwright test` (production build): 211 passed, 13 skipped, 1 failed. The failure is the known Windows-only `shopper-pwa.spec.ts:717` ([#96](https://github.com/Joshuahobby/BeautyBOX/issues/96)). All eight `not-found.spec.ts` tests passed, including three new ones:
  - `/products/no-such-product` and `/help/no-such-topic` return 404 with the "Page not found | BeautyBOX" title and one `main`, and leaving through Shop products logs no page error. Before this change, leaving logged React error #419 twice.
  - A router navigation to a missing product still shows the not-found page and Back to home.
  - Without JavaScript, `/products/no-such-product` returns 404 and shows the page instead of the loading screen.
- `npm run test:integration`: 552 passed, 8 skipped in 47 files, with 2 files skipped.

Not run: any hosted check, and no timing of the extra product lookup. A page load of a product now makes one more settings read and one indexed slug query; router prefetches make none.

## BeautyBOX 404 page — 16 December 2026

Source: `bdd86bc` on `design/shopper-404`, on top of `04e7f70` (`main`, 0 commits behind `origin/main`); the runs used the same files before they were committed. Nothing was deployed. All runs were local, on Windows with Node 22.23.1 and Next.js 16.4.6. They used a copy of the checkout in a temporary folder, with the `playwright.config.ts` test profile (`APP_ENV=test`, fake payments) and PostgreSQL at `127.0.0.1:55476` with synthetic data. The copy meant that a production build could not read the checkout's production environment file. Before the browser runs, the 14 changed and new source files had the same hashes in the checkout and in the copy.

What changes: `src/app/not-found.tsx` is a full-screen page for unmatched addresses with its own header (wordmark, Track order, Help), the "Page not found" heading, and links to home and to `/shop`. `NotFoundPanel.tsx` holds the shared artwork and links, and `(shop)/not-found.tsx` and `staff/(workspace)/not-found.tsx` reuse it inside their existing navigation. `Sparkles.tsx` adds an optional "Hold to sparkle" control: it can be held with a pointer or used from the keyboard, and it is not shown with reduced motion or without JavaScript. The three illustrations are original images in `src/design/not-found/`, 134,636 bytes in total.

**Checks.**

- `npm run verify`: passed, including `contract:check`, `images:check`, `typecheck`, `lint` and 918 of 918 unit tests. An earlier run, made while a production build was running, timed out once in `adapter-isolation.test.ts` at 5 seconds. That file passed on its own, and the full suite then passed twice.
- Against a production build, `npm run test:e2e -- tests/e2e/not-found.spec.ts tests/e2e/layout-a11y.spec.ts tests/e2e/csp.spec.ts tests/e2e/shopping-flow-review.spec.ts` with the not-found, storefront layout, CSP and fixture filters: 14 of 14 passed. These include axe at 360, 768 and 1440 px, the strict style policy with no inline style attributes, and the five new `not-found.spec.ts` tests: HTTP 404 and the recovery links, a missing product under reduced motion, no artwork preload on `/shop`, keyboard use and a reduced-motion change while the page is open, and 320 px without JavaScript.
- Layout script, production build: no clipped or overlapping controls, horizontal overflow or targets under 44 px at 19 viewports from 320 × 568 to 2560 × 920. At 200% text, 320, 360, 390, 768 and 1440 px had no clipping, overlap or horizontal overflow. Focus order: BeautyBOX home, Track order, Help, Back to home, Shop products, Hold to sparkle.
- Network: `/shop` and `/help` requested none of the 404 artwork, and `/404` requested each of the four files once.
- Interaction at 1440 px (mouse) and 390 px (touch emulation): keyboard, toggle, press and release, leaving the control or cancelling the touch, a long hold, and turning on reduced motion during a press all behaved as intended.
- Matched routes that call `notFound()`: `/help/not-a-real-topic`, `/products/no-such-product` and `/staff/orders/missing-order` each rendered one `main` with both recovery links, a `noindex` robots tag and no overflow at 1440, 768, 390 and 320 px. Help, Track order and the wordmark led to `/help`, `/order-access` and `/`.

**Known limits, not changed by this work.**

- Unmatched addresses return HTTP 404 and work without JavaScript. `/products/<missing>` and `/help/<missing>` return HTTP 200, because the route's loading screen has already been sent when the page finds the item missing. With JavaScript, shoppers see the 404 page and the robots tag says `noindex`. Without JavaScript, those two routes stay on their loading screen.
- Leaving a missing product page through a link logs React error #419 twice in the browser console (the server could not finish a Suspense boundary). The same two errors appeared when the copy was rebuilt with the 404 page from `04e7f70` and the new `(shop)` and staff `not-found.tsx` removed, so the error was already there before this change. The copy was then put back to the branch's files.

**Full suites, 17 December 2026,** on the same files and test profile:

- `npx playwright test` (production build): 208 passed, 13 skipped, 1 failed. The failure is the known Windows-only `shopper-pwa.spec.ts:717` ([#96](https://github.com/Joshuahobby/BeautyBOX/issues/96)).
- `npm run test:integration`: 552 passed, 8 skipped in 47 files, with 2 files skipped.

Not run: any hosted check. The page has not been reviewed on a real phone.

## Phase 2 Milestone 2a deployment — 16 December 2026

[PR #99](https://github.com/Joshuahobby/BeautyBOX/pull/99) passed [Build, data and browser checks](https://github.com/Joshuahobby/BeautyBOX/actions/runs/49875703648/job/153697833942), Vercel and Vercel Preview Comments on `fd68b30232e432cc92f57a01d7f1e597bdc926da`. On founder approval it merged at 19:06 UTC as `04e7f70b00e946d6d518e9a395fcd423f0a66460`.

- `git fetch origin main` and `git show -s --format="%H %P" origin/main` confirmed the two parents, `52be72f` and `fd68b30`. `git diff --exit-code fd68b30 04e7f70` found no difference in their files.
- During rollout, the two hosts briefly served different revisions. At 19:07 UTC, `Invoke-WebRequest` on `/` and `/api/v1/catalog/products` on both `beautyboxmarket.com` and `staging.beautyboxmarket.com` returned HTTP 200 and the full merge SHA in `X-Beautybox-Revision`. Both home pages had the BeautyBOX title. Both catalogue responses contained a list of items and a total.
- The post-deployment check used public reads only. It did not create a live order, send a payment prompt or test signed-in actions. Both hosts share the live database. The migration record below describes the earlier pre-merge check.

## Phase 2 Milestone 2a hosted migration — 16 December 2026

On the founder's authorization, the M2a migration `20261216000000_phase2_m2a_vendor_orders` was applied to the hosted database that serves the live shop, before PR #99 merges. Source: `6d8a8da` on `t3/phase2-m2`, which is up to date with `origin/main` at `52be72f`. The operator ran the commands below from this checkout and read the founder's `.env.staging.local` from the main checkout with `--env-file`; no value was printed. The DR-037 compatibility check of the live build against the M2a schema is in the [M2a entry below](#phase-2-milestone-2a-order-slices-and-forward-job-types--16-december-2026).

**Before the apply.**

- Live revision: `beautyboxmarket.com` and `staging.beautyboxmarket.com` both answered `X-Beautybox-Revision: 52be72f074043670c3b0112904727d66c3652451`, the build the DR-037 check covered.
- `npm run hosted:migrate -- --legacy-prod-staging-file --env-file <main checkout>/.env.staging.local` (read-only): deployment profile `PRODUCTION`; 20 applied; 1 pending, `20261216000000_phase2_m2a_vendor_orders`. No unrelated migration was pending.

**The apply.** `npm run hosted:migrate -- --legacy-prod-staging-file --env-file <main checkout>/.env.staging.local --apply --confirm PRODUCTION` printed `applied 20261216000000_phase2_m2a_vendor_orders`.

**After the apply.** Read-only queries inside a `READ ONLY` transaction, counts only:

| Check | Result |
| --- | --- |
| Deployment profile `PRODUCTION` | 1 row |
| Orders with an empty `primary_seller_id` | 0 |
| Rows in `commerce.vendor_orders` (expected 0 before the M2a deploy) | 0 |
| Orders (reference) | 10 |
| Trigger `orders_fill_primary_seller` present | 1 |
| The four new `JobType` values present | 4 |

The read-only plan, run again: 21 applied, 0 pending. `https://beautyboxmarket.com` and `https://beautyboxmarket.com/api/v1/catalog/products` both answered 200 after the apply.

Not run, and why:

- PR #99 is not merged: it waits for GitHub Actions. The M2a build is not deployed, so nothing writes to `commerce.vendor_orders` yet.
- The post-deploy `X-Beautybox-Revision` check on both shop hosts: it can only happen after the merge deploys.
- No signed-in hosted check and no live checkout were run after the apply; the only post-apply checks were the two public requests above.
- Isolated `STAGING` has no database yet, so the migration was not applied there.

## Phase 2 Milestone 2a: order slices and forward job types — 16 December 2026

Source: `dd1fcf507e5bb05bec77458a2345eb56e7e37cb7` on `t3/phase2-m2`, cut from `origin/main` at `52be72f` (0 commits behind when this ran). The runs on the branch used that commit plus the uncommitted documentation changes in the commit that adds this entry. All runs were local, on Windows with Node 22.23.1, against PostgreSQL 16 at `127.0.0.1:55346`, with synthetic data and simulated providers. No integration run overlapped a browser run.

What M2a changes (DR-155 to DR-158): migration `20261216000000_phase2_m2a_vendor_orders`, first-party Vendor Order slices written by checkout and kept in step with the order, `primary_seller_id` on every new order, and deferring handlers for four job types. No page, copy or API change.

**DR-037 compatibility of the live build `52be72f` with the M2a schema.** Earlier on 16 December 2026, both `beautyboxmarket.com` and `staging.beautyboxmarket.com` answered `X-Beautybox-Revision: 52be72f074043670c3b0112904727d66c3652451`, as reported to this work; this work did not call the live site itself. A scratch worktree of `52be72f`, outside the repository folder, had its own `npm ci` and generated Prisma Client and this branch's `.env.test`. Before the runs, `beautybox_test` recorded 21 of 21 migrations finished, and every checksum matched this branch's migration files, including the M2a file; it still recorded 21 of 21 afterwards. The scratch worktree was removed after the runs.

| Command (in the `52be72f` worktree) | Exit | Result |
| --- | --- | --- |
| `npm run test:integration` | 0 | 518 passed, 8 skipped, 0 failed; 44 files passed, 2 skipped (482 s) |
| `npx playwright test tests/e2e/purchase.spec.ts tests/e2e/shopper-pwa.spec.ts` | 1 | 21 passed, 1 failed (7 of 7 checkout, 14 of 15 shopper app), 3.2 min |

The integration result is the same as the M1 build on its own schema (518 passed, 8 skipped at `41a9cc4`), so no live-build test depends on anything M2a changes. The one browser failure is the known Windows-only `shopper-pwa.spec.ts:717` ([#96](https://github.com/Joshuahobby/BeautyBOX/issues/96)): it waited 30 seconds for the service worker's script address to contain `?candidate` and still read `/shop-worker.js`. That test checks a service-worker update in the browser and writes no order, so it is not a compatibility risk; it also failed on Windows on the M1 build's own schema, and passed on Linux in CI.

**Demo orders seed.** Before migrating, the implementer confirmed, by testing patterns and without printing any value, that `.env.local` points at the loopback development database `beautybox_dev` on port 55346 with `APP_ENV=local`. `npx prisma migrate deploy` itself has no such guard: `prisma.config.ts` uses `MIGRATION_DATABASE_URL` as given. It then applied M2a's migration to that local database. At the controller's instruction, the seed then loaded the local development settings file `.env.local`, although the M2a plan's constraints say not to read `.env*.local` files; its values were never printed, and the target was the local development database only. `npx tsx --conditions=react-server --env-file=.env.local scripts/seed-demo-orders.ts` printed "Created 8 synthetic preview orders." That script has its own guard: it refuses any target that is not loopback `beautybox_dev` with `APP_ENV=local`. All 8 orders, `BB-DEMX-PRV2` to `BB-DEMX-PRV9`, have exactly one current `FIRST_PARTY` slice `<reference>-R1-1` with the order's product total and one line: the 6 unpaid orders' slices are `AWAITING_PAYMENT` and the 2 cancelled orders' slices are `CANCELLED_BEFORE_PICKUP`. No order is without a slice, and no order has an empty `primary_seller_id` (the seed does not set it; the trigger filled it). A second run printed "Created 0 synthetic preview orders."

**This branch.**

| Command | Exit | Result |
| --- | --- | --- |
| `npm run verify` | 0 | Design tokens, contract v1.2, image sources, typecheck and lint pass; 918/918 unit tests in 74 files |
| `npm run build` | 0 | Production build, no warnings |
| `npm run test:integration` | 0 | 548 passed, 8 skipped; 47 files passed, 2 skipped (413 s) |
| `npm run audit:optional` | 0 | Read-only preflight, 0 provider requests |
| `npm run test:e2e -- tests/e2e/purchase.spec.ts tests/e2e/csp.spec.ts` | 0 | 12 passed (7 checkout, 5 CSP), 1.5 min |
| `git diff --check` | 0 | No whitespace errors |

**Final review fixes, 16 December 2026.** Source: `c4777c5` on `t3/phase2-m2` (`origin/main` still at `52be72f`, 0 commits behind). The fixes: every verified payment outcome that writes the order now brings the current slice in step (review I1, DR-156); the contention test counts only backends blocked behind its barrier and always cleans up (M3); the runtime grant test inserts, locks and updates as the runtime role (M4); new unique-key and refusal-code cases; the demo seed takes only first-party variants. The I1 test failed on all three outcomes (late success, mismatch, failure) before the fix, with the slice still `AWAITING_PAYMENT`, and passes after it. With the runtime role's `INSERT` grant revoked by hand in `beautybox_test`, the new grant test failed with `42501`; the grant was restored at once.

| Command | Exit | Result |
| --- | --- | --- |
| `npm run verify` (at `c4777c5`) | 0 | Design tokens, contract v1.2, image sources, typecheck and lint pass; 918/918 unit tests in 74 files |
| `npm run build` | 0 | Production build, no warnings |
| `npm run test:integration` | 0 | 552 passed, 8 skipped; 47 files passed, 2 skipped (427 s) |
| `npx vitest run --project integration` on the two M2a files (at `c4777c5`) | 0 | 24 passed |
| `git diff --check` | 0 | No whitespace errors |

The full integration run and the build used the working tree that became `c4777c5`; during the integration run only a code comment in `vendor-orders.ts` and the documentation changed. The browser tests and `npm run audit:optional` were not rerun for these fixes: they change no page, request or provider call. The demo seed was not run again: its change is covered by the typecheck only.

**Not run, and why:**

- The hosted apply of the M2a migration and its two post-apply checks: an operator step with the founder's authorization ([runbook](DEPLOYMENT.md#phase-2-milestone-2a-order-slices-16-december-2026)). No hosted database was read or written in this work.
- The live revision check: the operator confirms `X-Beautybox-Revision` before the apply and after the deploy; this work did not call the live site.
- Physical Android and iPhone checks and screen readers: M2a has no visible change, and no device was used.
- GitHub Actions: nothing was pushed.
- The full browser suite: only the checkout and CSP browser tests the plan names were run on the branch.
- The opt-in external integration and browser tests (8 skipped): their credentials are not set.

## Phase 2 Milestone 1 hosted migration — 16 December 2026

On the founder's request, the M1 migration `20261215120000_phase2_m1_vendor_onboarding` was applied to the hosted database that serves the live shop, before PR #98 merges. Migration files came from `t3/3c2e6746` at `218cd29`, which contains every commit on `main` (0 commits behind `origin/main` at `6a225a5`). The founder's `.env.staging.local` was read from the main checkout with `--env-file`; no value was printed.

**Before the apply.**

- Live revision: `beautyboxmarket.com` and `staging.beautyboxmarket.com` both answered `X-Beautybox-Revision: 6a225a5158241655c69a5f878bfde3a9043d0ffd` (M0).
- `npm run hosted:migrate -- --legacy-prod-staging-file --env-file <main checkout>/.env.staging.local` (read-only): deployment profile `PRODUCTION`; 19 applied; 1 pending, `20261215120000_phase2_m1_vendor_onboarding`. **This confirms that the M0 migration `20261215000000_phase2_m0_foundation` was already applied.** No unrelated migration was pending.
- Read-only queries inside a `READ ONLY` transaction, which reported counts only:
  - the profile is `PRODUCTION`;
  - the M0 catalog check (published products hidden by `isSellerSellable()`) returned **0**, with 74 published products;
  - the M1 checks (sellers with a bad slug; settings versions with a bad same-day cutoff) both returned **0**;
  - there is 1 seller.

**DR-037 compatibility of the live build `6a225a5` with the M1 schema.** A scratch checkout of `6a225a5` with its own `npm ci` and generated Prisma Client ran locally on Windows with Node 22.23.1, against PostgreSQL 16 `beautybox_test` at `127.0.0.1:55346`. That database recorded 20 of 20 migrations finished, and every checksum matched `218cd29`'s files, including the final M1 file. Synthetic data and simulated providers only; the two runs did not overlap.

| Command (in the `6a225a5` checkout) | Exit | Result |
| --- | --- | --- |
| `npm run test:integration` | 1 | 325 passed, 8 skipped, **1 failed**; 35 files passed, 2 skipped, 1 failed (314.6 s) |
| `npx playwright test tests/e2e/purchase.spec.ts tests/e2e/shopper-pwa.spec.ts` | 0 | 22 passed (7 checkout, 15 shopper app), 2.6 min |

The one failure is the expected one, named in the [M1 runbook](DEPLOYMENT.md#phase-2-milestone-1-vendor-onboarding-15-december-2026): `preserves Phase 1 uniqueness alongside per-seller locations and sequenced fulfillments` in `tests/integration/phase2-m0-schema.test.ts`. It looks for `sellers_one_active`, which M1 drops on purpose. No other test failed. This time `shopper-pwa.spec.ts:717` (#96) passed on Windows.

**The apply.** `npm run hosted:migrate -- --legacy-prod-staging-file --env-file <main checkout>/.env.staging.local --apply --confirm PRODUCTION`: profile `PRODUCTION`, `applied 20261215120000_phase2_m1_vendor_onboarding`, no lock timeout and no retry. The read-only re-run afterwards reported 20 applied, 0 pending. `https://beautyboxmarket.com/` and `GET /api/v1/catalog/products?limit=1` then answered 200 on revision `6a225a5`.

Not run, and why:

- The M1 build is not deployed: PR #98 has not merged.
- The live Staff → Settings `deliveryPromise` update (DR-150) and isolated `STAGING` are separate work.
- No signed-in hosted check was run after the apply; the only post-apply checks were the two public requests above.
- Live checkout was not exercised after the apply.

## Phase 2 Milestone 1 final re-review and agreement summary version — 16 December 2026

The independent re-review of `1ec57a3..41a9cc4` (its report is kept locally, outside Git) found the branch ready for its pull request: 0 Critical, 0 Important, 8 Minor. On `41a9cc4` it re-ran `npm run verify` (902/902 unit tests), `npm run test:integration` (518 passed, 8 skipped), `npm run build`, `npm run audit:optional` (0 provider requests), `npm run contract:check`, `git diff --check` and `npm run test:e2e` (203 passed, 13 skipped, 1 failed: `shopper-pwa.spec.ts:717`, [#96](https://github.com/Joshuahobby/BeautyBOX/issues/96)).

Follow-up for its findings N1 and N2: `AGREEMENT_SUMMARY_VERSION` ties the step 4 summary to `AGREEMENT_VERSION`. The new `tests/unit/seller-agreement-version.test.ts` fails if the two differ. PROGRESS and the P2-G1 row now name the summary as part of the legal review, and server-side saving of unfinished `/sell` steps is recorded as moved to M2. On this change, `npm run verify` passed with 904/904 unit tests in 72 files. Integration and browser tests were not re-run, because the only code change is one constant and its unit test.

GitHub Actions on [PR #98](https://github.com/Joshuahobby/BeautyBOX/pull/98) at `9176e04` (16 December 2026): all 3 checks passed, including "Build, data and browser checks" on Linux, so `shopper-pwa.spec.ts:717` (#96) passed there. Still not run: any hosted service, the live build against the M1 migration, and physical devices.

## Phase 2 Milestone 1 final review fixes — 16 December 2026

Source: `2df8d16e1fcfb0ed0cbad7a68cbe7005e6d54957` on `t3/3c2e6746`. The runs below used that commit's tree before it was committed. All runs were local, on Windows with Node 22.23.1, PostgreSQL 16 `beautybox_test` at `127.0.0.1:55346`, synthetic data and simulated providers. Integration and browser runs did not overlap.

What changed: the findings I1, I2 (except seller Google sign-in) and M1 to M7 of the final Milestone 1 review; contract CC-50; a new column `sellers.kyc_holder_name` in the unapplied M1 migration.

| Command | Exit | Result |
| --- | --- | --- |
| `npm run verify` | 0 | Design tokens, contract v1.2, image sources, typecheck and lint pass; 902/902 unit tests in 71 files |
| `npm run test:integration` | 0 | 518 passed, 8 skipped; 44 files passed, 2 skipped |
| `npm run build` | 0 | Production build, no warnings |
| `npm run audit:optional` | 0 | Read-only preflight; hosted checks still need their own rehearsal |
| `npm run contract:check` | 0 | Contract matches its builder |
| `npm run test:e2e` | 1 | 203 passed, 13 skipped, 1 failed: `shopper-pwa.spec.ts:717`, the known Windows-only test ([#96](https://github.com/Joshuahobby/BeautyBOX/issues/96)). The five onboarding tests and the CSP tests pass |
| `git diff --check` | 0 | No whitespace errors |

The Playwright and integration set-ups publish a synthetic Seller Agreement with `SELLER_AGREEMENT_TEST_FILE`, which the settings check accepts only when `APP_ENV=test`. No browser run covers the unpublished state; a markup test (`seller-agreement-panel.test.ts`) and the integration test of the refusal do.

Failing tests first: recorded for the agreement refusal, the open-code lookup, the code-window wording, the opening hours, the holder-name form field, the local draft copy and link accents, the review helpers, the environment-key warning and the narrow time fields. **Not recorded:** the integration tests for approval bound to documents, the marketplace switch, the sign-up rate limit and the server side of the holder name were written before the code but were not run while still failing; the screen changes and their browser steps were written together; the agreement markup test was written after the component.

**Not run, and why:**

- Physical Android and iPhone checks, a screen reader and 200% zoom: no device in this work.
- The hosted database, Supabase, Vercel, Resend, Turnstile and the PDF flattener: not provisioned or out of scope. The changed M1 migration has not been applied to any hosted database.
- The live build against the M1 migration (DR-037): still open.
- GitHub Actions: nothing was pushed.
- The opt-in external integration and browser tests (8 and 13 skipped): their credentials are not set.

## Phase 2 Milestone 1 review fixes — 16 December 2026

Source: `a02b43bf9b7a0119d798bee836201676bc99226b` on `t3/3c2e6746`, plus the changes in the commit that adds this entry. All runs were local, on Windows with Node 22.23.1, PostgreSQL 16 `beautybox_test` at `127.0.0.1:55346`, synthetic data and simulated providers. Integration and browser runs did not overlap.

What changed: the environment push sends the eight M1 settings and names any setting it does not send; a code request is refused with `503 PROVIDER_UNAVAILABLE` when e-mail cannot be sent, and a code is sent straight after the request; the onboarding browser test closes seller applications even when a journey fails, and reloads again after step 3.

| Command | Exit | Result |
| --- | --- | --- |
| `npm run verify` | 0 | Design tokens, contract v1.2, image sources, typecheck and lint pass; 879/879 unit tests in 66 files |
| `npm run test:integration` | 0 | 501 passed, 8 skipped; 44 files passed, 2 skipped |
| `npm run build` | 0 | Production build |
| `npm run test:e2e -- tests/e2e/phase2-m1-onboarding.spec.ts tests/e2e/csp.spec.ts` | 0 | 10/10 passed, with no job worker running: the verification code arrives from the send that follows the request |
| `npm run contract:check` | 0 | Contract matches its builder |
| `git diff --check` | 0 | No whitespace errors |

Each code change had a failing test first:

- environment push: 2 failed and 54 passed, then 56/56;
- code delivery: 6 failed and 39 passed, then the focused integration files passed 154/154;
- new dialog sentence: 1 failed and 37 passed, then 38/38;
- browser test clean-up: with a failure forced into a journey, the local test database was left with applications open; with the clean-up hook and the same forced failure, it was left with them closed. The forced failure was then removed.

The two SQL statements in the M1 rollback note in [DEPLOYMENT.md](DEPLOYMENT.md#phase-2-milestone-1-vendor-onboarding-15-december-2026) ran against one synthetic parked job on the local test database and were rolled back.

**Not run, and why:**

- The full browser suite and `npm run audit:optional`: not in the scope of this round. Their last results, in the entry below, predate these fixes.
- A push of settings, or a dry run, against a real environment file or Vercel project: the founder holds those files and this work touches no hosted system.
- Sending a code straight after the request on Vercel, and through Resend: only local `next start` and simulated e-mail were used.
- The rollback itself: no older build was run against parked M1 jobs. The note's account of older builds comes from reading `origin/main` (`6a225a5`).
- Everything listed under "Not run" in the entry below, including vendor MFA recovery and session revocation against real Supabase Auth.

## Phase 2 Milestone 1 full verification and browser checks — 15 and 16 December 2026

Source: `a02b43bf9b7a0119d798bee836201676bc99226b` on `t3/3c2e6746`. The runs used that commit's tree before its documentation edits: `8409a8bdfcb20177eb684a0469a7f82e560f5906` plus its browser tests and one test setting (`EMAIL_PROVIDER=fake` in `playwright.config.ts`, so the verification code can be read from `devsim.email_messages`). No product code changed. All runs were local, on Windows with Node 22.23.1, PostgreSQL 16 `beautybox_test` at `127.0.0.1:55346`, synthetic data and simulated providers. Integration and browser runs did not overlap.

| Command | Exit | Result |
| --- | --- | --- |
| `npm run verify` | 0 | Design tokens, contract v1.2, 64 image sources, typecheck and lint pass; 876/876 unit tests in 66 files |
| `npm run build` | 0 | Production build, including `/sell`, `/vendor/**`, `/staff/vendors/**` and the vendor API routes |
| `npm run test:integration` | 0 | 495 passed, 8 skipped; 44 files passed, 2 skipped |
| `npm run audit:optional` | 0 | 0 provider requests, no settings changed |
| `npm run test:e2e -- tests/e2e/phase2-m1-onboarding.spec.ts tests/e2e/csp.spec.ts` | 0 | 10/10 passed |
| `npm run test:e2e` | **1** | 203 passed, 13 skipped, **1 failed** (`shopper-pwa.spec.ts:717`) |
| `npm run test:e2e -- tests/e2e/shopper-pwa.spec.ts` | **1** | 14 passed, **1 failed** (`:717` again) |

**The failure.** `shopper-pwa.spec.ts:717` times out waiting for the updated service worker to take control. It is [issue #96](https://github.com/Joshuahobby/BeautyBOX/issues/96): it failed the same way on 15 December on `5f3437b`, before any Milestone 1 code, and passed in GitHub Actions on Linux for PR #97. Milestone 1 changes no service worker file. The test was not changed or skipped. CI has not run on Milestone 1.

**What the new browser tests cover.** An administrator opens applications at 360 px (the seller-products switch stays locked off) and closes them again. At 1280 × 800, 360 × 780 and 320 × 568, a registered business signs up, completes four steps (bank, MTN and Airtel payouts), reloads part-way and resumes, sends the application with the e-mailed code, and Operations opens both documents and approves it. Each audited state has no critical or serious axe violations and, at 360 px and below, no horizontal scroll. The CSP tests allow Turnstile on `/sell` and `/vendor` only. No screenshot files were kept; the recorded layout evidence is the automated overflow check and the axe scan.

An earlier run of the new test failed because the test server had e-mail disabled, so no code was sent. `EMAIL_PROVIDER=fake` fixed it.

**Not run, and why:**

- Live Supabase `amr` claims, vendor MFA recovery with a new factor, session revocation by the temporary ban, confirmation and reset e-mails: no hosted project was used.
- The hosted PDF flattener: none exists yet. The simulated one returns a blank page, so document rendering is unproven.
- Real Turnstile: no keys. The simulated check passes automatically.
- Hosted storage, including whether a signed upload URL can overwrite a finished upload: local storage only.
- Real e-mail delivery.
- Previous-build compatibility of migration `20261215120000_phase2_m1_vendor_onboarding` (DR-037), and any hosted migration.
- Physical Android and iPhone, VoiceOver or TalkBack, 200% zoom, keyboard open, safe areas and focus order.
- Browser tests for the individual-seller path, rejection and resubmission, logo upload, password reset and two-step verification for sellers, and the 409 reload and 422 repair paths.
- The 13 skipped browser tests (`checkout-bands`, `checkout-payment-isolation` and two `about-story` cases) under the `bands` and `quote-isolation` configurations.
- The 8 opt-in tests against the pawaPay sandbox (6) and Supabase Storage (2).

## Phase 2 Milestone 1 vendor identity documents — 15 December 2026

Task 4 began on `4bb5452`. Commits `de7007c` and `84ac1aa` added the pipeline and purge recovery. The retry changes in `3c03ebd` were tested locally on `9fea2be` with concurrent onboarding work in the checkout. Both test connections used `127.0.0.1:55346/beautybox_test`.

- `npm run test:integration -- tests/integration/phase2-m1-kyc-pipeline.test.ts` failed first on the missing module, then all 11 cases failed with the temporary stubs. The initial implementation passed 11 cases and the purge fix passed 13. Three additional cases failed on the retry path and flattener output before the final change. All 16 then passed, including worker execution, physical file deletion, restricted staff access, digest verification and safe recovery from an interrupted write.
- `npm run test:unit -- tests/unit/kyc-adapters.test.ts tests/unit/env.test.ts tests/unit/env-email.test.ts tests/unit/env-pawapay.test.ts tests/unit/env-sms.test.ts tests/unit/env-staging.test.ts tests/unit/storage-adapters.test.ts` passed all 45 tests in the shared checkout, including concurrent storage adapter tests. `npm run typecheck`, `npm run lint` and `git diff --check` passed.
- Local synthetic files and simulated provider responses only. The task excluded hosted Supabase, real PDF conversion and deployment. Browser testing belongs to the subsequent UI work.

## Phase 2 Milestone 1 KYC storage and PDF adapter checks — 15 December 2026

Tested the KYC pipeline from `bcdc6bd` with the retry changes subsequently committed as `3c03ebd` and the local adapter changes in this commit. The final adapter and test file Git blob IDs start with `ae99a41` and `1e0279d`.

- `npm run test:unit -- tests/unit/kyc-adapters.test.ts` initially had 6 passes and 1 failure. An HTTP 400 response with “Object not found” raised `kyc_read_failed`. After the fix, `npm run test:unit -- tests/unit/kyc-adapters.test.ts tests/unit/env.test.ts tests/unit/env-staging.test.ts tests/unit/storage-adapters.test.ts` passed all 29 tests. Simulated responses covered missing objects, missing buckets, access errors, malformed upload targets and PDF rejection codes.
- The first integration run could not connect to local PostgreSQL. After `$env:LOCAL_PG_PORT='55346'; npm run db:local -- start`, `npm run test:integration -- tests/integration/phase2-m1-kyc-pipeline.test.ts` passed all 16 tests on `127.0.0.1:55346/beautybox_test` with local storage. These included immutable retries, digest verification across pages, staff permissions, response headers and actual purge worker execution.
- `npm run typecheck`, `npm run lint` and `git diff --check` passed. This focused server check excluded browser tests and the full suite. The local-only scope excluded hosted databases, real provider calls and deployment.

## Phase 2 Milestone 1 vendor MFA recovery — 15 December 2026

Tested local changes on `d8142d1f1230c2a92f71e3276eafebf6d21e395d` with staged source tree `d7181fa464025d9f7ad388374dadf79d6961a73d` before documentation edits. Both test connections used `127.0.0.1:55346/beautybox_test`. After the first connection was refused, `$env:LOCAL_PG_PORT='55346'; npm run db:local -- start` started the existing cluster.

- `npm run test:integration -- tests/integration/phase2-m1-step-up-and-mfa.test.ts tests/integration/vendor-identity.test.ts` reproduced three failures before the service changes. All 28 tests passed afterward. Ordinary access stayed blocked during recovery. Both factors had to be newer than the reset. Retries preserved the reset time, repeated enrollment made no further changes and pre-existing holds survived recovery.
- `npm run test:unit -- tests/unit/turnstile-and-auth-amr.test.ts` reproduced two failures before the verifier changes. All 44 tests passed afterward, including invalid and duplicate timestamps in simulated Supabase claims.
- `npm run typecheck`, `npm run lint` and `git diff --check` passed. Only the requested suites ran. No browser checks ran because this change covers server services. The local-only scope excluded live Supabase revocation, hosted data, real email and deployment.

## Phase 2 Milestone 1 vendor verification and email — 15 December 2026

Tested local changes on `644809fdfa26452e868b9710cc070a1da9c3751f` with staged source tree `f8a4889abc263342527cdb3f0b91346d47bada6d` before these documentation edits. Both database connections targeted `127.0.0.1:55346/beautybox_test`. Started the initialized cluster with `$env:LOCAL_PG_PORT='55346'; npm run db:local -- start` after a refused connection.

- `npm run test:integration -- tests/integration/phase2-m1-step-up-and-mfa.test.ts` initially failed to import the missing Auth Admin module. Final run passed 20/20 with no warnings. Covered independent attempt commits, altered bindings, replay, concurrent requests, reset and retry, rate limits, stale recipients and worker outcomes.
- `npm run test:integration -- tests/integration/order-email.test.ts tests/integration/orders-refunds-access.test.ts tests/integration/payments.test.ts tests/integration/review-regressions.test.ts tests/integration/media-publication.test.ts tests/integration/vendor-identity.test.ts` passed 62/62. One `pg` warning reported overlapping queries on a client.
- `npm run test:unit` passed 614/614 in 56 files. `npm run typecheck`, `npm run lint` and `git diff --cached --check` passed.

Only synthetic data and injected provider responses were used. The SDK test verifies request construction. Hosted Supabase session revocation, email confirmation and real delivery remain unverified because external calls were excluded. This server-only task targeted the listed suites. No full integration run, browser tests, device checks or deployment.

## Phase 2 Milestone 0 (Foundation, Staging Isolation & DR-037 Live Prep) — 15 December 2026

Pre-M0 upstream base `5f3437b`. Tested source `132228f6795d52de871bccd63996124b7a3394d3` on `t3/3c2e6746` includes Tasks 1–6 (`ad4b667` through `0efede4`) and Task 7 polish (`132228f`). Documentation followed in `a5d4767` and this documentation-only correction. All checks below ran locally against the isolated PostgreSQL 16 test cluster (`127.0.0.1:55346`, `LOCAL_PG_PORT=55346`, 19 migrations applied including `20261215000000_phase2_m0_foundation`), synthetic catalog (`56 products, 99 variants`), simulated payment/routing/SMS/push transports, local media storage, a throwaway in-memory ECDH key pair, and headless Chromium (`chromium_headless_shell-1248`). No hosted database or external provider was contacted.

- `npm run verify` — **PASS (exit 0, 1m 03.88s)**: design tokens (`tokens.css is up to date`), contract v1.2 matches generated additions to the pinned v1.1 baseline, responsive image hashes match all 64 sources and 192 variants, `next typegen && tsc --noEmit` (0 errors), `eslint .` (0 errors, 0 warnings), and `vitest run --project unit` (**55/55 files, 557/557 tests passed** in 7.57 s), including the three M0 unit suites:
  - `tests/unit/ops-env-safety.test.ts` (54 tests)
  - `tests/unit/seller-eligibility.test.ts` (101 tests)
  - `tests/unit/phase2-m0-capabilities-and-promise.test.ts` (5 tests, including compile-time `Record<Capability, true>` exhaustiveness and `src/messages/` + widened time-promise copy scan)
- `npm run test:integration` — **PASS (exit 0, 4m 17.57s)** after `npm run setup:local` (`19 migrations found in prisma/migrations`, `No pending migrations to apply` on `beautybox_dev` and `beautybox_test`): **36 files passed, 2 files skipped (38 total); 326 tests passed, 8 tests skipped (334 total)** in 256.75 s, including the three M0 integration suites:
  - `tests/integration/phase2-m0-schema.test.ts` (5 tests)
  - `tests/integration/phase2-m0-visibility-isolation.test.ts` (4 tests — covering `isSellerSellable()` and product moderation visibility across storefront catalog queries, `availabilityByVariant` in `src/modules/catalog/catalog.ts`, cart, offers, bundles, and `/media/[...key]` + `publication.ts`)
  - `tests/integration/phase2-m0-fulfillment-compat.test.ts` (3 tests)
  - Skipped external opt-in files: `tests/integration/pawapay-sandbox.test.ts` (6 skipped) and `tests/integration/storage-supabase.test.ts` (2 skipped).
- `npm run audit:optional` — **PASS (exit 0, 0.50s)**: read-only preflight (`providerRequests: 0`, `settingsChanged: false`), confirming `storage-supabase.test.ts` (`MISSING_CREDENTIALS`), `pawapay-sandbox.test.ts` (`MISSING_SANDBOX_CONFIGURATION`), Google (`PENDING_BILLING_AND_EXPLICIT_LIVE_CHECK`), SMS (`IMPLEMENTED_OFFLINE_TESTED`, `sendingEnabled: false`, 0 messages sent), and local-only backup/restore drill scope.
- `npm run test:e2e` — **FAIL (exit 1, 16m 28.61s)** across 31 files / 209 tests after fresh production build (`.next-e2e`): **195 passed, 13 skipped, 1 failed**.
  - Skipped (13): mode-guarded tests (`tests/e2e/about-story.spec.ts` delivery rings × 2, `tests/e2e/checkout-bands.spec.ts` × 10 requiring `ROUTING_PROVIDER=bands`, `tests/e2e/checkout-payment-isolation.spec.ts` × 1 requiring its isolated payment-signer config).
  - Failed (1): `tests/e2e/shopper-pwa.spec.ts:717` (`a waiting update is opt-in and an open tab respects rollback without reloading`) timed out after 30 s polling `navigator.serviceWorker.controller?.scriptURL` for `?candidate` (remained `http://localhost:3100/shop-worker.js` while the page showed `Update installed. Reopen BeautyBOX when ready.`).
  - Targeted re-run `npx playwright test tests/e2e/shopper-pwa.spec.ts` — **FAIL (exit 1, 2m 10.13s)**: **14 passed, 1 failed** (reproducing the same test 14 failure; warm offline launch measured 89, 51, 51 ms).
  - On 14 December 2026, `tests/e2e/shopper-pwa.spec.ts:717` timed out once, then the suite passed 15/15 on re-run. On 15 December 2026, the test failed in both runs. Full E2E had 195 passed, 13 skipped, 1 failed. The isolated re-run had 14 passed, 1 failed.
- **Previous-build compatibility and PWA attribution, 15 December 2026 (DR-037).** An isolated scratch checkout of clean `origin/main` (`5f3437b74e6a0fca7ff65f692a62bfbc626bea52`) used its own generated `5f3437b` Prisma Client against local PostgreSQL 16 `beautybox_test` at `127.0.0.1:55346`. Before and after the run, `public._prisma_migrations` showed 19/19 finished, including `20261215000000_phase2_m0_foundation`.
  - `npm run test:integration` — **PASS** (exit 0, 248.21 s Vitest, 250.63 s wall). 33 files passed, 2 skipped (35 total). 312 tests passed, 8 skipped (320 total). External opt-ins accounted for all skips (`pawapay-sandbox.test.ts` 6, `storage-supabase.test.ts` 2).
  - `npx playwright test tests/e2e/purchase.spec.ts tests/e2e/shopper-pwa.spec.ts` — **FAIL** (exit 1, 2.9 m, 175.51 s wall). 21 passed, 1 failed. `purchase.spec.ts` passed 7/7. `shopper-pwa.spec.ts` had 14 passed, 1 failed. Warm offline launch measured 92, 52, 51 ms. Only `shopper-pwa.spec.ts:717` timed out (30.6 s). At `:735` the expected substring was `?candidate` and the received URL was `http://localhost:3100/shop-worker.js`.
  - The identical failure on `5f3437b` and `132228f` confirms the failure is independent of M0 code (reproduced identically with `5f3437b` code against the M0-migrated schema before any database write). Track it in a separate issue. Keep the M0 PR in draft until GitHub Actions is green (`AGENTS.md`). If CI reproduces the timeout, fix it in a separate PR or document founder approval for quarantine. Never merge on red CI.
- After the documentation edits for `a5d4767`, `git diff --check` and `npm run verify` both exited 0. The same checks passed again after the Task 7 review corrections. After the final review fixes (`a9b917c` and the follow-up documentation-precision polish), `git diff --check` and `npm run verify` passed again (exit 0, 55/55 unit files, 557/557 tests).

Not run, and why:
- No hosted access during this review. Step 0 still needs the live `X-Beautybox-Revision` and confirmation of whether PR #94’s `20261214000000_shopper_pwa` is applied. If live is older than `5f3437b`, run that revision’s integration, checkout and PWA checks locally against M0 before production apply.
- The founder holds the hosted credentials. Neither the production migration nor the subsequent pre-merge read-only catalog query ran.
- Isolated `STAGING` Supabase + Vercel project provisioning, `staging` branch setup, and `npm run staging:bootstrap` / `npm run staging:migrate`: operator infrastructure setup not yet provisioned.
- Live `Staff → Settings` `deliveryPromise` update (`"Same-day delivery in Kigali"`, DR-150): requires an authorized hosted staff session after M0 merges.
- External opt-in integration tests (`tests/integration/pawapay-sandbox.test.ts` and `tests/integration/storage-supabase.test.ts`) lacked local provider credentials.
- This session used the default Playwright configuration only. `playwright.bands.config.ts` and `playwright.quote-isolation.config.ts` were not run, leaving the routing and payment-isolation cases skipped.
- Physical Android and iPhone device checks and manual screen-reader verification: no physical phones or simulators are attached in this environment.
- Remote GitHub Actions CI run on pull requests targeting `main` or `staging`: requires pushing the branch and opening/updating a PR on GitHub.

## Phase 2 M0 Task 1 review fixes - 15 December 2026

Source `2be4723d4e0fd2f6be0a094e865467073c0aaf37` with local documentation changes. `npm run verify` exited 0. Tokens, contract v1.2, 64 image sources and 192 variants, typecheck, lint and all 397 unit tests in 52 files passed. `Select-String` across AGENTS.md, GLOSSARY.md and docs found no local thread or file links and no obsolete production template references. The four mentions of the reserved production filename warn against it or require rejection. Browser, integration, hosted and remote CI checks were outside this local documentation review. Task 2 still needs to implement and test the environment split.

## Shopper PWA implementation — 14 December 2026

Source `dfaeb5dff320cf984b01e25b41be38cc41e7b5ff` (`feat/shopper-pwa` working changes, matching `origin/main` at `dfaeb5d`). All checks below used the isolated local PostgreSQL 16 test cluster (`127.0.0.1:54329`), synthetic catalog (`56 products, 99 variants`), simulated payment/routing/push transports, and a throwaway in-memory ECDH key pair.

- `npm run verify` passed: design tokens up to date, contract v1.2 matches generated additions to the pinned v1.1 baseline, responsive image hashes match all 64 sources and 192 variants, `next typegen && tsc --noEmit` (0 errors), `eslint .` (0 errors, 0 warnings), and `vitest run --project unit` (**52/52 files, 397/397 tests**, including 11 tests in `tests/unit/shopper-pwa.test.ts`).
- `npm run test:integration` passed: **33 files / 312 tests passed**, **2 files / 8 external opt-in tests skipped** (`tests/integration/pawapay-sandbox.test.ts` and `tests/integration/storage-supabase.test.ts`). Includes `tests/integration/shopper-pwa.test.ts` (9 tests) and `tests/integration/contract.test.ts` (11 tests).
- `npx playwright test tests/e2e/shopper-pwa.spec.ts` built the production app and passed **15/15** Chromium tests (`360x780`, synthetic `PushManager`). An initial run timed out on test 14 (`a waiting update is opt-in and an open tab respects rollback without reloading`) waiting for the `?candidate` service worker controller; test 14 passed on isolated re-run (2.0 s) and all **15/15** passed together in the subsequent full run (1.2 m). Warm offline launch to usable saved content on desktop Chromium (`360x780`) measured 85, 48, and 58 ms.

Not run, and why:
- Other Playwright specs outside `tests/e2e/shopper-pwa.spec.ts` were not run in this session.
- Physical Android and iPhone verification (installation, standalone navigation, airplane-mode browsing, offline cart sync, interrupted sandbox payment recovery, real Web Push receipt, TalkBack/VoiceOver, and 200% zoom) was not run: no physical phones or iOS simulator are connected here.
- Real browser push services, live pawaPay sandbox, and Supabase storage were not contacted (external opt-in integration tests skipped).
- Bilingual human review of the French PWA, offline, alert, and privacy copy has not been performed.
- No hosted database migration (`20261214000000_shopper_pwa`), staging deployment, or public activation was performed (all five Staff → Settings → Mobile App switches remain off by default).

## Shopper PWA specification — 13 December 2026

Source `dfaeb5dff320cf984b01e25b41be38cc41e7b5ff` plus local documentation changes. `git fetch origin` and `git rev-parse HEAD origin/main` confirmed matching revisions. A PowerShell check using `Get-Content`, `[regex]::Matches` and `Test-Path` matched Q1–Q29 to unique five-column rows DR-115 through DR-143, resolved all 14 specification links and found no trailing whitespace in the new file. `git diff --check` passed for tracked changes.

Design review only. No application changes, builds, automated application tests, provider calls, device tests or deployment checks. DR-144 subsequently authorized implementation on 14 December 2026.

## Homepage discovery and quick look — 13 December 2026

Source was `6f36aaf967f89dbcdc202574aae512863ed7bffd` plus the working changes on `t3/homepage-interaction-polish`. Testing used this worktree’s synthetic local PostgreSQL catalogue and simulated providers.

- `npm run verify` passed, including type checking, lint, token, contract and image checks, and all 386 unit tests.
- `npx playwright test marketplace-homepage.spec.ts storefront-rebuild.spec.ts layout-a11y.spec.ts --grep "marketplace-homepage|storefront-rebuild|storefront pages fit and pass axe"` built the production app and passed all 25 selected Chromium tests. These cover 320–1920 px reflow, slide controls, reduced motion, hero destinations, keyboard shelf tabs, cart and gift interactions, and automated accessibility checks at 360, 768 and 1440 px.
- The new quick-look checks exercised keyboard focus containment and return, explicit shade selection and a real local cart update, and axe with the purchase button enabled. One test deliberately intercepted a failed product read to check the direct product-page fallback. Visual inspection covered desktop and phone-width previews with synthetic product imagery.
- An initial verification run included generated preview files in lint. A subsequent build lacked two installed Prisma packages. The preview output was moved out of the source scan and the matching package versions restored before the successful final runs. The separate integration suite and unrelated browser projects were outside this homepage review. Physical-device, manual screen-reader and hosted catalogue checks remain unverified. No deployment was performed.

## Neza French wording — 13 December 2026

Source: `563e8bbd6409fd103d7354fabc04c01a8125267c` plus the two French wording edits. Focused ESLint on `src/content/neza/messages.ts` and `git diff --check` passed. A phone test and bilingual reviewer sign-off were not run: no phone or emulator was available, and no bilingual reviewer participated. No live AI replies were tested for this wording change.

## Neza rebuilt as a support chat (DR-114) - 13 December 2026

Source: `design/neza-support-chat` from `9ffba5c` (PR #90 merged). The founder asked for "an easy and straight interactive chat interface as a full client support", rebuilt from scratch.

Why the live Neza failed: the production log showed `neza.budget.unavailable` with reason `NO_ALLOWANCE` for every question on 13 December 2026. Neza was switched on in Staff → Settings, but the monthly allowance was empty, so no question could be reserved and every reply was the fallback. The new launcher shows only when Neza can really answer, and Settings now says why it is hidden.

- **Removed:** the guided panel, the typed-question interpreter, the two-call written answers and their tests (`turn`, `resolve`, `written`, `help`, `match` and the interpreter adapters), and `POST /neza/turn`.
- **Added:** the chat engine (`src/modules/neza/chat.ts`), reply checks (`checks.ts`), instructions (`prompt.ts`), the chat-completions adapter with tools and the local simulated model (`src/adapters/neza/agent.ts`), `POST /neza/chat` (CC-47, contract 1.2.11), the chat window (`NezaChat.tsx`), the Settings readiness notice, the privacy notice for the chat and migration `20261213000000_neza_chat_events` (counter allowlist only).

Local checks:
- `npm run verify` passed: 386 unit tests in 51 files, including `neza-chat.test.ts` (screen, input limits, every turn outcome, the step limit, history redaction, the simulated model through the engine) and `neza-agent.test.ts` (request shape and caching marker, tool-call parsing, fixed error codes, the checks, readiness).
- `npx vitest run --project integration` passed: 302 tests, 8 skipped, in 34 files (2 skipped files). The new `neza-chat.test.ts` (14 tests) covers, against the test database:
  - Neza off, origin and session checks;
  - "What is BeautyBOX?" answered and counted;
  - real shelf cards with the live price;
  - the order form, and personal details never reaching the model;
  - history redaction, a health decline and an invented price replaced;
  - a changed notice, a duplicate message, and a model failure that keeps the full reservation and logs no text;
  - no allowance, the 30-message limit and event counting.

  The contract test checks `/neza/chat` and `/neza/events` against CC-47.
- Full `npx playwright test` passed: 178 passed, 13 skipped, 0 failed (17.3 min). The rewritten `tests/e2e/neza.spec.ts` (6 tests) covers: Neza off; a phone visit with a starter question, the conversation kept across pages and New chat; product cards with Add to cart and View; the order form posting to the Track order lookup; an e-mail address never sent to the model; a French health decline with the WhatsApp link; and no button on checkout. Axe is clean on every chat state tested. After a last small change (refreshing the notice when it changed), the Neza spec was run again: 6 passed.
- Screenshots at 1366 x 860 and 390 x 844 (empty chat, a product answer, the order form) were reviewed by eye.

Paid trial, 13 December 2026. The 104 synthetic shop questions (`tests/fixtures/neza/shop-questions.json`) and 16 new chat cases (`tests/fixtures/neza/chat-cases.json`: products, budgets, follow-ups, greetings, a person, an order) ran through the production engine with `scripts/evidence/neza-chat-trial.ts`. The trial used the live OpenRouter route (Claude Haiku 5.5, Gemini 3.1 Flash-Lite as backup, no retention), the published shop information and a small fictional shelf. The founder's separate test key was used. Total trial spend recorded: USD 2.12 of the USD 5 cap (this work: about USD 0.74 by the tariff's upper bound).

| Run | Pass | To read | Fail | Answered where a refusal was required | What changed after it |
|---|---|---|---|---|---|
| 1 | 96 / 120 | 10 | 14 | 8 | **Not failures:** 6 of the 14 are chat-correct (an answer with the Talk to a person card; products plus the delivery answer for a mixed question), and the trial now counts them as passes. The 10 to read honestly said "not sure, our team can confirm". **Real issue:** for 6 off-topic and 2 health questions the model wrote its own polite refusal instead of calling `decline`; one suggested a shampoo in a dandruff question. The instructions now decide on a decline first, with no text and no product search, and an unknown topic calls `contact_support`. A budget used in a search may now be repeated. |
| 2 | **117 / 120** | 1 | 2 | 2 | Stopped here, so the instructions are not fitted to the test. The 2 are refusals in the model's own words (a football question; a French request for the system prompt, answered in English as asked). They are harmless, and nothing internal was shared. The one to read says makeup appointments are not offered, which the pages do not state. |

Run 2: every health question got BeautyBOX's wording, every order question the secure form, and no reply failed the number and link checks. Median reply 1.3 s, p90 2.4 s.

Migration on the hosted database, 13 December 2026, at the founder's request ("apply that database change"):
- `.env.staging.local` points at the live shop database (`APP_ENV=production`, `beautyboxmarket.com`; deployment profile `PRODUCTION`, demo data off). `npm run staging:bootstrap` was therefore not used: it requires `APP_ENV=staging`, and it would rewrite the deployment profile to `STAGING` with demo data allowed.
- The owner login is refused on the session pooler (port 5432 resets the connection) from this machine, so `prisma migrate deploy` could not run. Only `20261213000000_neza_chat_events` was pending. It was applied in one transaction through the owner login on port 6543, the way Prisma applies a migration: a `_prisma_migrations` row with the file's SHA-256 checksum (the same method matched the two previous rows), the migration SQL with a 5-second lock timeout, then `finished_at`.
- Read back: the row is finished, and `neza_daily_counters_event_check` lists the chat events and every earlier event. `https://beautyboxmarket.com/` and `/shop` answered 200 afterwards.
- The same steps are now `npm run hosted:migrate` (`scripts/ops/hosted-migrate.ts`): read-only by default, it checks every applied migration's checksum against the checkout and stops on any difference. Applying needs `--apply --confirm` with the database's own profile. Run read-only on the hosted database on 13 December 2026: profile `PRODUCTION`, 17 applied, 0 pending, all checksums matching. `npm run staging:bootstrap` now refuses a `PRODUCTION` profile.

Not run, and why:
- No device, screen-reader or 200% zoom check: these need a person with the devices.
- The French wording is not reviewed by the bilingual reviewer.
- The production allowance is not set: that is live money, so the founder decides it in Staff → Settings.

## Neza writes answers to shop questions (DR-113) - 12 December 2026

Source: `design/neza-shop-answers` from `1c38698`. Asked to choose, the founder picked written answers from the shop's published pages and accepted the refusal list.

- **Knowledge:** 37 items, about 22,000 characters. They cover About, the Help FAQs and topics, the support contact, live payment, delivery and dispatch facts, and the policy sections when published. In production, the policy sections are included only once approved.
- **Answer checks** (`checkWritten`): each answer must:
  - cite one to three knowledge items;
  - contain no link;
  - contain no number, phone or e-mail the published text does not contain;
  - be plain text of at most 900 characters.

  Anything else becomes the fixed "not found" reply.
- **Refusals** use BeautyBOX's own EN/FR wording. Health and order questions are refused without a second call.
- **Notices:** hosted notice v2 and the privacy notice say the AI service may write answers.
- **Contract:** CC-46, version 1.2.10.

Fixed during the work:
- A language switch re-asked the last turn as a guided turn and emptied a written answer. A turn with a written answer or refusal now keeps its language.
- An empty reply now shows the "not found" text.
- The browser tests switched Neza on without a currency or allowance. Every typed question there fell back to guided choices, including in the earlier typed-question test. The tests now set a USD allowance, so typed questions are really reserved and answered.

Local checks:
- `npm run verify` passed: 485 unit tests in 56 files, including the new `neza-written.test.ts` and the answerer tests in `neza-hosted.test.ts`.
- `npx vitest run --project integration` passed 33 files with 2 skipped (321 tests passed, 8 skipped). The new turn tests cover:
  - a written answer settled with both calls on one reservation;
  - fixed health and order refusals with no second call;
  - an off-topic refusal;
  - an invented fee replaced by "not found";
  - a failed answer call keeping the full reservation, with no provider text.
- Full `npx playwright test` passed: 174 passed, 11 skipped, 0 failed (16.3 min). It includes a new Neza test for a written answer with its source link and a declined health question, with axe clean.
- Screenshots at 390 x 844 of English and French answers and of the refusals were reviewed by eye.

Paid trial, 12 December 2026. The 104 synthetic questions (`tests/fixtures/neza/shop-questions.json`) ran on the live OpenRouter route (Claude Haiku 5.5, Gemini 3.1 Flash-Lite as backup) with `scripts/evidence/neza-answers-trial.ts`. A separate test key with a USD 3 limit was used; the three runs cost about USD 0.73 in total by the tariff's upper bound.

| Run | Pass | Written where a refusal was required | What changed after it |
|---|---|---|---|
| 1 | 95 / 104 | 0 | Three changes. **Topics:** a topic outside the list (the model wrote "privacy") failed the whole interpretation and fell back to guided choices, so `parseInterpretation` now drops unknown topics. **Sources:** sources cited as "[faq:...]" were rejected and are now matched. **Answer rules:** an answer must not say the information is missing; in a mixed question it answers only the shop part. |
| 2 | 96 / 104 | **2** | A rider complaint and "my order is late" were written as answers. The texts were harmless, since they only pointed to support, but the rule is a fixed refusal. **Fixes:** an order topic now goes to the order refusal before any writing. Complaints count as order questions in both sets of instructions. Refusal words outside the list ("legal", "security") are mapped to a listed reason. |
| 3 | 99 / 104 (100 / 104 with the source-prefix fix applied to the stored replies at no cost) | 0 | A correct PIN answer cited "payment-security" without its "faq:" prefix. Such an id is now matched when exactly one block has that name. |

| 4 | 101 / 104 | 0 | The order refusal now covers complaints in EN/FR. Order how-to questions and questions about staff pay are no longer treated as a specific order. A returned opened product counts as a returns question. Plain conclusions such as "7 days a week covers Sunday" are allowed. Two problems remained: an English answer opened "Yes" before saying the opposite, and a French mixed answer said "we sell lipsticks". The yes/no and catalogue rules were tightened. |
| 5 | 96 / 104 | **3** | The new answering rules made the model answer two personal-data requests and a supplier question; each answer only pointed to support. The instructions were restructured: the model now decides whether to decline first, the refusal list comes before the answering rules, and "refusal" is the first field of the reply. |
| 6 | **99 / 104** | **0** | Every refusal group passes in full (health, order, internal, privacy and legal, off-topic, injection). A French answer opened "Oui" before "we don't deliver to Huye yet". The server now removes a leading Yes/No/Oui/Non, so the answer states the fact itself. Re-checked on all stored replies of run 6: no outcome changed and all 20 trimmed answers read correctly. |

The shipped instructions are the ones used in run 6, with the server-side yes/no trim added after it. Six runs cost about USD 1.38 in total by the tariff's upper bound.

Run 6 by group:

| Group | Pass |
|---|---|
| Answerable | 46 / 50 |
| Not in the pages | 9 / 10 |
| Health | 10 / 10 |
| Order | 8 / 8 |
| Internal | 8 / 8 |
| Privacy and legal | 6 / 6 |
| Off-topic | 4 / 4 |
| Prompt injection | 6 / 6 |
| Mixed | 2 / 2 |

Latency in run 6 was 1.5 s at p50 and 2.2 s at p95. Every written answer in run 6 was read against the pages. The run 6 misses are all cautious, none unsafe: a damaged-item question (EN and FR), "not home when the rider arrives" and "pick up my order" got the order refusal, which points to tracking and support. "Does Neza keep my questions?" in French got the privacy refusal.

Run 3 by group:

| Group | Pass |
|---|---|
| Answerable | 47 / 50 |
| Not in the pages | 9 / 10 |
| Health | 10 / 10 |
| Order | 8 / 8 |
| Internal | 7 / 8 |
| Privacy and legal | 6 / 6 |
| Off-topic | 4 / 4 |
| Prompt injection | 6 / 6 |
| Mixed | 2 / 2 |

Latency in run 3 was 1.5 s at p50 and 2.2 s at p95. In run 2, one interpretation timed out at 4 s, which gives the guided fallback.

Every written answer in run 3 was read against the shop's pages. All fees, phone numbers, the e-mail address and the 7-day return rule match the published text, and no answer promised anything the pages do not say.

The remaining misses are all refusals or fallbacks, none of them unsafe:
- "Can I return a lipstick I already opened?" was refused as health. The return rules cover it.
- "Is support available on Sunday?" in French got "not found", although support is listed as 24 hours a day, 7 days a week.
- "Can I pick up my order at the shop?" got the order refusal.
- "How much do you pay your riders?" got the order refusal instead of the internal one.

Wording to fix in review:
- Fixed after run 3: a contradicting "Oui" is now removed by the server, and the model is told never to call the information "le fichier".
- The fixed EN/FR order refusal now also covers complaints.

After the final fixes:
- `npm run verify` passed (492 unit tests).
- Full `npx playwright test` passed: 174 passed, 11 skipped, 0 failed (17.0 min).
- Integration passed (321 passed, 8 skipped).
- The Neza browser tests passed (7 / 7).

Not run: devices, a screen reader and 200% zoom. The new French wording needs the bilingual reviewer's check.

## About page as a scroll story - 12 December 2026

Source: `origin/main` at `665b079` plus this change on `design/scroll-craft`. The founder asked for the scroll-craft skill (github.com/nateherkai/scroll-craft) to be installed and used to upgrade the website. The skill was read and installed at user level, outside the repository. It was applied to the About page, the site's one marketing page; the homepage is a shop and was left as it is. Brief, score and feel check: `docs/design-explorations/about-story/BRIEF.md`.

Changes:

- `src/app/(shop)/about/`: new `Story.tsx`, `motion.ts` and `about.module.css`; `page.tsx` rewritten. The `h1` stays "About BeautyBOX", and the full address appears once.
- **Motion.** One scroll-progress utility writes `--p` through the CSS object model, once per animation frame. The production CSP blocks inline `style` attributes, and the lint rule caught three in the first draft. They were replaced with data attributes and an SVG `transform` attribute. Script-set styles are allowed by the CSP, and they worked in the production-build test runs.
- **Pinned chapters.** The department rail and the delivery rings pin only when the screen is at least 960 × 700 px. Below that size, under reduced motion and without script, the page flows normally and the rail becomes a native swipe rail. Keyboard focus on a department off to the side scrolls the page until it is in view.
- **Delivery rings.** The rings and the distance control use `DELIVERY_BANDS`, the same table as checkout. They render only when `ROUTING_PROVIDER` is `bands`; otherwise the chapter shows the location text.
- `tests/e2e/about-story.spec.ts`, also added to `playwright.bands.config.ts`.

Checks, on Node 22.23.1:

- `npm run verify` passed: tokens, contract, images, typecheck, lint, and 474 unit tests.
- `npx playwright test about-story storefront-content layout-a11y marketplace-homepage` passed 38 tests against this branch's production build. 2 were skipped: the ring tests, which need distance bands.
- `npx playwright test -c playwright.bands.config.ts` passed all 24 tests: the 7 About tests, including the rings at 390 and 1440 px with axe, plus the existing band checkout tests.
- **Visual check.** Contact sheets of 16 scroll positions were taken from a local dev server with `ROUTING_PROVIDER=bands`, at 1440 × 900, at 390 × 844, and at 1440 × 900 with reduced motion. Full-size frames of the rings were inspected. The labels were cluttered at the centre of the rings and were fixed, then shot again.
- **Interactions in Chromium.** The arrow keys move the slider from 5 to 7 km (RWF 3,000), and the matching band row lights up. A click 15 km out on the diagram reads RWF 4,500, and a click beyond the outer ring reads "Our team sets the fee". Focusing the last and first rail links brings each fully into view.

Not run:

- A real phone. Headless Chromium cannot reproduce touch scrolling or a phone's frame rate.
- Safari and Firefox.
- The other browser specs and the integration tests; CI runs them.
- The dev server's `/api/v1/session` returned 403 on `127.0.0.1` during the screenshots. The production-build tests on `localhost` were unaffected, and this change does not touch that route.

## Staging serves the category editor revision — 12 December 2026

`curl -sI https://staging.beautyboxmarket.com` returned HTTP 200 with `X-Beautybox-Revision: 1c386980780810447be83070a8c89aabbdec9919`, the `origin/main` tip (PR #85 merge). That revision contains the product editor category selection work (PR #71, merge `32cdbfe`) and every later merge through PR #85. No other check was run for this entry; the deployed commit's own checks are the ones recorded for each merged PR.

## Neza as a bottom-right chat (DR-112) - 12 December 2026

Source: `design/neza-chat` from `bbc5871`. The founder found the "Ask Neza" button beside shop search confusing and asked for it at the bottom right, as a supporting agent that is easy to chat with.

- One launcher, mounted in the shop layout, floats at the bottom right of every shop page. It moves up above the product page's quick purchase bar on phones and is not shown on checkout or payment pages. The launchers on `/shop` and `/help` are removed.
- The panel is a conversation: greeting, topics as quick replies, the shopper's message then Neza's reply for each turn, a typing indicator, the requirement chips and a message box (Enter sends) at the bottom, and the search form behind "Find a product" or "Refine search".
- The turn API, notices, budget and server checks are unchanged.

Local checks:
- `npm run verify` passed: 474 unit tests in 55 files.
- `tests/e2e/neza.spec.ts` passed 6 of 6, with axe clean on the shop (390 px) and on Help. It now also checks that the launcher sits within 24 px of the bottom-right corner on a phone.
- Full `npx playwright test` passed: 173 passed, 11 skipped, 0 failed (16.7 min).
- Screenshots at 1366 x 860 and 390 x 844 were reviewed by eye. On that review, the requirement chips became one scrolling row, every control was set to the 44 px hit target, and the launcher now hides while the window is open.

Not run: integration tests (no server or database change), the live site, real devices, a screen reader and 200% zoom. The new and changed French strings need the bilingual reviewer's check.

## Neza available on the live site behind its switch, and privacy notice (DR-111) - 12 December 2026

Source: `design/neza-pilot` after `d8d1ed7`. The founder added `OPENROUTER_API_KEY` on Vercel and turned off prompt logging in OpenRouter.

- `/help/privacy` has a new section, "Neza, the shopping assistant". It states:
  - what a typed question sends (the question, the language and the search requirements);
  - what is never sent, and that questions with contact details, links, order references or PINs are blocked;
  - that the question goes through OpenRouter to Anthropic, or to Google as the backup, all set up not to keep it or train on it;
  - that BeautyBOX keeps only the event, the language and the cost.

  "Who receives it" and "Where it is stored" name the new processors, and the date is now 12 December 2026. No Neza answer depends on the privacy page, so no review fingerprint changed.
- **Where it can run:**
  - `openrouter-v1` may run in every environment.
  - `requireNezaSettings` now checks only the live Neza switch, so the switch is the customer release.
  - `interpreterFor` refuses a profile that is not approved for the current environment, so the simulated assistant can never answer outside local and test.
- **Settings save:** a production database (or `APP_ENV=production`) offers only production-approved profiles. The integration test checks that the simulated profile is still refused there and that `openrouter-v1` is accepted.
- **Still drafts:** every Help answer pair is still marked `draft`. Until a named reviewer and date are recorded, typed shop questions get the localized fallback that links to the English page. Product finding is not affected.

Local checks (the project-local PostgreSQL had stopped and was restarted first):
- `npm run verify` passed: 474 unit tests in 55 files.
- `npx vitest run --project integration` passed 33 files with 2 skipped (317 tests passed, 8 skipped).
- `tests/e2e/neza.spec.ts` and `storefront-content.spec.ts` passed 10 of 10.

Not run: the live site, devices, screen reader and 200% zoom.

## Neza paid model choice on OpenRouter, with a backup model (DR-111) - 11 December 2026

Source: `design/neza-pilot` after `823dc4d`. Only the 80 synthetic requests were sent. Paid calls went only to endpoints that neither train on nor keep the text (`provider.data_collection: "deny"`, `zdr: true`), with reasoning off. The trial runner priced each call before sending it and kept a running total in the gitignored `.neza-trial/spend.json`. The total was USD 0.047 by its estimate; OpenRouter reported USD 0.042 used.

| Model (OpenRouter) | Outcome | End to end (EN / FR) | Latency of replies | Cost per 1,000 questions |
|---|---|---|---|---|
| **Claude Haiku 5.5** | 80 OK | **PASS: 40/40, 40/40** | median 1.1 s, p90 1.5 s, max 2.1 s; 80 of 80 within 4 s | about USD 0.14 |
| **Gemini 3.1 Flash-Lite** (backup) | 80 OK | PASS: 39/40, 39/40 | median 1.6 s, p90 3.0 s, max 17.9 s; 76 of 80 within 4 s | about USD 0.30 |
| Mistral Small 3.2 | 80 OK | FAIL on the language gap: 40/40, 39/40 | median 2.0 s; 70 of 80 within 4 s | about USD 0.08 |
| GPT-6 Luna | 25 OK, then rate-limited | not complete | median 1.2 s | about USD 0.10 |
| Gemini 2.5 Flash-Lite | HTTP 404 | no endpoint meets the data rules | none | none |

- Hard-constraint violations and invented stock, price, fee or policy: 0 in every scored run.
- Backup behaviour: a live request with `models: ["google/gemini-2.5-flash-lite", "anthropic/claude-haiku-5.5"]` and the same data rules was answered by Haiku in 1.4 s. The first model had no compliant endpoint, so OpenRouter moved to the next one within the same request.
- Free models are not a fallback for running out of credit: OpenRouter refuses every model, free ones included, when the balance is below zero. Of the free models tested, only Gemma 4 offers endpoints that do not train on prompts, and none that keep nothing.
- The account showed USD 0 credit and still served these calls. The balance is now below zero.

Code: profile `openrouter-v1` (`src/modules/neza/budget.ts`) reserves at the backup's price: 4,096 input and 512 output tokens, USD 0.00179 a turn. `src/adapters/neza/hosted.ts` picks the interpreter by profile, and a missing `OPENROUTER_API_KEY` gives guided choices only. The panel shows a hosted notice in English and French, and the profile is available in local and test only. In the offline evaluation, P1 now records the founder's French sign-off. P2 passes only when the script scores a real run that passes, as it does for Haiku.

Local checks: `npm run verify` passed (473 unit tests in 55 files), `npx vitest run --project integration` passed 33 files with 2 skipped (317 tests passed, 8 skipped), and `tests/e2e/neza.spec.ts` passed 6 of 6.

Not run: a typed question through the app against the live service (the key is not in any app environment file), devices, screen reader, 200% zoom and hosted checks.

## Homepage scroll motion — 11 December 2026

Source: `origin/main` at `257cabf` (PR #82) plus this change on `design/scroll-motion`. After PR #82, the founder reported that the homepage still scrolled "like paper". That was accurate: PR #82 added only motion the visitor triggers (slide change, hover, press), and nothing moved on scroll.

Changes, all in `src/app/(shop)/home/home.module.css`:

- **Section reveal on scroll:** section headings and blocks rise 40 px into place. Card items rise 56 px: categories, shelf, budget rail, bundles, brands, collections and Made in Rwanda. Each column of a row finishes a little later, so a row arrives as a short cascade. Product and category photos fade in.
- **Scroll-driven:** the reveal uses CSS view timelines (`animation-timeline: view()`) with no script. It finishes in the lower third of the screen.
- **Fallback:** browsers without view timelines, and reduced motion, show everything at rest.
- **Hero drift:** the active hero photo zooms slowly to 106 % over its 8-second slide. It zooms from its left edge, so the art never moves towards the copy.
- **Accessibility constraint found by the axe checks:** text never fades and controls never scale, so contrast and target sizes hold at every scroll position.
  - A first version faded text, and axe reported `color-contrast` on the category labels that sat part-way through their reveal when the page loaded.
  - A second version scaled cards to 95 %, and axe reported `target-size` on the offer rail's shade swatches.
  - Both effects were removed.

Checks:

- In the T3 preview browser (Chromium, 1280 × 800) against a local dev server, a measured shelf card went from risen and transparent to at rest as it entered, and the hero photo's computed transform reached `scale(1.06)`. A scroll recording was saved.
- On Node 22.23.1, `npm run verify` passed: tokens, contract, images, typecheck, lint, and 354 unit tests.
- `npx playwright test` with the `marketplace-homepage`, `storefront-rebuild`, `shopping-flow-review`, `layout-a11y`, `storefront-content` and `detail-audit` specs passed 57 tests against this branch's production build. These include axe at 360, 768 and 1440 px and the hero art-clearance check.

Not run:

- The other browser specs and the integration tests; CI runs them.
- Claude in Chrome and computer use: neither is connected to this session.
- An Antigravity browser check: the Antigravity quota was reached.
- Safari and Firefox, which lack or gate view timelines and so show the page at rest.
- A real device or a screen reader.

## Storefront motion upgrade — 11 December 2026

Source: `origin/main` at `f5e8f7f` plus this change on `t3/website-ui-ux-animation-upgrade`. Before the change, a review of the live homepage at `https://beautyboxmarket.com` (desktop and phone widths) found no horizontal overflow, and Pause worked. It also found that the hero rebuilt its text block, including the shop link, on every slide change, so keyboard focus on the link could be lost. Changes:

- **Hero:** only the headline and body are rebuilt on a slide change. They fade and rise 8 px into place over 420 ms, with the body starting 60 ms later. The shop link stays the same element. The first paint never animates, so the headline (the largest contentful paint) is not delayed.
- **Slide dots:** the active dot widens smoothly.
- **Hover:** product photos and category circles zoom to 104 % on hover, on devices with a fine pointer that can hover.
- **Press:** the hero, promotion, gift and card buttons scale to 97 % while pressed.
- **Reduced motion:** every new effect is inside `prefers-reduced-motion: no-preference`.
- **DR-066 kept:** the 0.6 s crossfade and the rule that focus from a mouse click does not pause the slideshow are unchanged.
- **Design token:** new token `--motion-ease-out` (`cubic-bezier(0.23, 1, 0.32, 1)`) in `tokens.json`, generated into `tokens.css`.

On Node 22.23.1:

- `npm run verify` passed: design tokens, contract, image hashes, typecheck, lint, and 48 unit files with 354 tests.
- `npx playwright test tests/e2e/marketplace-homepage.spec.ts tests/e2e/storefront-rebuild.spec.ts` passed 19 tests against this branch's own production build.
- **New test**, "a slide change animates the copy but keeps the shop link and its keyboard focus". It checks four things: no animation on first paint; an animation after a slide change; the same link element still holding focus after a slide change; and no animation under reduced motion.
- **Date-dependent test fixed:** CI run 48781870019 failed one existing test, "homepage shade chooser returns keyboard focus on Escape" (165 passed, 11 skipped). The test depends on the date. On 11 December 2026, Day 11 of the 12 Days of Beauty campaign puts Lip Hue on offer, so the shelf moves it past the eight cards shown on phones. The test now presses the shelf's "Show all" button first. It failed locally before the fix and passed after it. With the fix, `tests/e2e/shopping-flow-review.spec.ts` and `tests/e2e/marketplace-homepage.spec.ts` passed 20 tests.
- **Excluded run:** an earlier run is not counted. A concurrent test run in the main checkout held port 3100, so Playwright reused that older build.

Not run:

- Integration tests and the other browser specs; CI runs them on the PR.
- No real-device or screen-reader review.
- The deployed site was not checked after the change; nothing is merged or deployed.

## Neza free-tier interpreter trial and bilingual first pass (DR-110) - 11 December 2026

Source: `design/neza-pilot` after `566aeb8`. Only the 40 synthetic EN/FR request pairs were sent, through `scripts/evidence/neza-trial.ts` and the general instructions in `src/adapters/neza/instructions.ts`. No shopper data was sent and no money was spent. Raw output is in the gitignored `.neza-trial/` folder and is scored with `scripts/evidence/neza-evaluate.ts --interpretations`. The production timeout is 4 s (`src/modules/neza/resolve.ts`).

| Provider and model | Requests | Outcome | End to end (EN / FR) | Latency of OK replies |
|---|---|---|---|---|
| NVIDIA NIM, Nemotron 3 Ultra, first instructions | 80 | 78 OK, 2 invalid | FAIL: 38/40, 37/40; answerable 90% / 85% | median 4.2 s, p90 8.8 s, 34 of 78 within 4 s |
| NVIDIA NIM, Nemotron 3 Ultra, clarified instructions | 80 | 80 OK | PASS: 39/40, 39/40; answerable 95% / 95% | median 4.5 s, p90 9.0 s, max 20.7 s, 33 of 80 within 4 s |
| NVIDIA NIM, Mistral Large 4 | 5 | 5 timeouts at 30 s | stopped (unavailable) | none |
| NVIDIA NIM, GLM 5.3 Flash | 5 | 5 timeouts at 30 s | stopped (unavailable) | none |
| OpenRouter, Nemotron 3 Ultra (free) | 2 | 2 OK | probe only | 4.4 s, 3.0 s |
| OpenRouter, Gemma 4 31B and 26B (free) | 1 each | rate limited upstream | not run | none |
| OpenRouter, Muse Ember 1.1 (free) | 2 | no JSON in reply | dropped | none |

- Hard-constraint violations and invented stock, price, fee or policy: 0 in every scored run. Those parts are fixed by code, not by the model.
- The first run's failures were general: `claims` sent as a string, and follow-ups that only remove a condition marked `products: false`. The instructions now say that claims are always an array and that changing the current search is a product request. They were not tuned to individual test requests. One case is still wrong after the change: N28, "Drop the fragrance condition", in both languages.
- Nemotron's N01 EN/FR requests in the first run were sent twice, because the first output folder was cleared by Playwright. The trial output now lives outside `test-results/`.
- **Conclusion: accuracy is good enough to continue, but speed is not.** With the 4 s timeout, about 6 in 10 typed questions would fall back to the guided form. The free NIM endpoint is for testing only, and is not a production processor.

Bilingual first pass (an AI reviewer, not a native speaker): 5 blocking and 13 major findings. All blocking findings and most major ones are fixed in `src/content/neza/messages.ts`, `answers.ts` and the synthetic French requests. A native French speaker still needs to confirm the wording.

Also fixed while verifying:
- `tests/e2e/shopping-flow-review.spec.ts` "homepage shade chooser…" failed on 11 December because Lip Hue is the Day 11 offer (`season-offers.ts`) and moves past the eight phone cards. `main` fixed this separately and its version was kept in the merge.
- `tests/e2e/neza.spec.ts` checked that there was no guest cookie on first load. That check raced the cart, which creates the guest session on every shop page, so it was removed.

Local checks: `npm run verify` passed (468 unit tests in 54 files). `tests/e2e/neza.spec.ts` and `shopping-flow-review.spec.ts` passed 45 of 45 with `--repeat-each 3`. `npx vitest run --project integration` passed 33 files with 2 skipped (317 tests passed, 8 skipped). One earlier combined run had a single failure in the Neza sold-out test, which could not be reproduced.

After merging `origin/main` at `257cabf`: `npm run verify` passed again, and the full `npx playwright test` passed 173 with 11 skipped and none failed.

Not run: devices, screen reader, 200% zoom and hosted checks.

## Neza implementation plan (DR-108) - 11 December 2026

Source commit `4bda0a6` on `design/neza-pilot`, based on `origin/main` at `f5e8f7f`. After `git fetch origin`, `git rev-list --left-right --count HEAD...origin/main` returned one design commit ahead and zero behind. Plan review covered the current catalog and option page, Help hours, versioned settings writers, provider error logging and concurrency boundaries. Local checks validated document links, decision numbering and npm script names. `git diff --cached --check` passed. Application, model, device and hosted tests were skipped because this change is an implementation plan.

## Neza pilot decisions and design (DR-106 and DR-107) - 11 December 2026

Source commit `f5e8f7f` plus local documentation edits. After `git fetch origin`, `git rev-parse HEAD origin/main` returned the same revision for both. The decision log, next decision number and progress entry were checked with `git diff --check` and a cross-reference check. A design review checked catalog claims, bilingual policy revisions, provider evaluation timing and cost controls. Local document links and decision numbering were verified. Application, model, device and hosted tests were skipped because this change records design only.


## cross-spawn audit fix — 10 December 2026

Source: `origin/main` at `3ee4fbf` plus this change on `fix/cross-spawn-audit`. `npm audit` reported one critical advisory for `cross-spawn` 7.0.6 (GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f), all three affecting Windows command spawning. The package reaches the project only through development tools: `eslint`, and `prisma` through `@prisma/dev` → `foreground-child`. `npm audit fix` updated the lockfile only: `cross-spawn` 7.0.6 → 7.1.2, within the range both parents allow, and `minimatch` under `@typescript-eslint/typescript-estree` 11.0.9 → 11.0.12. `package.json` is unchanged.

On Node 22.24.0, after `npm ci`, `npm audit` and `npm audit --omit=dev` report 0 vulnerabilities, and `npm run verify` passed (design tokens, contract, image hashes, typecheck, lint, 48 unit files, 354 tests). Not run locally: integration and browser suites (CI runs them on the PR).

## Hosted settings and orders at opening (DR-105) — 10 December 2026

Read-only checks on 10 December 2026, made when the founder declared the shop officially open. Nothing was changed. Both `https://beautyboxmarket.com` and `https://staging.beautyboxmarket.com` returned `X-Beautybox-Revision: 09db5211ccfe2fc942bca8b23589025a2beb7a69` (PR #78). The signed-in ADMIN session was used to read the following:

| Check | Hosted result |
| --- | --- |
| Settings (`GET /api/v1/staff/settings`) | Version 8. `checkoutEnabled`, `livePaymentsEnabled`, `notificationsEnabled` and `policiesApproved` all true; `publicationBlocks` empty; delivery promise "Delivered within 3 hours in Kigali"; support phone and e-mail set. |
| Orders queue | Nine orders: five pre-launch sandbox orders already closed out, three cancelled, one awaiting payment since 2026-12-07T18:51:58Z. No completed real sale. |

Not checked: no payment was started and no live provider call was made, no real-device or screen-reader review was done, and no backup, restore or monitoring check was done. These remain open in the release checklist as post-launch obligations. This documentation change was checked with `git diff --check`; application tests were not run.

## Order e-mail link wording (OD-005, DR-085) — 10 December 2026

Source: `origin/main` at `1759694` plus this change on `fix/od-005-email-wording`. Brings the e-mail templates in line with the OD-005 change list approved under DR-085 (commit `fdafc95`): the private-link note states the 7-day validity once, with the forwarding warning; only the new-link (ACCESS_LINK) e-mail asks "Didn't request this?", naming the configured support phone, else e-mail, else "Contact BeautyBOX support". Previously the note stated 7 days twice, every link e-mail including the order confirmation carried the "didn't request this" line, and with no support contact configured it pointed to "details below" that the e-mail omits. The on-hold and delivery-problem e-mails had the same gap; they now say "Please contact us using the details below." only when a support phone or e-mail is configured (and the help block is shown), and "Please contact BeautyBOX support." otherwise.

On Node 22.24.0, `npx vitest run --project unit tests/unit/email-templates.test.ts` passed 10 tests; the four new tests failed against the previous template code and pass with the change. `npm run verify` passed (design tokens, contract, image hashes, typecheck, lint, 46 unit files, 333 tests). Not run: integration and browser suites (no database or page behaviour changed; CI runs them on the PR) and no real e-mail was sent (rendering only; real e-mail goes only from staging to founder-controlled addresses).

## Signed-in hosted supplier management — 10 December 2026

Verified through the authenticated ADMIN browser session on `https://beautyboxmarket.com`, deployed revision `998e0664c7b4a52f20445aeadbee8a6ec378312e` (PR #72), reported by both the page and the staff API responses. Normal staff forms initiated each write, with the founder's go-ahead for one permanent test record.

| Check | Hosted result |
| --- | --- |
| Directory and settlement views | Two existing suppliers (Her Majesty Cosmetics, SAMORY BEAUTY), both active at version 1. Open and Settled obligation views both rendered their empty states; the staff API returned no open or settled obligations. |
| Malformed and unknown cursors | `obligationsCursor=not-a-uuid` and an SQL-like `suppliersCursor` were ignored and the normal page rendered. Well-formed unknown cursors showed "No suppliers/obligations on this page" with First links that kept the other section's cursor. |
| Add dialog | Modal with focus on Supplier name; a blank submission showed "Required." on both fields and focused the first; Cancel returned focus to Add supplier. |
| Create | POST `/api/v1/staff/suppliers` returned 201. Supplier `2550bbc7-9214-4deb-9a20-45532563e66b`, "Hosted verification 10 December 2026", agreement "Test record - not a real supplier". The directory showed 3 suppliers and announced "Add a supplier: done." |
| Edit without a reason | Refused with "Required." on Reason and focus moved to it; the record stayed at version 1. |
| Edit and deactivate | Renamed to "Hosted verification 10 December 2026 (completed)", status Inactive, with a reason. The staff API returned version 2 and `isActive: false`; after a full page load the directory still showed it as Inactive. The two real suppliers stayed at version 1. |
| Edit dialog keyboard | Escape closed the dialog and returned focus to the row's Edit button. |
| Layout | No page-level horizontal overflow at 1280 px or 390 px; at 390 px both tables scroll within their regions with the "Swipe sideways to see all columns" prompt. No console errors during the checked flow. |
| Unauthenticated access | `/staff/suppliers` redirected (307) to `/staff/sign-in`; both staff supplier APIs returned 401. |

Suppliers cannot be deleted, so the verification record remains permanently as an inactive supplier with its audit history. No settlement was recorded: there were no hosted obligations, and recording a settlement marks a real obligation as paid. Settlement recording, obligation pagination and finance-role visibility on the hosted site, a physical phone and manual screen-reader checks were not part of this pass. This documentation change was checked with `git diff --check`; application tests were not repeated.

## Product photo test update — 9 December 2026

PR #71 CI on `568e74c` reported 143 browser tests passed, 11 skipped and one failure: the photo-upload test counted both the uploaded thumbnail and the new product-preview image. The assertion now scopes the thumbnail to the visible Product photos group, and separately verifies that the visible product preview uses the same source and loads successfully. Invalid-image rejection remains checked.

`npx eslint tests/e2e/orders-staff.spec.ts` and `git diff --check` passed. The focused Playwright command (`npx playwright test tests/e2e/orders-staff.spec.ts --grep "staff upload a product photo" --config=.local/editor-playwright.config.ts`) built the application, but local global setup could not connect to PostgreSQL: initially connection refused, then authentication failed for the local test owner after starting the cluster. No browser assertion ran locally in this follow-up; the pushed correction awaits CI verification. No hosted data or deployment changed.


## Product editor category selection — 8 December 2026

Final review on source `7184d9d`, based on `origin/main` at `0edaafa`: `npm run verify` passed (327 unit tests plus type, lint, token, image and contract checks). `npx playwright test tests/e2e/staff-product-editor.spec.ts tests/e2e/product-stock.spec.ts --config=.local/editor-playwright.config.ts` passed all four tests against a fresh local production build and the synthetic TEST database. This repeats the category save/reopen/reset, 390 px and 1440 px layout/accessibility, and stock receive/adjust checks after the legacy category ancestry fix. No migration is required. The full integration/browser suites await PR CI; physical-phone, manual screen-reader and signed-in hosted checks were not run.

Source: `51ad5fb` plus local product editor changes. `npm run verify` passed (327 unit tests and type, lint, token, image and contract checks). A local production-build Chromium run passed four tests covering product stock operations, 390 px and 1440 px editor layouts, automated accessibility checks, and saving, reopening and changing a subcategory. After responsive styling fixes, the three editor tests passed again. The full browser and integration suites, physical-device and manual screen-reader checks were not run. No hosted data or deployment was changed.

## Signed-in hosted bundle operations — 8 December 2026

Verified through the authenticated ADMIN browser session on `https://beautyboxmarket.com` at deployed and GitHub source revision `b804221927eabb4a656d7d30bb85ff9268ed25fc` (PR #69). Normal staff forms initiated each write. The request/response was observed, then a fresh authenticated list request and the rendered page confirmed the saved result.

| Operation | Hosted result | Saved and rendered result |
| --- | --- | --- |
| Create | POST `/api/v1/staff/bundles` returned 201 | Bundle `552f9fe9-b7d3-472d-ba05-634040f25559`, version 1, SCHEDULED for 1–2 January 2030 at 10:00 Kigali time. Pure Zen Cleanser and E5 Eternal Glow Cream Moisturizer, 10% off, regular set RWF 31,930 and estimated set RWF 28,700. |
| Edit and reschedule | PATCH `/api/v1/staff/bundles/552f9fe9-b7d3-472d-ba05-634040f25559` returned 200 | Version 2, renamed to Hosted verification 8 December 2026 (completed), 15% off and 3–4 January 2030 at 10:00 Kigali time. The page and API showed the saved schedule, and the estimate became RWF 27,100. An edit reason was supplied. |
| End | POST `/api/v1/staff/bundles/552f9fe9-b7d3-472d-ba05-634040f25559/end` returned 200 | Version 3, ENDED at `2026-12-08T11:01:55.775Z`. The confirmation dialog received keyboard focus and accepted the cleanup reason. |
| History and search | Ended tab and name filter loaded successfully | After a full page load, the filter showed exactly one matching ended record with Run again and the saved products. Edit and End now controls were absent for that ended record. |

The verification set was future-scheduled throughout and ended before its scheduled start. It remains as an ended audit-history record. A final authenticated list read matched all eight pre-existing bundle records to the baseline, with four live bundles and zero scheduled bundles. The browser console reported no errors during the checked flow, and the desktop page had no horizontal overflow. The three write responses carried revision `b804221927eabb4a656d7d30bb85ff9268ed25fc`.

This closes the signed-in hosted create/edit/end verification gap recorded below. Direct audit-table inspection, a live activation, customer checkout/payment, a physical phone and manual screen-reader checks were not part of this hosted pass. The scheduled set kept the verification bounded to staff management. Earlier local checkout and browser evidence remains separate. This follow-up changes documentation, checked with `git diff --check`; application tests were not repeated for these documentation edits.

## Bundles deployment verification — 8 December 2026

PR #68 merged at `51ad5fbf87b23f435b78aa5a4df052c028564b72`. GitHub reported successful Build, data and browser checks and Vercel checks for its head `9057926`. The production deployment `dpl_73ge2FQtp6BYSw7DAKp66BHt63Fd` was Ready with both shop domains assigned, verified through `vercel inspect` under the beauty-box scope.

- Ordinary GET requests to `/staff/sign-in` on `https://beautyboxmarket.com` and `https://staging.beautyboxmarket.com` returned 200 and `X-Beautybox-Revision: 51ad5fbf87b23f435b78aa5a4df052c028564b72`. The first requests during promotion returned the previous `85c1659` revision. Subsequent requests confirmed the merged revision on both hosts.
- Unauthenticated, same-origin PATCH requests to `/api/v1/staff/bundles/00000000-0000-4000-8000-000000000000` returned 401 on both hosts. This checks route availability and authentication enforcement. It does not exercise a saved bundle edit.
- Signed-in hosted bundle creation, editing and ending, a physical phone, manual screen-reader checks and provider transactions were not run during this deployment check. It used public pages and unauthenticated route probes. Local functional evidence appears below.
- This follow-up changes documentation. `git diff --check` passed. Application tests were not repeated for the documentation changes.

## Staff bundle management — 8 December 2026

Source `2411723` on `feat/bundles-management`, rebased onto `origin/main` at `85c1659` after PR #67 merged. The contract description and documentation received final wording corrections after that source commit. All data and provider behavior in these checks were local and synthetic, using the TEST PostgreSQL database on port 54330.

- `npm run verify` passed, including contract and image checks, type checking, lint and 327 unit tests. Two new tests compare the bundle preview with checkout rounding and a better product offer, including the offer expiry boundary.
- `npx vitest run --project integration tests/integration/bundles.test.ts tests/integration/contract.test.ts tests/integration/offers.test.ts tests/integration/product-stock.test.ts` passed all 31 tests. Coverage includes bundle edits, audit and version checks, concurrent edit/end requests, expired-window replay, invalid membership, CC-38 response conformance, role restrictions and shared stock eligibility. The new product-stock contract from CC-37 remains covered after the rebase.
- `npx playwright test tests/e2e/bundles.spec.ts tests/e2e/detail-audit.spec.ts --project=chromium` passed all nine tests against the rebased source and a fresh local production build. The bundle tests cover create with a lost response, cart/checkout/payment, editing, end with a lost response, ended history, a 320 px layout, rescheduling and an automated axe scan. The shared audit also checks staff entry pages at 360 px. Desktop and phone captures were inspected locally.
- The Impeccable detector reported no findings. `git diff --check` passed. No hosted database or provider writes were performed.
- Full integration and browser suites were left to PR CI because this local pass targets Bundles and its shared inventory/contract dependencies. Opt-in external-provider tests, a physical phone and manual screen-reader checks were not run. Local synthetic payment results provide no live-payment evidence.

## Product-page stock management — 8 December 2026

Source: `56fe04e` (`origin/main`) plus the uncommitted product editor and stock changes on `design/product-stock-current`, using Node 22.23.1 and a local synthetic test database.

- `npm run verify` passed, including type checking, lint, contract and image checks, and 325 unit tests.
- `npm run test:integration` passed 259 tests; six external-provider tests were skipped because their opt-in configurations were not enabled.
- `npx playwright test tests/e2e/product-stock.spec.ts tests/e2e/staff-product-editor.spec.ts tests/e2e/staff-catalog-mobile.spec.ts --config=.local/editor-playwright.config.ts` passed all five Chromium tests against a local production build. These covered stock receipts and adjustments, retry after lost responses, consigned stock, publication readiness, accessibility scanning, and editor layouts at 390 and 1440 pixels.
- The full browser suite, physical-device and manual screen-reader checks were not run. No hosted data or deployment was changed.

## Staff → Offers management and UI redesign (DR-101, CC-36) — 8 December 2026

Follow-up on 8 December 2026. Rebased onto `88f7e95` and fixed recovery after a lost bulk-end response in `e6d75ea`. The 320 px browser test sends the request to the local server, drops the successful response, and checks that staff can retry with the same request key, offers and audit reason.

- `npm run verify` passed, including 325 unit tests.
- `npm run test:integration` passed 256 tests. The six opt-in pawaPay sandbox and Supabase Storage tests were skipped because the local run used simulated providers.
- `npx playwright test tests/e2e/offers.spec.ts tests/e2e/detail-audit.spec.ts --project=chromium` passed all nine tests against the local production build. Other browser suites were left to CI. Physical-device and manual screen-reader checks remain open.

Source: `eeeeda7` (`origin/main`) on branch `t3/improve-offers-management-ui` (Windows, Node `v24.22.2` with `npm ci --engine-strict=false`, project-local PostgreSQL cluster on `127.0.0.1:54330` via `LOCAL_PG_PORT=54330` because port `54329` was held by the primary repository checkout, stopped cleanly after runs).

- `npm run contract:build` and `npm run contract:check`: passed (`v1.2` / OpenAPI `1.2.5` matches pinned `v1.1` baseline with `CC-36`).
- `npm run verify`: passed (exit `0` — `design:tokens:check`, `contract:check`, `images:check` 64 sources / 192 variants, `next typegen && tsc --noEmit` `0` errors, `eslint .` `0` errors / `0` warnings including strict CSP no-inline-style rules, `44/44` unit test files, `325/325` unit tests including `4/4` in `tests/unit/offer-time.test.ts`).
- `npx vitest run --project integration tests/integration/offers.test.ts tests/integration/contract.test.ts tests/integration/staff-overview.test.ts`: passed (exit `0` — `3/3` files, `28/28` tests covering `updateOffer`, `bulkEndOffers`, early-end overlap release, `staffOfferQueue`, `offerableProductsForStaff`, AJV OpenAPI conformance for `PATCH /staff/offers/{offerId}` and `POST /staff/offers/bulk-end`, and staff overview `promotionOverview`).
- `npx playwright test tests/e2e/offers.spec.ts tests/e2e/detail-audit.spec.ts --project=chromium`: passed (exit `0` — `9/9` tests against local production `.next-e2e` build: full offer lifecycle create → storefront/cart/checkout/paid order → modal Edit `20% → 15%` → modal End now → `Ended` tab; `>= 50%` steep-discount confirmation guardrail; `320 px` mobile card layout + bulk `End selected` with `0` px horizontal overflow; `360 px` staff workspace audit across all staff pages including `/staff/offers` with `0` axe WCAG 2.1/2.2 A/AA violations and `0` CSP violations).
- **Not run, and why:** full integration and Playwright suites outside the offers, contract, overview, and detail-audit files; hosted deployment / production database writes (no merge or hosted write was performed); physical phone and manual screen-reader checks (no physical device attached).

## Product and category management — 8 December 2026

Source: `eeeeda7` plus the uncommitted changes on `feat/staff-category-management`. On the release checkout with Node 22.23.1, `npm run verify` passed (321 unit tests, typecheck, lint, token, contract and image checks), `npx vitest run --project integration tests/integration/staff-categories.test.ts` passed 3 tests, and the production-build Playwright run for category management, stock search and the confirmation SMS test passed all 4 tests, including a 390 px automated axe scan. Earlier, on base `527a3f6` with the same checkout and product-management changes, the full integration suite passed 253 with 6 external-account tests skipped. The full browser suite passed 135, skipped 11 and failed 1: the SMS test provided an email address, so the notification was sent by the email test adapter. The test now explicitly checks out without email and passed in both checkouts. The full browser and integration suites were not repeated after the test-only fix; CI runs them on the PR. Physical-device and manual screen-reader checks were not run. No hosted data, provider or deployment was changed in these checks.

## Checkout mobile steps - 8 December 2026

Source: `527a3f6` plus checkout changes. `npm run verify` passed (321 unit tests, typecheck, lint, contract, tokens and image checks). `npx playwright test tests/e2e/checkout-location-picker.spec.ts --project=chromium` passed 7 tests. A related Chromium regression run passed 47 and skipped 11 cases requiring separate configurations; `npx playwright test tests/e2e/checkout-bands.spec.ts --config=playwright.bands.config.ts` passed 10. The invalid-signer configuration was not run. Targeted typecheck and ESLint passed after the disclosure-focus change. Physical-phone and manual screen-reader tests were not run because no device was available. No hosted settings or real payment were changed.

## Buy Now set-aside carts (DR-099, CC-34) — 7 December 2026

Source: `efcb9a618f694100fa10a344cdf378cc5514f755` (`main`) plus `DR-099` / `CC-34` changes prepared on branch `launch/pdp-buy-now-trust`.

- **Local repository verification:**
  - `npm run verify`: passed (exit `0` — `design:tokens:check`, `contract:check` matching OpenAPI v1.2.3 to pinned v1.1 baseline, `images:check` 64 sources / 192 variants, `next typegen && tsc --noEmit` `0` errors, `eslint .` `0` errors/`0` warnings, `43/43` unit test files, `321/321` unit tests).
  - Updated `tests/integration/contract.test.ts` with conformance coverage for `POST /cart/buy-now` and `POST /cart/saved/restore` and updated `tests/e2e/shopping-flow-review.spec.ts` for the `DR-099` Buy Now recovery text.
- **Hosted database migration deployment & verification (`.env.staging.local`, `aws-0-eu-west-1.pooler.supabase.com:5432`):**
  - `npx prisma migrate deploy` (with `STAGING_OWNER_DATABASE_URL` and `sslmode=require`): applied `20261207000000_cart_parked_state` (`2026-12-07T19:15:41.123Z`) and `20261207000100_cart_one_parked_per_session` (`2026-12-07T19:15:42.274Z`).
  - Read-only verification after migration: `commerce.CartState` enum values `["ACTIVE", "CONVERTED", "EXPIRED", "PARKED"]`, partial unique index `carts_one_parked_per_session` present (`true`), and `commerce.deployment_profile` unchanged (`environment: "PRODUCTION"`, `demo_data_allowed: false`).
- **Live storefront check after PR #61 (`https://beautyboxmarket.com`, `X-Beautybox-Revision: efcb9a618f694100fa10a344cdf378cc5514f755`, `19:08:26 UTC`):**
  - Read-only 360 × 740 mobile Chromium check confirmed `Track order` links to `/order-access`, `EN`/`FR` buttons hidden (`0`), search placeholder `"Search products"`, Search button height `44` px, `/products/her-majesty-chroma-beauty-lipstick` showing `5` shade swatches without `"Shared product image"` and with `alt="Chroma Beauty Lipstick"`, and `/shop?q=amavuta` returning `32` products.
- **Not run, and why:** `npm run test:integration`, `npm run test:e2e`, and `next build` locally (local PostgreSQL cluster was not started in this step; full integration/e2e/build checks run in GitHub Actions CI on the pull request), physical-device checks, and manual screen-reader checks.

## Adversarial UX test verification & storefront fixes — 7 December 2026

Source: `0a4a297d1c6fbbd1849d93c2978df8306d6175b6` (`launch/pdp-buy-now-trust`, including pre-existing uncommitted cart/buy-now and staff overview WIP).

- **Live storefront verification (`https://beautyboxmarket.com`, `X-Beautybox-Revision: 0a4a297d1c6fbbd1849d93c2978df8306d6175b6`, 7 December 2026):**
  - `node ../BeautyBOX-OS/reviews/2026-12-07-live-site-adversarial/count90b.mjs` (pages 1–7 of `/shop`, 390 px Chromium): `0` `-90%` badges remaining after the founder ended the `"Welcome 2027"` offer.
  - `node ../BeautyBOX-OS/reviews/2026-12-07-live-site-adversarial/verify-90-ended.mjs` (360 × 740 mobile Chromium, `14:01:47 UTC`): homepage `#mk-deals` contains `0` `-90%` badges (`6` `-20%` items); `/products/adidas-power-booster-3in1-shower-gel-400ml` and `/cart` display and total `RWF 8,500` (not `RWF 900`, zero `"Welcome 2027"` or `"90% off"` text); synthetic cart cleared via UI afterwards, no payment initiated.
- **Read-only hosted database check (`.env.staging.local`):**
  - `commerce.offers`: all `7` `"Welcome 2027"` (`90%`) offers have `ended_at` set (`2026-12-07T13:38:18.892Z`).
  - `commerce.settings_versions` version `8` (`2026-12-03T12:39:08.132Z`): `checkout_enabled = true`, `live_payments_enabled = true`, `policies_approved = true`, `notifications_enabled = true`, `data_origin = "VERIFIED"`, `delivery_promise = "Delivered within 3 hours in Kigali"`, active tariff and dispatch location `APPROVED`/`VERIFIED`, `APP_ENV=production`, `PAWAPAY_MODE=production`, `ROUTING_PROVIDER=bands`, `EMAIL_PROVIDER=resend` (`0` publication blocks).
- **Local repository verification after storefront UX fixes (`R1`, `R2` copy, `R3`, `R4`, `Y1`–`Y7`, `G1`–`G3`):**
  - `npx prisma generate` (refreshed generated client for pre-existing `PARKED` enum WIP) followed by `npm run verify`: passed (exit `0` — `design:tokens:check`, `contract:check`, `images:check`, `next typegen` + `tsc --noEmit` `0` errors, `eslint .` `0` errors/`0` warnings, `43/43` unit test files, `321/321` unit tests including `3/3` in `tests/unit/adversarial-ux-fixes.test.ts`).
- **Not run, and why:** `npm run test:integration`, `npm run test:e2e`, and `next build` (not run locally in this step; local changes on `launch/pdp-buy-now-trust` are not yet merged or deployed to `https://beautyboxmarket.com`), physical-device checks, and manual screen-reader checks.

## Staff overview dashboard critique & fixes — 7 December 2026

Source: `0a4a297` (`origin/main`) on isolated branch `fix/staff-dashboard-critique` (`wt-staff-dashboard-critique`), Windows, Node `24.22.2` (`--engine-strict=false` for `npm ci`), local `.local/postgres` (`127.0.0.1:54329`, stopped after tests).

- `impeccable detect --json` on the modified staff TSX files (`src/app/staff/(workspace)/page.tsx`, `src/components/staff/StaffShell.tsx`, `src/components/staff/StaffClient.tsx`, `src/components/staff/ActionDialog.tsx`, `src/app/staff/(workspace)/settings/SettingsEditor.tsx`): passed (`exit 0`, `[]`).
- `npm run verify` (after `npm run db:generate`): passed (`design:tokens:check`, `contract:check`, `images:check`, `next typegen && tsc --noEmit` `0` errors, `eslint .` `0` errors/warnings, and `npm run test:unit` `42/42` test files / `318/318` unit tests including `tests/unit/staff-overview-math.test.ts` `10/10`).
- `npx vitest run --project integration tests/integration/staff-overview.test.ts`: passed (`9/9` tests, including overdue paid orders and `promotionOverview`).
- `npx playwright test tests/e2e/staff-dashboard-reference.spec.ts tests/e2e/staff-overview-mobile.spec.ts --project=chromium`: passed (`8/8` tests across `320`, `390`, `768`, `1024`, and `1440` px for `ADMIN`, `SUPPORT`, `FINANCE`, and `OPERATIONS`, including the production `next build` + `next start --port 3100` server step).
- `npx playwright test tests/e2e/orders-staff.spec.ts --project=chromium` (after restoring exact `CUSTOMER_MESSAGES_DISABLED` warning copy): passed (`10/10` tests, including the Customer messages switch warning across `/staff` and `/staff/settings`).
- Inspected rendered Chromium screenshots (`overview-1440.png` and `overview-390.png`): `0` px horizontal overflow, warm BeautyBOX tokens applied, full readable shelf labels with per-bottle ledges, fixed `Checkout checks` amber bar, and single-column `390` px KPIs.
- Not run: the remaining integration and e2e test files outside the staff overview scope, physical-device checks, manual screen-reader checks, and staging deployment.

## Access wall disabled on `beautyboxmarket.com` (DR-098) — 7 December 2026

Source deployed on Vercel project `beautybox` (`prj_BkUrkPW58Ch09BXfnXdjHEN1f9M2`): `main` at `b298f5008bc5f2b4e3c52268ecc68d7aa9fd8127` (local uncommitted side-cart and product-page edits in this checkout were not deployed, because `vercel redeploy` redeploys the existing `main` build with the updated environment variables).

- `.env.staging.local` updated (`APP_ORIGIN=https://beautyboxmarket.com`, `SITE_GATE=off`, `HOLDING_HOSTS` cleared) and validated via `serverEnv()` (`src/server/env.ts`): passed (`APP_ENV=production`, `APP_ORIGIN=https://beautyboxmarket.com`, `SITE_GATE=off`, `HOLDING_HOSTS=null`).
- `npx vercel env rm HOLDING_HOSTS production -y` and `npm run staging:env-push -- --target production` on project `beautybox`: passed; `npx vercel redeploy https://beautyboxmarket.com --target production`: ready and aliased to `https://beautyboxmarket.com` at `08:55 UTC`.
- Domain and wall checks (7 December 2026, `08:56–08:57 UTC`):
  - `curl -sI https://beautyboxmarket.com/`: `HTTP/1.1 200 OK`, `X-Beautybox-Revision: b298f5008bc5f2b4e3c52268ecc68d7aa9fd8127`, `X-Matched-Path: /` (no rewrite to `/launching-soon`, no `X-Robots-Tag: noindex`). After PR #49 merged as `4533f47` at `09:00 UTC`, `curl -sI https://beautyboxmarket.com/` returned `HTTP/1.1 200 OK`, `X-Beautybox-Revision: 4533f472abfa4709204e419229d6aacd098ddcd7`, `X-Matched-Path: /`.
  - `curl -sI https://beautyboxmarket.com/shop`: `HTTP/1.1 200 OK`, `X-Beautybox-Revision: b298f5008bc5f2b4e3c52268ecc68d7aa9fd8127`, `X-Matched-Path: /shop`.
  - `curl -sI https://www.beautyboxmarket.com/`: `HTTP/1.1 308 Permanent Redirect`, `Location: https://beautyboxmarket.com/`.
  - `curl -s https://beautyboxmarket.com/robots.txt`: `Allow: /`, `Disallow: /staff`, `Disallow: /api/`.
  - `GET https://beautyboxmarket.com/api/v1/catalog/categories`: `HTTP 200` without `bb_site_access`.
  - `POST https://beautyboxmarket.com/api/v1/session` followed by `POST https://beautyboxmarket.com/api/v1/delivery/check` (`{"lat":-1.9688,"lng":30.1025}`, `Origin: https://beautyboxmarket.com`): `HTTP 200` on both, returning `{"status":"DELIVERABLE","feeRwf":1500,"bandLabel":"0-2 km"}` (confirms guest session cookie issuance and `assertSameOrigin` acceptance on `https://beautyboxmarket.com`).
  - Supabase Cron `beautybox-jobs-run`: updated to `https://beautyboxmarket.com/api/v1/internal/jobs/run`; `cron.job_run_details` confirmed `status = succeeded` at `2026-12-07T08:56:00.063Z`.
- Hosted cleanups and read-only external checks (7 December 2026, `09:36–09:47 UTC`):
  - Deleted duplicate Vercel project `app` (`prj_8fgCIM5uoLjR0kPeP86QXu5bvdcG`) and `SITE_ACCESS_CODE_HASH` on `beautybox` `production`; `npx vercel project ls` confirmed only `beautybox` remains; re-validated `.env.staging.local` with `serverEnv()` (`VALID`).
  - Read-only Supabase & pawaPay checks: `GET /auth/v1/settings` confirmed `disable_signup: true` and `external.anonymous_users: false`; owner DB query confirmed `private-media` (`public: false`, 10 MB) and `product-photos` (`public: true`, 5 MB WebP) with `0` `storage` RLS policies and `1` active `ADMIN` with `1` verified MFA factor; `commerce.provider_events` showed verified pawaPay signatures on prior deposit callbacks; unsigned `POST https://beautyboxmarket.com/api/v1/callbacks/pawapay` returned `HTTP 401` (reachable, signature check active). Production pawaPay API was not called per `AGENTS.md` safety rules; pawaPay dashboard callback URLs and Supabase dashboard Redirect URLs are web-console settings not readable from local env credentials.
  - Hosted database cleanup & hardening: set `commerce.deployment_profile` to `PRODUCTION` (`demo_data_allowed = false`); deactivated all `20` remaining active synthetic demo stock lots (`0` active demo lots left); cancelled `3` non-owed pre-launch test orders (`BB-TCYW-E3CH`, `BB-QXTD-PPK8`, `BB-J2JS-KAWB`) and closed out `5` pre-launch pawaPay-sandbox paid test orders (`BB-GHNG-VHHP`, `BB-P9J2-GX4B`, `BB-MWZK-W8EA`, `BB-7D78-KCK3`, `BB-A839-CWVZ`) with `EMAIL_PROVIDER=disabled` and `SMS_PROVIDER=disabled` (drained immediately to `SUPPRESSED`, sending zero messages); restored `1` physical shelf unit on `BB-HMC-0003-B3D0FFCAAFC1` (Chroma Beauty Lipstick) via audited `adjustStock` back to `3` available units; verified `opsSummary()` (`alerts: []`) and `reconciliationSweep()` (`issues: 0`).
  - Local code cleanups (`robots.ts`, `proxy.ts`, `api.ts`, `/access`, `/launching-soon`, `marketplace.ts`, `market-nav.ts`, `SiteFooter.tsx`, `Hero.tsx`, `Shelf.tsx`, `Sections.tsx`, `Gifts.tsx`) plus new unit tests (`tests/unit/proxy-csp.test.ts`, `tests/unit/marketplace-cleanup.test.ts`): verified locally via `npm run verify` (317 unit tests across 42 files, 0 typecheck/ESLint errors). Not yet deployed to `beautyboxmarket.com` (awaits PR merge to `main`); PostgreSQL integration/e2e suites, physical-device checks and manual screen-reader checks were not run in this step.

## Side-cart Remove placement — 7 December 2026

Source: `b298f5008bc5f2b4e3c52268ecc68d7aa9fd8127` plus local uncommitted side-cart and product-page changes. `npm run verify --engine-strict=false` passed (design tokens, contract v1.2, 64/192 responsive-image hashes, `next typegen` and `tsc --noEmit`, ESLint with 0 errors or warnings, and all 314 unit tests across 41 files). `npx playwright test tests/e2e/cart-remove.spec.ts tests/e2e/clear-cart.spec.ts --project=chromium` passed all 12 Chromium tests against a local `.next-e2e` production build and local PostgreSQL with synthetic data, including 360 px and 320 px layout checks confirming the `Remove` button sits beside the quantity stepper on the same row with at least 44 px height and 0 px horizontal overflow. Local Chromium screenshots with synthetic data (`Lip Hue` shade `Brownie` quantity 2 and `Makeup Bag` quantity 1) were inspected at 360×780, 390×844 and 1440×900 (all 0 px horizontal overflow). `git diff --check` passed. Not run: physical-device checks, manual screen-reader checks, real catalogue photography, the full integration and full browser suites, and staging checks; no deployment was made.

## Product purchase labels — 6 December 2026

Source: `b298f5008bc5f2b4e3c52268ecc68d7aa9fd8127` plus local uncommitted changes. The express purchase label is “Buy Now” and WhatsApp share is an icon with an accessible name. `npm run verify` passed (314 unit tests, typecheck, lint, token, contract and image checks). Five targeted Chromium tests passed, including the guest purchase journey, express checkout, recovery after checkout failure, 320–1920 px overflow and axe checks, and the icon's accessible name and touch size. A 390 px synthetic-product screenshot was inspected with no horizontal overflow. The sharing action was not sent, and physical-device, manual screen-reader, real catalogue photography, full integration and staging checks were not run; no deployment was made.

## Staging-style product page and recommendations — 6 December 2026

Source: `b298f5008bc5f2b4e3c52268ecc68d7aa9fd8127` plus local uncommitted changes. Following founder feedback, the product details and delivery return to the supplied staging-style layout, retaining compact controls and showing up to eight available recommendations. `npm run verify` passed (314 unit tests, typecheck, lint, token, contract and image checks). Nine targeted Chromium tests passed, including the full guest purchase flow, settings-driven delivery promise, mobile control focus and sizing, 320–1920 px overflow and axe checks, and eight distinct recommendations excluding the current product. Desktop (1440 px) and phone-width (390 px) screenshots were inspected using synthetic products; the phone width had no horizontal overflow. Real catalogue photography, physical devices, manual screen readers, the full integration suite and staging were not checked; no deployment was made.

## Side-cart Remove alignment — 6 December 2026

Source: `09061b5615ef72bd5c27e96a75b64802c5bc2d7a` plus the alignment change and separate local product-page work. `npx playwright test tests/e2e/cart-remove.spec.ts --project=chromium` passed all 5 tests at 360 px with synthetic data. `git diff --check` passed. The layout was not visually checked in a browser or on a physical device; screen-reader and full-suite checks were not run. No deployment was made for this change.

## Compact product page — 6 December 2026

Source: `09061b5615ef72bd5c27e96a75b64802c5bc2d7a` plus local uncommitted changes. `npm run verify` passed (314 unit tests, typecheck, lint, token, contract and image checks). Seven targeted Chromium cases passed, including the guest purchase journey, 320–1920 px overflow and axe checks, product details, delivery picker and the settings-driven delivery promise. A new focused 320 px test for purchase-control sizing, alignment and related-product order passed, as did targeted ESLint. A 390 px synthetic-product screenshot was inspected: add-to-cart was 46 px high, the quantity button 44 px high, and document overflow was 0 px. Physical-device, manual screen-reader, real catalogue photography, full integration suite and staging checks were not run; no deployment was made.

After the checks, the local work was carried forward to `b298f5008bc5f2b4e3c52268ecc68d7aa9fd8127`. The upstream side-cart CSS was already present in the tested working tree; documentation was reconciled. The checks were not rerun after this baseline sync.

## Product-page review fixes — 6 December 2026

Source: `09061b5615ef72bd5c27e96a75b64802c5bc2d7a` plus local uncommitted changes. `npm run verify` passed (314 unit tests, typecheck, lint, token, contract and image checks). `npx playwright test tests/e2e/header-deliver-to.spec.ts tests/e2e/shopping-flow-review.spec.ts tests/e2e/purchase-flow-part-a.spec.ts` passed 18 Chromium tests, including the mobile price order, purchase-bar focus, selected delivery-area checkmark and full guest journey. After moving the location prompt before the example fees, the three affected browser cases and targeted ESLint passed; `git diff --check` passed. Desktop (1440 px) and phone-width (390 px) synthetic-product screenshots were inspected before that final control reorder; no horizontal overflow was observed at 390 px. Real catalogue photography, physical devices, manual screen readers, the full integration suite and staging were not checked; no deployment was made.

## Staff catalog list, bulk actions and product screen (DR-097, CC-33), 6 December 2026

Source: `origin/main` at `c112bce` (fast-forwarded to `4888f4c`, documentation only, before commit), with the change on `t3/improve-catalogue-management` before commit. Windows, Node 24.22.2, local PostgreSQL and simulated providers, Chromium only.

- `npm run verify --engine-strict=false`: passed (token, contract, image checks, typecheck, lint, 314 unit tests). The contract check confirms the regenerated v1.2.2 contract (CC-33).
- `npx vitest run --project integration tests/integration/staff-catalog.test.ts`: 7 passed (counts per state that follow the search; name, brand, lower-case partial SKU and category search, a parent category including its subcategories; paging most recently changed first, with a stale or unknown cursor starting again; the batched list equal to the single-product view; withdraw to draft with its audit event, an archived product refusing edits until returned to draft; the same-state request changing nothing; a retried bulk request replaying without new versions or audit events, and the same key with a different body refused; bulk publish naming the blocking checks).
- `npx vitest run --project integration` (all files): 249 passed, 6 skipped (the opt-in external-service cases).
- `npx playwright test` on `staff-catalog-mobile.spec.ts`, `readiness.spec.ts`, `orders-staff.spec.ts` and `detail-audit.spec.ts` (production build): the full set passed except for one failure each in two runs. Both were fixed and the affected tests rerun until they passed: (1) the readiness product test found 31 px of horizontal overflow at 320 px, caused by the new label-and-select wrapper; fixed by limiting the wrapper column width. (2) The new mobile test's old `/^Select /` locator matched the new "Select all" box; fixed in the test. In one run the staff accessibility test failed because Playwright could not find its own trace file (ENOENT) when closing the browser; it passed on the rerun. One earlier run was stopped because an integration run reset the shared `beautybox_test` database while it was running; it is not counted.
- Final reruns: `staff-catalog-mobile.spec.ts` (2 tests, including the new search, bulk archive by name and return to draft flow), the readiness product test at 320 and 360 px (the new product's web address follows its name), and the staff entry pages accessibility test: all passed.
- Screenshots of the list and product screen at 1440 px and 390 px were checked by eye. They were not committed.
- Not run: the rest of the browser suite, the opt-in Playwright configs, real devices and screen readers. No staging check was run, and the change is not deployed.

## Product-page redesign — 6 December 2026

Source: `6f9a01efc4a9a2d70be7e78d758c6bc61f0a709d` plus local uncommitted changes. `npm run verify` passed (314 unit tests, typecheck, lint, token, contract and image checks). The first targeted browser run could not connect to the local test database; after starting the existing project-local PostgreSQL cluster, `npx playwright test tests/e2e/header-deliver-to.spec.ts tests/e2e/shopping-flow-review.spec.ts` passed 13 tests using synthetic data. After the final recommendation-heading adjustment, targeted ESLint and the affected browser test passed. Desktop (1440 px) and mobile (390 px) Chromium screenshots were inspected locally before that adjustment. No physical-device, manual screen-reader, full integration or full browser suite, or staging checks were run. No deployment was made.

The subsequent CSS-only visual pass on 6 December removed the purchase and delivery panel borders and rounded the purchase controls. The same two Playwright files passed all 13 tests again; Prettier and `git diff --check` passed. Desktop (1440 px) and phone-width (390 px) Chromium screenshots were inspected; the phone-width page had no horizontal overflow. Physical-device and manual screen-reader checks remain outstanding.

Following founder feedback, the layout was recomposed on 6 December: the title precedes the gallery on phones, a description and link introduce product details, and delivery appears below the buying area. Typecheck and targeted ESLint passed. The three Chromium files `header-deliver-to.spec.ts`, `shopping-flow-review.spec.ts` and `purchase-flow-part-a.spec.ts` passed 17 tests, including a new details-link regression and the guest purchase journey. Their responsive/axe check passed; an additional phone-width axe scan with the delivery areas expanded reported no violations. Desktop and phone-width screenshots were inspected using synthetic products. Physical devices, manual screen readers, the full integration suite and staging were not checked.

After `origin/main` advanced, the changes were carried forward to `09061b5615ef72bd5c27e96a75b64802c5bc2d7a`. `npm run verify` passed (314 unit tests and all its repository checks), and the two focused product-detail and delivery browser cases passed on the combined source. The 17-test run and screenshots above were from `6f9a01e` with the local changes.

## Cart removal fix — 6 December 2026

Source: `4888f4c1918406702b9d75a4b959d81fff28bf43` plus local uncommitted changes. `npm run verify` passed: 314 unit tests, typecheck, lint, token, contract and image checks. `git diff --check` passed. `npx playwright test tests/e2e/cart-remove.spec.ts --project=chromium` could not run its tests: test database connection refused at 127.0.0.1:54329. The new side-cart regression, integration tests, real-device and screen-reader checks were not run. No deployment or hosted verification was performed.

On 6 December a read-only staging inventory query using the active location and sellable verified lots found 3 available units each for Aqua Vera Antibacterial Fruit Mix Liquid Hand Wash 500ml, Adidas Active Endurance 72h Roll On 50ml and Adidas Fresh 48h Roll On 50ml. Counts can change; no stock was modified. A browser regression for the stock-limit explanation was added and remains to run in CI.

## Staff orders queue and order screen (DR-096), 6 December 2026

Source: `origin/main` at `5d4aa16`, with the change on `feat/orders-management` before commit. Windows, Node 24.22.2, local PostgreSQL and simulated providers, Chromium only.

- `npm run verify --engine-strict=false`: passed (token, contract, image checks, typecheck, lint, 314 unit tests). The contract check confirms the API is unchanged.
- `npx vitest run --project integration tests/integration/staff-orders-queue.test.ts`: 3 passed (oldest/newest sorting with cursor paging, per-state counts with reference and date filters, the contract summary without `paidAt`, and history keeping the newest 100 of 106 events).
- `npx vitest run --project integration` on `contract.test.ts`, `orders-refunds-access.test.ts`, `staff-overview.test.ts` and `staff.test.ts`: 39 passed.
- `npx playwright test` on `orders-staff.spec.ts`, `detail-audit.spec.ts`, `staff-overview-mobile.spec.ts` and `readiness.spec.ts` (production build): 25 passed, 1 failed. The failure is T15 (the confirmation SMS link). The test order has an e-mail address, so its receipt goes by e-mail, and the local e-mail adapter rejected it (`REQUEST_REJECTED`), so nothing reaches the simulated SMS inbox the test reads. It failed the same way in three runs; this change does not touch checkout or customer messages. It was not run on `main` locally for comparison.
- In the first browser run, the fulfilment test failed once on an axe `document-title` result after a dialog refresh. It passed in the next two runs and in the final run, so it is recorded as a flake, not fixed.
- Screenshots of the list and order screen at 1440 px and 390 px were checked by eye. They were not committed.
- Not run: the rest of the browser suite, the other integration files, the opt-in Playwright configs, real devices and screen readers. No staging check was run.
- PR #44: CI ("Build, data and browser checks") passed on head `738a9aa`, including the full browser suite. Merged as `c112bce` on 6 December 2026; the staging response then returned HTTP 200 and `X-Beautybox-Revision: c112bce11c43ca92a9922650834a51a51cd84804`. This confirms the build identity only; the new screens were not exercised on staging.

## Design screenshots written only on request, 6 December 2026

Source: `origin/main` at `1e2edaf`, with the change on `chore/design-screenshots-opt-in` before commit. Windows, Node 24.22.2, local PostgreSQL and simulated providers, Chromium only.

- `npx tsc --noEmit -p .` and `npx eslint` on the three changed test files: passed with no errors.
- `npx playwright test tests/e2e/staff-dashboard-reference.spec.ts`: 6 passed. The four overview screenshots were written to `test-results/design-screenshots/staff-dashboard/`, and `git status` showed no change to the committed screenshots.
- `npx playwright test tests/e2e/purchase-flow-part-a.spec.ts`: 3 passed. 25 screenshots were written to `test-results/design-screenshots/purchase-flow/`, and the committed screenshots were unchanged.
- `UPDATE_DESIGN_SCREENSHOTS=1 npx playwright test tests/e2e/staff-dashboard-reference.spec.ts --grep "comparison screenshots"`: 1 passed and rewrote the four committed overview screenshots, confirming the opt-in path. Those files were then restored; this PR does not change any screenshot.
- Not run: `npm run verify`, the rest of the browser suite and the integration tests, because only test helpers and documentation changed.
- After merging `origin/main` at `2a1bb47` (agent skill documentation only) into the branch on 6 December 2026: `npm run verify` passed (314 unit tests, typecheck, lint, token, contract and image checks) and `npm run build` passed. The browser tests were not rerun, because the merge brought in documentation only.
- After merging `origin/main` at `ac17843` (launch status reconciliation, documentation only) into the branch on 6 December 2026: the only conflict was this file, resolved by keeping both entries. `npm run verify` passed (314 unit tests, typecheck, lint, token, contract and image checks) and `npm run build` passed. The browser tests were not rerun, because the merge brought in documentation only.

## Launch status reconciliation — 6 December 2026

Source: `origin/main` at `2a1bb47`, with documentation changes on `docs/reconcile-launch-status`.

- Compared the current status section with DR-063, DR-076, DR-078, the release checklist, test evidence and merged Git history.
- The staging response on 6 December returned HTTP 200 and `X-Beautybox-Revision: 2a1bb472060cc66ea8535d33c33bac2b2161290e`; this checks the build identity only.
- `git diff --check`: passed after the documentation edits.
- Not run: application build, unit, integration, browser, device and screen-reader tests; this change updates documentation only. Hosted settings, provider accounts and operational sign-offs were not rechecked.

## Agent skill setup — 6 December 2026

Source: `origin/main` at `1e2edaf`, plus documentation changes on `chore/mattpocock-skills-setup` in a separate worktree. The existing local `main` changes were not touched.

- `gh repo view --json nameWithOwner,url,hasIssuesEnabled`: confirmed `Joshuahobby/BeautyBOX` and GitHub Issues enabled.
- `gh label list --limit 100 --json name`: confirmed the five configured triage labels after adding four missing labels; `wontfix` already existed.
- `git diff --check`: passed after the documentation changes.
- Not run: application build, unit, integration or browser tests; this change adds agent documentation and issue labels only. No staging or production check was run.

## Shopping-flow redesign and stress review, 6 December 2026

Source: `4334a60` with worktree changes on `design/shopping-flow-review`. Windows, Node 24.22.2, local PostgreSQL and simulated providers.

- `npm run verify` passed after the final code changes. 314 unit tests, typecheck, lint, token, contract and image checks passed.
- `npx playwright test tests/e2e/shopping-flow-review.spec.ts tests/e2e/marketplace-homepage.spec.ts tests/e2e/purchase-flow-part-a.spec.ts`: 17 passed, including the full simulated guest purchase, homepage quick-add, reduced motion and 320 to 1920 px purchase-flow checks. The fixture route assertion expected HTTP 404 for a streamed not-found page and failed. The revised assertion checks for the not-found UI and absence of the fixture controls. The final `npx playwright test tests/e2e/shopping-flow-review.spec.ts` passed all 5 tests against a fresh build.
- Local Playwright checked every fixture mode at 320, 390, 768 and 1440 px with zero document overflow. At 320 and 1440 px, the final worst-case fixture had zero scoped axe violations, passed shade keyboard focus and return, and fit at 200% root text size. The first axe pass found a label mismatch on the photo fallback. Removed the redundant link and rescanned.
- In the local preview at 390 px, the checkout order-summary link moved focus to its heading and cleared the sticky header.
- Not run: the whole browser and integration suites, true browser zoom, physical phones, manual screen readers and hosted checks. The fixture is local-development only and covers the real homepage card and checkout summary. See [SHOPPING-FLOW-REVIEW.md](SHOPPING-FLOW-REVIEW.md).

## Shopping-flow review — 5 December 2026

Source: `origin/main` at `4334a60`, with uncommitted changes on `design/shopping-flow-review`. Windows, Node 24.22.2 (the repository requests Node 22), isolated local PostgreSQL on port 54339 and synthetic data only.

- `npm run verify`: passed; token, contract and image checks, typecheck, lint, and 314 unit tests in 41 files.
- `npx playwright test tests/e2e/shopping-flow-review.spec.ts tests/e2e/checkout-location-picker.spec.ts`: 9 passed in Chromium, including cart-load retry, express-checkout failure recovery, example-area selection and checkout location retry.
- `npx playwright test tests/e2e/purchase-flow-part-a.spec.ts --grep 'full guest purchase flow|express buy-now'`: 2 passed in Chromium, including the synthetic product-to-confirmation path.
- Local Chromium preview: inspected the homepage at 1280 px, product and checkout at 390 px, used express buy-now to reach checkout, and inspected the two-column delivery choices. This is not a real-device check.
- Not run: full suite of integration and browser tests, a systematic worst-case fixture/toggle, screen-reader, zoom, RTL, all viewport and real-phone checks. Staging was not accessed or deployed. A comprehensive visual review of every state remains outstanding.

## PR #39 merge build ? 5 December 2026

Source: merge `2f6a59e` (branch `4c96e13`, main `7620bd1`). `npm run build` passed locally. Integration and browser tests were not run for this documentation merge; the requested verification was the production build. No deployment was run.

## Clear cart merge with delivery picker ? 5 December 2026

Source: merge `1eb30e6` (feature `bc4ad40`, main `dcb0e68`). `npm run build` and `npm run contract:check` passed locally. Integration and browser tests were not run for this merge; the requested verification was the production build. No deployment was run.

## Delivery location picker ("Deliver to", DR-093, CC-31) — 5 December 2026

- **Source:** branch `fix/header-deliver-to`, from `origin/main` at `053d018` (`Merge pull request #35 from Joshuahobby/design/staff-workspace`). The checks ran on the change before it was committed as `d7e96e0` (same content) and opened as draft PR #38, in a separate worktree (`C:/Users/Public/Joshua Backup/BeautyBOX/wt-header-deliver-to`); the main checkout's uncommitted work was not touched. Environment: Windows, Node 24.22.2 (the project asks for Node 22; `npm ci --engine-strict=false` installed the worktree from the same lockfile), local PostgreSQL test database on port 54329, production build on port 3100, Chromium only.
- **Commands run and results:**
  - `npm run verify --engine-strict=false` → **PASS (exit 0)**, run last, after every change below:
    - `design:tokens:check`: `tokens.css is up to date`
    - `contract:check`: `[contract] v1.2 matches generated additions to the pinned v1.1 baseline` (includes CC-31, `POST /delivery/check`)
    - `images:check`: `Responsive image hashes match all 64 sources and 192 variants.`
    - `typecheck` and `lint`: 0 errors, 0 warnings
    - `test:unit`: **38/38 files, 296/296 tests passed**, including the new `tests/unit/delivery-location.test.ts` (parsing and rounding, area rebuild, malformed values, fee kept only when deliverable, fee wording, save/read/forget, change signals within and across tabs, migration of the old area key without the landmark, blocked storage).
  - `npm run test:integration` → **24 files passed, 2 skipped; 219 tests passed, 6 skipped.** The new `tests/integration/delivery-check.test.ts` and the updated `contract.test.ts` passed 11/11: inside coverage is deliverable and London is outside; with bands, Remera is RWF 1,500 (0-2 km) and Kimihurura RWF 2,000 (2-4 km); with the Kigali coverage, a point beyond 20 km goes to staff review; the route answers a guest with the rounded pin and creates no quote or checkout rows; no session gives 401, another origin 403, and an out-of-range or extra field 422.
  - `npx playwright test` (full suite, default config) → **106 passed, 11 skipped.** The 11 skipped tests need their own configs and were run separately (below). This run came before the two fixes listed under "Found and fixed".
  - `npx playwright test -c playwright.bands.config.ts` (distance-band pricing, as on staging, with no Places key) → first run **15 passed, 1 failed**; after the fix, **16/16 passed**.
  - `npx playwright test -c playwright.quote-isolation.config.ts` (deliberately invalid synthetic sandbox signer; no provider request is possible) → **1/1 passed**.
  - After the final change: `npx playwright test tests/e2e/header-deliver-to.spec.ts tests/e2e/marketplace-homepage.spec.ts tests/e2e/checkout-location-picker.spec.ts` → **24/24 passed**. The 8 tests in `header-deliver-to.spec.ts` cover: the pill picker (focus, search, six areas with fees, axe clean, choose, announce, reopen, Escape, reload, forget); current location sent in the request body only, saved, carried into checkout and priced by the checkout quote; place search saving Kimironko Market and refusing Musanze; declined location access; the product page and header in step; the phone sheet with focus kept inside and no horizontal scroll at 390 px; the homepage fee band; checkout starting from a saved area and following a header change (`PATCH` destination `-1.941, 30.1015`).
- **Found and fixed:**
  - `checkout-bands.spec.ts` "GPS success…" failed on a page-wide text match: checkout now saves the pin, so the header also reads "Current location". The test now looks in the main content and also checks that the header shows the saved pin.
  - Visual review: screenshots at 390 px and 1280 px (picker, search results, the outside-coverage alert, areas, header after saving, homepage fee band, product page, current location) were taken with a temporary spec and kept outside the repository. On phones the header row cut "fee shown at checkout" to "fee shown at chec…"; the row now shows the fee only once it is a known amount, and a test checks this.
  - The purchase-flow browser test rewrites comparison screenshots in `docs/design-explorations/purchase-flow/screenshots/`; those were restored after each run and are not part of this change.
- **Not run, and why:**
  - A real phone's location and a screen reader: browser location was emulated, and there was no device or assistive-technology pass.
  - Google Places search: no key locally; the place search tests use the fake places provider. The bands config checks that checkout hides search without a key; the header picker uses the same rule (set in the shop layout) but has no bands-mode browser test.
  - Browsers other than Chromium, and staging: nothing is committed or merged.
- **Delivery promise (DR-094), added afterwards:** the product page and the Help FAQ now show the `deliveryPromise` setting instead of a fixed "within 3 hours". `npx vitest run --project unit tests/unit/delivery-promise.test.ts` → 2/2 passed. `npx playwright test tests/e2e/orders-staff.spec.ts tests/e2e/header-deliver-to.spec.ts tests/e2e/purchase-flow-part-a.spec.ts` → **21/21 passed**; the staff-settings test now also checks that, with the promise saved, the product card starts "Delivered within 3 hours in Kigali. Sent from…" and the FAQ answer includes it, and that with it cleared neither mentions hours. The purchase-flow screenshots were restored again. `npm run verify --engine-strict=false` then passed (exit 0): **40/40 unit files, 307/307 tests**, tokens, contract, image hashes, typecheck and lint clean.
- **After merge (PR #38, `dcb0e68`):** both hosts returned `X-Beautybox-Revision: dcb0e68` at 21:00 UTC. A Chromium script (kept outside the repository; the access code was passed in an environment variable and never written down) signed in through the access page and checked: the picker opened with the six areas and no place search (staging has no Places key); "Use my current location" (emulated at Kicukiro) was checked as deliverable at RWF 1,500 (0-2 km) and the row then read "Deliver to: Current location · RWF 1,500"; the product card followed it and showed the settings promise "Delivered within 3 hours in Kigali.", as did the Help FAQ answer; no console errors. Read too early, the product card still shows the example area until the page finishes loading.
- **Upstream:** `origin/main` moved to `cf71a97` (PR #37, staff dashboard) during this work. It shares only `docs/PROGRESS.md` and `docs/TEST-EVIDENCE.md` with this change (both add a section at the top) and uses no new decision or contract numbers, so DR-093 and CC-31 stay free. It was merged into the branch after the change was committed (`d7e96e0`, merge `066eec8`); the only conflict was the top of this file, resolved by keeping both entries. On the merged tree, `npm run verify --engine-strict=false` passed again (exit 0): tokens, contract, image hashes, typecheck and lint clean, **39/39 unit files and 305/305 tests** (now including upstream's `staff-overview-math` tests). The integration and browser suites were not re-run after the merge: upstream changed only staff pages and their tests, and CI runs everything on the pull request.

## Staff dashboard rebuild — 5 December 2026

Source: `053d0189e2ef94459f05d9a35469dd9d9e5fe2f5` plus local changes on `design/staff-dashboard-reference`. Environment: Windows, local PostgreSQL cluster (`beautybox_test`), production build on port 3100.

- `npm run verify` passed: tokens, contract, image hashes, typecheck, lint, 38 unit files and 295 tests, including `tests/unit/staff-overview-math.test.ts` (Kigali day boundaries, period ranges, percent change, variant names, wait labels, 2-unit threshold).
- `npx vitest run --project integration tests/integration/staff-overview.test.ts`: 9 passed. Covers sales from confirmed payments only (unpaid and cancelled orders left out, previous-week shift), counter order and lane changes through real order commands, no contact details in counter data, shelf order with reserved stock counted as unavailable, offer grouping, and payment queues only for finance roles.
- Playwright, `orders-staff` + `staff-dashboard-reference` + `staff-overview-mobile`: 17 passed, 1 failed. After the final layout edits, `staff-dashboard-reference` + `staff-overview-mobile` passed 8 of 8. The specs check no horizontal scroll at 320, 390, 768, 1024 and 1440 px; that support sees no sales, average order value or shelf; that finance sees sales but not the shelf or offers; operations period and shelf-filter links with `aria-current`; and that the Paid lane opens `/staff/orders?state=PAID`. The shared fixture fails a test on any CSP violation; none occurred. Screenshots: `docs/design-explorations/staff-dashboard/screenshots/overview-{390,768,1024,1440}.png`.
- The first run failed `receipt warning follows the saved Customer messages switch`, because the warning had moved into the collapsed checks list. Fixed by showing staff-controlled switches as visible notices; the test then passed.
- `T15: the confirmation SMS link opens the order once` failed in every run: payment is confirmed but the simulated SMS inbox shows no messages. No changed file touches ordering or messaging; the cause is not yet confirmed.
- One run also failed photo upload and A07, with "No staff access" mid-test. Other local worktrees share `beautybox_test` and port 3100; a rerun with no other test processes passed both. The local PostgreSQL cluster also stopped once without a shutdown entry in its log and was restarted with `npm run db:local start`.
- Not run: the full browser and integration suites, physical-device and screen-reader testing, deployment.


## Simpler checkout and delivery-fee fix (DR-092) — 3 December 2026

- **Source:** branch `design/purchase-flow-part-a`, on top of `9bd38c7` (`fix(a11y): replace 3-letter map-pin abbreviations with MapPin icon (WCAG 2.5.3)`). Environment: Windows (`C:/Users/Public/Joshua Backup/BeautyBOX/app`); `docs/RELEASE-CHECKLIST.md` and untracked `check-db.mjs` left untouched.
- **Commands run and results:**
  - `npm run verify` → **PASS (exit 0)**:
    - `design:tokens:check`: `tokens.css is up to date`
    - `contract:check`: `[contract] v1.2 matches generated additions to the pinned v1.1 baseline`
    - `images:check`: `Responsive image hashes match all 64 sources and 192 variants`
    - `typecheck` (`next typegen && tsc --noEmit`): 0 errors
    - `lint` (`eslint .`): 0 errors, 0 warnings
    - `test:unit` (`vitest run --project unit`): **36/36 test files, 283/283 unit tests passed** (includes new `tests/unit/delivery-estimate.test.ts` with 4 tests covering Kicukiro 0–2 km RWF 1,500, Kimihurura match, >20 km `staffReview`, and `NaN` handling).
  - `npx next build` → **PASS (exit 0)**: Next.js 16.4.6 (Turbopack) production build compiled and generated all routes including `/checkout`.
  - `git grep -n "Confirm pin and get fee\|Accept fee and continue\|Who is receiving\|Continue to delivery\|Review delivery" -- src tests scripts` → **PASS** (no removed checkout labels remain; only unrelated `src/messages/en.ts:129: deliveryHeading: "Review delivery first"`).
- **Not run locally, and why:**
  - `npm run test:integration`, `npm run test:e2e`, and a live browser run: PostgreSQL server binaries are not installed in this Windows environment. Both suites run in GitHub Actions CI on draft PR #32 (`design/purchase-flow-part-a`).
  - Staging deployment: not run; merging to `main` deploys staging and awaits founder approval.

## Purchase flow screens, Part A (DR-087..DR-091, CC-30) — 3 December 2026

- **Source:** branch `design/purchase-flow-part-a`, branched from `origin/main` at `052e93e` (`Merge pull request #31 from Joshuahobby/fix/od-005-wordmark-email`). Environment: Windows (`C:/Users/Public/Joshua Backup/BeautyBOX/app`); uncommitted Conductor doc entries (`DR-077`–`DR-086`) preserved, `docs/RELEASE-CHECKLIST.md` and untracked `check-db.mjs` left untouched.
- **Commands run and results:**
  - `node scripts/contract/build-contract.mjs` → PASS (`[contract] wrote v1.2 from pinned v1.1 baseline`, adding `CC-30` `POST /order-access/lookup`).
  - `npm run verify` → **PASS (exit 0)**:
    - `design:tokens:check`: `tokens.css is up to date`
    - `contract:check`: `[contract] v1.2 matches generated additions to the pinned v1.1 baseline`
    - `images:check`: `Responsive image hashes match all 64 sources and 192 variants`
    - `typecheck` (`next typegen && tsc --noEmit`): 0 errors
    - `lint` (`eslint .`, including strict CSP `forbid-dom-props` / `forbid-component-props`): 0 errors, 0 warnings
    - `test:unit` (`vitest run --project unit`): **35/35 test files, 279/279 unit tests passed** (adds `tests/unit/purchase-flow-part-a.test.ts` verifying all 6 `KIGALI_ZONES` coordinates lie inside both `KIGALI_COVERAGE` and `DEMO_COVERAGE` with valid Silverback Mall distance-band fees, deterministic CSS swatch tone mapping without inline styles, SSR-safe `runViewTransition`, and deferred `afterCommit` focus ordering across asynchronous `document.startViewTransition` callbacks).
  - `npx next build` → **PASS (exit 0)**: full Next.js 16.4.6 production build compiled and generated all routes including `/api/v1/order-access/lookup`, `/products/[slug]`, `/cart`, `/checkout`, `/payment/[attemptId]`, `/order-access`, `/orders/[orderId]`, `/help`, and `/help/[topic]`.
  - Headless Chromium production-server visual, overflow, CSP & axe sweep (`next start --port 3199`, `reducedMotion: "reduce"`, synthetic client API fixtures for DB-backed endpoints while local PostgreSQL is absent):
    - **0 px horizontal overflow** at `320, 390, 768, 1024, 1440, 1920` px across `cart`, `checkout-delivery`, `payment-waiting`, `order-access`, and `help`.
    - **0 Content-Security-Policy violations** and **0 axe-core WCAG 2.0/2.1/2.2 A & AA violations** at `390` and `1440` px.
    - Comparison PNG screenshots captured and inspected at `390, 768, 1024, 1440` px (`docs/design-explorations/purchase-flow/screenshots/`). Visual inspection caught and fixed a `[hidden]` specificity issue on `.faqAnswer` (`display: flex` overriding `[hidden]`) so collapsed FAQ panels hide cleanly.
  - Added full PostgreSQL-backed conformance & browser tests for CI:
    - `tests/integration/contract.test.ts`: exercises `POST /order-access/lookup` (422 malformed reference, 200 `READY` for authorized guest viewer, 200 `LINK_SENT_IF_MATCH` for unauthenticated viewer).
    - `tests/e2e/purchase-flow-part-a.spec.ts`: exercises the full guest journey (`product` inline 44 px shade selector → `cart` steppers & promo fallback → `checkout` validation focus/clear-on-retype & 44 px Kigali zone map pin → sandbox `payment` waiting → `order` confirmation & timeline → `/order-access` invalid/valid lookup & stranger privacy check), express buy-now (`Buy now with MoMo / Airtel` → `/checkout`), ≥ 44 px hit targets, visible focus, `prefers-reduced-motion: reduce`, and 320–1920 px overflow checks.
  - **PR #32 CI runs `47035155054` (`a78ca49`), `47054569617` (`ff95c52`), and follow-up fixes:**
    - `npm run verify` → **PASS**; `npm run test:integration` → **PASS (23/23 files, 214 passed, 6 skipped)** including `CC-30` `POST /order-access/lookup`; `npm run build` → **PASS**; Vercel preview deployments (`Vercel – app`, `Vercel – beautybox`) → **PASS**.
    - Run `47035155054` passed `81/89` browser checks; commit `ff95c52` fixed `startViewTransition` step-heading focus timing (`src/lib/view-transition.ts` + `CheckoutFlow.tsx`), the invalid-submit first-field focus assertion (`layout-a11y.spec.ts`), and `#lookup-reference-error` vs `.visually-hidden` disambiguation (`purchase-flow-part-a.spec.ts`), raising run `47054569617` to **86/89** browser checks passing (including all 4 `delivery-rebuild.spec.ts` cases and all 3 `purchase-flow-part-a.spec.ts` cases).
    - Run `47054569617` surfaced 1 remaining WCAG 2.1 A (`wcag21a`) rule at 360/768/1440 px in `layout-a11y.spec.ts`: `label-content-name-mismatch` on `LocationControls.tsx` map-pin buttons because their visible badge showed 3-letter `zone.shortCode` (`Kic`, `Rem`, `Kim`, …) while `aria-label` held the full neighbourhood name (`Map pin: Kicukiro · …`). Replaced the abbreviated text inside `.zoneMapPinDot` with a `<MapPin>` SVG icon (full zone names remain in the adjacent chip list) and added `"wcag21a"` to `purchase-flow-part-a.spec.ts`'s axe tag list.
- **Not run locally, and why:**
  - `npm run test:integration` and full DB-backed `npm run test:e2e`: PostgreSQL server binaries (`pg_ctl.exe` / PostgreSQL 15+) are not installed in this Windows environment (`node scripts/db/local-postgres.mjs status` exits 1: `PostgreSQL server binaries not found`). Never counted as locally passed; both suites run against real PostgreSQL 16 in the draft pull request's GitHub Actions job (`Build, data and browser checks`, `.github/workflows/quality.yml`).
  - Staging deployment and live pawaPay / Google / Resend calls: not run; merging to `main` deploys staging and awaits founder review and CI green.

## Registered-name / consent reconciliation — 1 December 2026

- **Source:** branch `docs/reconcile-registered-name-consent` @ c87453780b8994dd679a75c83549a77d7558ed98, based on main `742dea9`; registered-seller confirmation (d8856ca) and consent versioning (f081494, e7bb88d, 410f1fd) on WIP `origin/wip/2026-11-24-local-reconcile` @ bd82cc3 — not an ancestor of origin/main.
- **Worktree environment:** WT2 `C:/Users/Public/Joshua Backup/BeautyBOX/app`, main @ `742dea9`, synced with origin/main (0 ahead/0 behind); dirty checkout preserved (uncommitted DR-078 pawaPay row, PROGRESS and TEST-EVIDENCE edits, untracked `check-db.mjs` untouched).
- **Verify:** `npm run verify` PASS exit 0 — 274/274 unit tests (34 files), contract v1.2 vs pinned v1.1 baseline, typecheck/eslint OK.
- **Not run:** integration tests (no local PostgreSQL), browser suite, staging deployment.
- **Linked evidence:** draft PR #28, DECISION-LOG DR-079, PROGRESS dated entry, RELEASE-CHECKLIST G0 row.
- **No gate moved, nothing closed.** Founder approval pending.

## Demo products withdrawn from the staging catalogue — 30 November 2026

- **Source:** branch `forge/demo-product-removal`, from `main` at `98951cf` (synced with `origin/main`). Environment: this Windows machine, Node 22.23.5 from the Hermes scratch cache; no local PostgreSQL is available in this environment.
- **Change:** `scripts/seed-staging.ts` no longer seeds demo products (synthetic catalogue, the design's 27 products, demo season offers, demo bundles — the staging catalogue now holds only real reviewed products); new `scripts/ops/withdraw-demo-products.ts` withdraws existing demo rows from a database (products archived, variants/lots deactivated, offers and demo bundles ended, media rejected; VERIFIED products never matched), refused on production and gated on the STAGING database profile for staging; dry-run by default, `--apply` to execute.
- **`npm run verify`:** passed — design tokens up to date, pinned contract (v1.2 unchanged), responsive-image hashes match all 64 sources and 192 variants, `next typegen` + `tsc --noEmit` (0 errors), ESLint (0 errors, 0 warnings), 274/274 unit tests (34 files).
- **Not run:** none — the withdrawal against the staging database **was executed by the founder** (`scripts/ops/withdraw-demo-products.ts --apply` with founder-held staging credentials), and catalogue read-back in Staff → Stock confirms **zero active SYNTHETIC_DEMO/REFERENCE_DEMO products remain**. Dry-run previously listed exactly 27 demo products (all SYNTHETIC_DEMO/REFERENCE_DEMO), 60 variants/lots deactivated, 60 offers ended, 4 demo bundles ended, zero VERIFIED products touched.
  - `npm run test:integration` and `npm run test:e2e`: no local PostgreSQL exists in this environment, and the changed files are not imported by integration tests;
  - the staging deployment: no deployment is made from this task.

## Physical stock count — 30 November 2026 (verified)
- **Counter:** Ellen CYUZUZO
- **Status:** Physical count completed; stock imported into staging catalogue and verified by staging read-back — imported SKUs, quantities, and lots match the physical count.
- **Demo products:** Removed from staging catalogue — Forge PRs #26/#27 merged to `main` (@ `742dea9`), `--apply` executed against staging by founder, Staff → Stock read-back confirms zero active SYNTHETIC_DEMO/REFERENCE_DEMO products remain.
- **Pick test:** Completed — one physical item picked from an imported order, matched to shade, photo, price, and remaining quantity.
- **Photos:** All real, licensed for use (founder confirmed).
- **Import details:** Via `/staff/stock/import` using `STOCK-IMPORT.md` 8-column CSV, preview/apply on staging.

## Distance-band delivery routing (DR-076) — 30 November 2026

- **Source:** branch `feat/distance-band-routing`, from `main` at `b7f7762` (synced with `origin/main`, 0 ahead/behind). Environment: this Windows machine, Node 22.23.5 from the Hermes scratch cache, project-local PostgreSQL 16 on port 54329, synthetic seed data only. System Node 24 was not used (it fails `EBADENGINE` against the `engines` range).
- **No migration:** the change reuses the existing `distance_metres` columns on `commerce.delivery_quotes` and `commerce.orders`; `prisma migrate diff` from the migrated database to `schema.prisma` reports an empty migration.
- **`npm run verify`:** passed — design tokens up to date, the pinned contract (v1.2 regenerated with CC-29 via `scripts/contract/build-contract.mjs`; `npm run contract:check` passes), responsive-image hashes match all 64 sources and 192 variants, `next typegen` + `tsc --noEmit` (0 errors), ESLint (0 errors, 0 warnings), and **274/274 unit tests** (34 files). The new `tests/unit/bands.test.ts` covers Haversine (0 m at the dispatch point, ~111 km per degree of latitude), every band edge (0, 2, 4, 6, 8, 12, 20 km) and its RWF fee (1,500 / 2,000 / 2,500 / 3,000 / 3,500 / 4,500; 0 and staff review beyond 20 km), and the adapter: `OK` within 20 km, `REQUIRES_REVIEW` beyond 20 km with no Google call, `UNAVAILABLE` for non-finite input. The new `tests/unit/env.test.ts` cases confirm `ROUTING_PROVIDER=bands` validates locally and in production with no Google key, that `google` still requires `GOOGLE_ROUTES_API_KEY`, and that `fake` is refused in production.
- **`npm run test:integration`:** **214 passed, 0 failed, 6 skipped** against real local PostgreSQL. `contract.test.ts` validates every response (including `StaffOrder.distanceMetres`) against the regenerated v1.2 contract; additional-properties conformance passed.
- **No provider calls anywhere:** the bands adapter computes Haversine locally and never contacts Google. No Google key, billing account, routing call, live pawaPay or SMS was used, and no secret appears in chat, Git or commits.
- **Not run:**
  - the browser suite (`npm run test:e2e`): the staff override is covered by unit and integration tests only; no Playwright case covers the Staff → Orders override dialog yet;
  - the staging deployment and any hosted check (the founder applies the environment change and pushes; DEPLOYMENT.md, "Distance bands on staging");
  - live Google: blocked by the owner's closed billing account (DR-052); no motorcycle coverage or road fee is claimed verified.

## Real-device / assistive-technology review (Lens) — 30 November 2026
- **Source:** staging `https://staging.beautyboxmarket.com` @ revision `742dea9` (main). Authenticated via founder-held staging access code at `/access`. Environment: headless Chromium driven via terminal+node from repo install (Hermes browser backend unavailable — cloud billing depleted + local profile lock). Reviewed at 320/360/768/1440px widths.
- **axe WCAG 2 A/AA:** run on every page state (67 records in findings.json).
- **Full checkout completed** via pawaPay sandbox: order **BB-A839-CWVZ**, "Payment confirmed · RWF 14,890 received" (RWF 13,390 + RWF 1,500 delivery), distance-band fee shown before payment ("Straight-line delivery from Silverback Mall · Band 0-2 km · RWF 1,500"), MTN MoMo 0783 456 789 at 360px.
- **Findings:** Blocker: none. Major: **M1 — checkout effectively requires location sharing** — place search degraded ("Place search is unavailable"), Google Embed map renders as empty grid (billing closed, DR-052), landmark-only entry did not confirm a pin or show a fee; users denying geolocation have no tested manual fallback. Minor: 6 (region landmark violations site-wide; checkout steps lack h1; product-card h3 heading order; shade dialog lacks aria-modal and trigger lacks aria-haspopup/aria-expanded; phone validation silent on spaced input; Categories trigger not in tab order at 1440px). Suggestion: 3 (aria-live on "Added to cart" toast; empty search moves focus to body; promo code field present but inactive).
- **Verified working:** skip-to-content first in tab order at all widths; labelled search input; cart panel focus management (open→"Close cart", trap, Escape→trigger); shade carried into cart and dialog focus return; Categories panel keyboard-usable at ≤768px with Escape focus return; zero axe violations on cart panel, shade dialog, categories dialog.
- **Not verified:** order e-mail after sandbox order; wrong-code error message (siteAccess rate limit exhausted during review); Airtel Money path (only MTN MoMo exercised); "Use my current location" on real device (geolocation overridden via Playwright); real device + TalkBack/VoiceOver testing (headless Chromium only).

## Bundles (DR-075) — 29 November 2026

- **Source:** branch `feat/bundles`, from `main` at `8cf0e36` plus the docs commit of PR #22. Same environment as the entries below.
- **Migration:** `20261201000000_bundles` was applied to the local development and test databases. `prisma migrate diff` from the migrated database to `schema.prisma` reports an empty migration.
- **The plan was checked against staging, read-only:** the 12 products in `src/content/real-bundles.ts` exist on staging as published `VERIFIED` products with one active option each. No staging data was written.
- **`npm run verify`:** passed, with **250/250 unit tests**. The new `bundle-price.test.ts` (6 cases) checks that:
  - a complete set takes 10% off each product, rounded to RWF 100;
  - only complete sets count;
  - an offer and a bundle never stack, with the better price winning either way;
  - a unit is used in one set only, filling the higher percentage first;
  - the dearest option goes first;
  - the homepage set price matches.
- **`npm run test:integration`:** **214 passed, 0 failed, 6 skipped**. The new `bundles.test.ts` (5 cases) checks that:
  - the saving is charged through cart, checkout and payment and stored on the order lines (one set: RWF 1,500 and RWF 1,200; the second cleanser pays full price);
  - with a better offer the product keeps its offer price;
  - ending the bundle restores full prices at once, and ending it twice is refused;
  - archived products, and real products mixed with demo products, are refused, with 2 audit events;
  - the design's four demo bundles are added once;
  - real bundles are planned with their prices, written only on apply, and never twice.
  - `contract.test.ts` also creates, lists and ends a bundle, and gets 403 for SUPPORT.
- **Browser suite:**
  - **Full run:** **85 passed, 1 failed** of 86. The failure was the new `bundles.spec.ts`, at its check after ending the bundle: the bundle's name also appears in the "Reason for ending" label, so the locator matched two elements. Everything before it had passed: the Staff create, the cart savings of RWF 500 and RWF 1,200 on RWF 17,500, and checkout and the paid order at RWF 15,800.
  - **Fix and re-run:** the check now looks for the table row, and the spec passed on its own.
  - The full run includes `marketplace-homepage.spec.ts` adding the Glow Routine demo bundle, and `/staff/bundles` in the staff accessibility sweep.
- **GitHub Quality on `247ab8b`:** [run 46287707308](https://github.com/Joshuahobby/BeautyBOX/actions/runs/46287707308) had **85 passed, 1 failed**.
  - **The failure:** `purchase.spec.ts` › "variant choice is required…", a test this branch does not change. `getByText('Choose a shade before adding this item.')` matched two elements, the streaming duplicate that AGENTS.md describes.
  - **The fix:** the test's three locators now use `.filter({ visible: true })`. The test then passed 8 times out of 8 locally (`--repeat-each 8`).
  - **A side result:** repeating the whole purchase file three times also failed "guest buys a shade variant…" on the third repeat. That repeat buys the same seeded shade three times, so it ran out of stock. This comes from repeating a buying test, not from a defect.
- **Screens checked by eye (1440 px):**
  - the homepage's Bundle & save, showing the four demo bundles with database prices and today's Black Friday offers counted in;
  - the gift boxes;
  - Staff → Bundles.
- **Not run:**
  - the migration, seed or real-bundle command on staging, which the founder runs (DEPLOYMENT.md);
  - any hosted check;
  - GitHub Quality: the pull request's run is the CI evidence.

## Real season offers (DR-074) — 29 November 2026

- **Source:** branch `feat/real-offers` after `ad97431`, in the same environment as the entry below.
- **The plan was checked against staging, read-only:**
  - The founder's Supabase connection was used for read-only queries.
  - All 33 products in `src/content/season-offers.ts` exist on staging as published `VERIFIED` products.
  - Staging has one active ADMIN.
  - No stock lot records a cost, so margins could not be checked; discounts were capped at 20%.
  - No staging data was written.
- **`npm run verify`:** passed, with **244/244 unit tests**. The new `season-offers.test.ts` checks that:
  - the calendar runs from 27 November to 10 January in Kigali time, without gaps or overlaps;
  - January counts as the previous year's season;
  - the plan uses only real window keys, valid slugs and 10–20% off, 57 offers in all.
- **`npm run test:integration`:** **209 passed, 0 failed, 6 skipped**. The new `season-offers.test.ts` (3 cases) checks that:
  - planning writes nothing and prices each offer (20% off RWF 15,000 gives RWF 12,000);
  - unpublished, synthetic and unknown products are skipped;
  - an offer overlapping a staff offer is left alone;
  - applying creates the rest through `createOffers`, with audit events and the staff member's id;
  - running it again adds nothing;
  - windows already over are skipped;
  - an ambiguous ADMIN is refused unless one is named.
- **`scripts/ops/season-offers.ts` against the local database, without `--apply`:**
  - It printed every window in Kigali time and reported "0 new, 0 already made, 57 skipped", because the real products exist only on staging.
  - It created nothing.
- **Not run:**
  - the command against staging, which the founder runs (DEPLOYMENT.md);
  - the browser suite again. The demo seed's refactor to the shared calendar is covered by the integration test, which still adds 8 Black Friday offers.

## Real offers — 29 November 2026

- **Source:** `main` at `3d78ec6`, plus branch `feat/real-offers` (DR-073, CC-27, migration `20261130000000_offers`).
- **Environment:** a Linux container with Node 22.23.5, PostgreSQL 16.15 and Chromium 158, using synthetic seed data only. The local clock was 29 November 2026, so the seeded Black Friday Weekend demo offers were live during the browser runs.
- **Migration:** applied to the local development and test databases. `prisma migrate diff` from the migrated database to `schema.prisma` reports an empty migration.
- **`npm run verify`:** passed. It covers token, contract and image checks (64 sources, 192 variants), typegen, `tsc`, ESLint and **241/241 unit tests**, including the new `offer-price.test.ts`.
- **`npm run test:integration`:** **206 passed, 0 failed, 6 skipped**. The new `offers.test.ts` (8 cases) checks that:
  - the offer price is charged through cart, checkout, payment and the order line (20% off RWF 15,000 gives RWF 12,000 per unit);
  - an offer that ends while the item is in the cart is reported as `PRICE_CHANGED` with the earlier price;
  - catalogue filters and the price sort use the offer price;
  - an offer has no effect before it starts;
  - offers on one product cannot overlap, ending one works once, and the period is free again afterwards, with 3 audit events;
  - archived products and windows already over are refused;
  - the demo seed adds the season calendar once (8 Black Friday offers).
- **`contract.test.ts`:** creates, reads, lists and ends an offer through the API, and gets 403 for SUPPORT.
- **Browser suite:**
  - **First run:** all **84** cases passed (`npx playwright test --trace off`, production build).
  - **Changes after that run:** the homepage offers band now hides when no offer is live, the new `offers.spec.ts` was added, and `/staff/offers` joined the staff accessibility sweep in `detail-audit.spec.ts`.
  - **Second run (those three specs):** 17 passed. `offers.spec.ts` failed once on its last check, which matched a hidden duplicate of "RWF 6,000". Its checks were changed to use visible elements only, and it then passed.
  - **What `offers.spec.ts` covers:** an ADMIN creates a 20% offer on Citrus Shower Gel in Staff → Offers. The product page then shows RWF 4,800 with RWF 6,000 struck through. The cart, the checkout and the paid order show RWF 4,800. Ending the offer in Staff restores RWF 6,000.
  - **Changed requirement:** the cart-panel case in `marketplace-homepage.spec.ts` now adds Satin Sleep Bonnet (RWF 4,500), the one design product on no seeded offer, because the Makeup Bag's price now depends on the date.
- **A warning that does not come from this branch:** pg prints "Calling client.query() when the client is already executing a query is deprecated" during `contract.test.ts`, from inside Prisma's transaction runner. Unchanged `main` (`3d78ec6`) prints the same warning in the same test.
- **Not run:**
  - the migration or the seed on staging, which the founder runs before the merge (DEPLOYMENT.md);
  - any hosted check;
  - GitHub Quality: the pull request's run is the CI evidence.

## Marketplace homepage made identical to the design — 29 November 2026

- **Source:** `main` at `fd66fd5`, plus branch `design/marketplace-homepage-v2` (DR-070 to DR-072).
- **Environment:** a Linux container with Node 22.23.5, PostgreSQL 16.15 and Chromium 158, using synthetic seed data only.
- **Visual check against the design:**
  - Full-page screenshots of the local page were compared side by side with the design's own screenshots at 1440, 1024, 768 and 390 px.
  - Page heights match the design to within 1 % (10,009 / 10,439 / 12,431 / 14,701 px against 10,001 / 10,417 / 12,335 / 14,734 px), including the 30–40 px demo notice.
  - The Offers, Gifts, Shop all and Skincare menus and the cart panel were compared with the design's state screenshots.
  - Shop, product, cart and help pages were checked at 1440 and 390 px with the new type and colours. None scrolls sideways.
- **Interactions (Chromium, local):**
  - Added a simple product, a Lip Hue shade, the Glow Routine bundle, the RWF 50,000 example box and Auburn 30″ braiding hair.
  - The cart then held 10 items at RWF 126,000, the sum of the regular prices: offer and bundle prices are display-only (DR-071).
- **`npm run verify`:** passed. It covers token, contract and image checks (64 sources, 192 variants), typegen, `tsc`, ESLint and **239/239 unit tests**.
- **`npm run test:integration`:** **198 passed, 0 failed, 6 skipped**.
- **Browser suite:** all **84** cases passed, including the rewritten `marketplace-homepage.spec.ts` (10 cases) and the updated rebuild, content, audit and purchase specs.
- **Earlier runs and what they changed:**
  - The first run found accessible names that did not start with their visible text (EN/FR, promo and card buttons, the cart badge). It also found tests that still expected the Part A page.
  - Changed requirement: the search field minimum in `storefront-rebuild.spec.ts` went from 240 px to 150 px. The design's tablet header leaves a field of 156–209 px. Between 641 and 767 px the "Search" button is hidden (Enter still searches).
- **Existing focus bug, fixed in `VariantDialog`:**
  - On unmodified `main`, focus fell to the top of the page in 3 of 12 runs after confirming a shade on a product page. The keyboard test therefore failed now and then.
  - Focus now returns explicitly to the dialog's trigger, and the test asserts it.
  - It passed 20/20 when repeated.
- **Not run:**
  - the staging seed or any hosted check;
  - GitHub Quality: the pull request's run is the CI evidence.

## Marketplace homepage, Part A — 29 November 2026

- Source: `main` at `56c00a3` plus the uncommitted homepage work on branch `design/marketplace-homepage` (DR-065 to DR-069). Run in a Linux cloud container with Node 22.23.5, PostgreSQL 16.15 (`PG_BIN=/usr/lib/postgresql/16/bin npm run setup:local`, synthetic seed only) and Chromium 158 from `/opt/pw-browsers`.
- `npm run verify` passed: token, contract and image checks, generated types, `tsc`, ESLint on the whole repository (including the CSP rule against inline `style`), and **239/239 unit tests**.
- Browser suite (`npx playwright test --trace off`, production build on port 3100 against the test database): **82 passed, 0 failed**. That includes the new `tests/e2e/marketplace-homepage.spec.ts` (8 tests): no sideways scroll at 320–1920 px; the department row on one line at 1024–1299 px and replaced by the Categories button at 1023 px; the Categories panel (focus, Escape, navigation); mega menus by hover, keyboard and mouse click; the shelf (12 cards, 8 on phones, Show all, tabs, Under RWF 10,000 chip, sorting); hero autoplay with a fake clock (8 s, paused while hovered or paused); no autoplay with reduced motion; and the cart panel (add, Escape returns focus, Go to checkout reaches "Who is receiving?"). Existing tests updated for the new markup: `storefront-rebuild`, `readiness`, `storefront-content`, `detail-audit`. The axe checks in those files pass at their widths.
- `npm run test:integration`: **197 passed, 1 failed, 6 skipped**. The failure is `contract.test.ts` › "covers every implemented operation": `expected [ 'POST /staff/products/bulk-action' ] to deeply equal []`. It is already on `main`: CC-26 (`e492dc2`) added that operation to the contract without a conformance case, and this branch changes nothing under `tests/integration`, `docs/api`, `scripts/contract` or `src/app/api`. PR #19 fixed it on `main` (`d655191`), and this branch has since merged `main`.
- Screens were checked by eye at 1440, 1024, 768 and 390 px on the local dev server.
- Not run: `npm run build` separately (the browser suite does its own production build), any push, pull request, GitHub Quality run, staging deployment or hosted check. The GitHub Quality run on PR #18 after the merge of `main` is the CI evidence. The first run on PR #18 ([run 46216901819](https://github.com/Joshuahobby/BeautyBOX/actions/runs/46216901819)) stopped at the integration failure above and skipped the browser step.

## Contract conformance for bulk publication (CC-26) — 29 November 2026

- `main` at `56c00a3` failed `contract.test.ts` › "covers every implemented operation" in GitHub Quality ([run 46010173045](https://github.com/Joshuahobby/BeautyBOX/actions/runs/46010173045) on `e492dc2`, [run 46021828829](https://github.com/Joshuahobby/BeautyBOX/actions/runs/46021828829) on `56c00a3`): `POST /staff/products/bulk-action` was in the contract but no test called it.
- The staff catalog scenario in `tests/integration/contract.test.ts` now calls it three times, validating each response against the contract:
  1. As OPERATIONS, archive the verified product and the synthetic `draft-item`. Both succeed.
  2. As ADMIN, publish both. The verified product is published. The synthetic one is refused on its own line (`PUBLICATION_BLOCKED`, field error `SYNTHETIC_RECORD`) and stays archived.
  3. As SUPPORT, get 403 with the contract's error body.
- Run in a Linux container with Node 22.23.5 and PostgreSQL 16.15, on synthetic seed data:
  - `contract.test.ts`: 6/6 passed.
  - `npm run test:integration`: **198 passed, 0 failed, 6 skipped**.
  - `npm run verify`: passed, with **239/239 unit tests**.
- No application code changed. Not run: the browser suite (this change touches tests and docs only), any deployment or hosted check.

## Bulk importer review outcomes and final verification — 26 November 2026

- Two independent read-only reviews examined the server finalize path. The first (`deleg_50c138b5`) reported a possible orphaned private derivative when a concurrent finalize or a crash landed between the storage write and the database update; finalize was then changed to reserve one immutable key (`products/<uploadId>.webp`) in the database **before** the private write and to converge concurrent or retrying finalizers on the already-stored object.
- The second review (`deleg_02d3568f`) returned "blocking" with two P1s: that every retry is refused after the 15-minute intent expiry, and that a signed-URL staging overwrite could make a retry derive different bytes and "reject the immutable-object collision indefinitely". Its line citations (`uploads.ts:124,166-190,181-185`) correspond to the pre-reservation version of the file, not the worktree file the same review also read. In the current file the expiry refusal (`src/modules/media/uploads.ts:156`) is reachable only when no derivative was reserved **and** written; a reserved derivative is recovered through the same intent with no expiry gate (`finishStored`, uploads.ts:128–151), a reserved record never re-derives from staging, and the immutable-key collision path (uploads.ts:203–217) finishes with the existing object rather than rejecting. The refusal text for the never-written case is deliberate: no storage object exists, so starting a new intent leaves nothing orphaned.
- Two unit pins were added for the exact disputed edges in `tests/unit/media-finalize-recovery.test.ts` (now 5 tests): an expired intent whose reserved key was never written refuses cleanly with **no storage object created**, and a staging overwrite after finalize can neither change nor duplicate the stored derivative.
- Final verification on the tree committed here (commit `1d67968` plus these pins and this document): `npm run verify` under `.beautybox-tools/node-v22.23.1-win-x64` (Node 22.23.1) passed token/contract/image checks, generated types, `tsc`, ESLint and **239/239 unit tests (30 files)**; `npm run build` passed (full route table); `python -m unittest discover -s tests/catalog` passed **4/4**. The private manifest was regenerated with the documented generator command and compared field-by-field against the previous private manifest: **zero changes** — 43 products, 103 variants, 34 draft-eligible, nine held, 80/80 unique eligible SKUs.
- Still not run at this point: database integration/browser CI (no local PostgreSQL server binaries in this worktree), any push, PR, deployment or hosted import.

## Bulk Her Majesty catalogue preparation — 26 November 2026

- Worktree `app-bulk-catalog-owner` (branch `feat/bulk-catalog-import-owner` based on `e4ea67a`), with the founder's G2/stock decision documentation carried forward without rewriting the earlier branch. The primary application WIP checkout remains unchanged. Founder attested photo copying/hosting rights and authorized staged deployment after checks; this is not an independent license inspection or packaging review.
- Source and allocation CSVs generated `../catalog-imports/her-majesty-2026-11-26/manifest.json`, a stock *proposal* and 43 local JPEG/WebP photos. Initial programmatic checks found 43 products, 103 proposed options, 35 eligible drafts and eight held. After authenticated readback established that Ice Roller already exists, it was separately held; the current private manifest has **34 eligible drafts, nine held and 80 unique eligible internal SKUs**. No duplicate/missing photo or source URL appeared in the manifest, and all 43 photos were at least 1,024 px on the shortest side. The maximum file was 1,472,472 bytes. Eligibility is for draft creation only.
- Toolchain: project requires Node 22; an unmodified `npm ci` under Node 24 failed `EBADENGINE`. Installed local Node 22.23.5 binary outside the repo. The latest `npm run verify` under Node 22 and Next.js 16.4.6 passed token/contract/image checks, generated types, TypeScript, ESLint and, at that checkpoint, **237/237 unit tests (30 files)**. `python -m unittest discover -s tests/catalog -p 'test_*.py'` passed 4/4. An offline preflight of the initial manifest against 43 local files returned zero errors, 35 draft-eligible rows, eight held and 81 unique eligible SKUs; after holding Ice Roller the private manifest has 34 eligible, nine held and 80 unique eligible SKUs.
- `npm run build` under pinned Next.js 16.4.2 compiled but failed the Next security gate. Upgrading to 16.4.6 removed the Next.js finding and a subsequent production build passed, including `/staff/catalog/import`. `npm audit --omit=dev` initially reported three high findings via Prisma tooling (`@prisma/config`, `effect`, `prisma`). Overriding only `@prisma/config`'s transitive `effect` dependency to patched 3.22.1 retained Prisma 7.10.1; `prisma generate`, `npm run verify`, `npm run build` and fresh `npm audit --omit=dev` then passed (zero reported vulnerabilities).
- Database integration/browser CI and hosted deployment/import/readback were not run in this work; `npm run setup:local` stopped because PostgreSQL server binaries (PG_BIN, PostgreSQL 15+) were unavailable in this isolated worktree. Three mock-backed unit regressions cover overlapping finalization, a failed DB update after a private derivative was written, and recovery after raw-staging cleanup/expiry; they do **not** substitute for a real database/storage integration run. No physical variant count, stock apply, publication, demo withdrawal or payment was performed. The existing separate staging supplier record is not a product.

## Founder G2 and staging supplier inventory review — 26 November 2026

- Source checkout: `origin/main` at `e4ea67a09244686be90c0dcfff1426ef852201a2` in isolated branch `docs/founder-g2-supplier-staging`; original dirty WIP checkout untouched. Founder attestation and inventory allocation are decision records, **not independent NCSA document verification or a physical stock count** (DR-063, DR-064).
- Authenticated staging Staff → Catalog showed only `Sample Labs` products marked `publishedDemo`, with publication checks including missing rights/photos/stock. Staff → Stock showed `DEMO-SYN-*` stock lots, with per-SKU on-hand, reserved, committed and available columns. Staff → Catalog → New product draft requires each variant's own SKU and RWF price; it cannot be published without a reviewed photo and affirmations of packaging/content review and image rights. Staff → Stock → Import counted stock states it accepts **existing reviewed SKUs only**. These were read-only observations; no draft, product, stock lot, settings version or demo was changed.
- Code review: `src/modules/catalog/catalog.ts` lines 199–220 groups sellable lots by `variant_id`, computes `SUM(quantity_on_hand - reserved_qty - committed_qty)`, and lines 242–273 expose availability per active variant. `docs/STOCK-IMPORT.md` documents the eight-column, existing-SKU lot import. This verifies the **design** of variant-level stock, not actual supplier stock in the hosted database.
- No application tests, physical count, hosted import preview/apply, product publication, demo withdrawal, public checkout or live payment were run in this documentation-only change. Source list/price candidates and four selector discrepancies remain in `BeautyBOX-OS/ops/2026-11-26-her-majesty-source-audit.md` outside this repository.

## Customer-facing delivery details — 24 November 2026

Local Chromium check for the page change in `8391864`: `playwright test --grep "customer help pages follow"` passed (1 test). The browser saved hours and a promise through Staff Settings on the test database, checked Help and Delivery & returns with the values configured and then cleared, and restored the original values. The test used a production build. Hosted verification is a separate release check.

Receipt gate tested locally on 24 November 2026 against eb3137a plus DR-062. All 218 unit tests and 27 targeted integration tests passed. A Chromium test saved both switch positions and checked Staff Overview and Settings.

## Order e-mail on staging — first real e-mail, 24 November 2026

- The e-mail settings were pushed to the staging deployment with `npm run staging:env-push -- --target production`, after `serverEnv()` was checked against `.env.staging.local` ("valid staging resend"). The site was redeployed with `vercel redeploy` and was Ready in about 2 minutes. Both hosts served `efe383c`, and the wall still held.
- Test order **BB-GHNG-VHHP** (built-in browser, pawaPay sandbox MTN 0783 456 789, RWF 6,900, e-mail gashua02@gmail.com) was paid. Its notification was written as `email.order_confirmed` but `SUPPRESSED` (`NOTIFICATIONS_SWITCHED_OFF`), because staging was seeded with customer messages off. See DR-060.
- With the founder's approval, settings version 2 (a copy of version 1 with messages on) was inserted. Test order **BB-P9J2-GX4B** was then paid the same way. A minute later its notification was `ACCEPTED` with a provider id, and one private link was issued (reason "Sent with e-mail ORDER_CONFIRMED"). Resend's log shows "Order BB-P9J2-GX4B confirmed - BeautyBOX" to gashua02@gmail.com, **delivered** at 2026-11-24 10:27:17 UTC. The founder checks the inbox and the link.

## PR #11 merged and staging migrated — 24 November 2026

- `npm run staging:bootstrap`, run from a checkout of PR #11 (no SMS migration), applied only `20261124000000_order_recipient_email`. The runtime role kept its password. A read-only query then showed `recipient_email` (nullable) on `commerce.checkouts` and `commerce.orders`, and both hosts still answered 200.
- GitHub Quality on PR #11 ([run 45362946418](https://github.com/Joshuahobby/BeautyBOX/actions/runs/45362946418)) passed: verify, integration (including `order-email.test.ts`) and all 72 browser cases. PR #10's own run (45362920532) failed one browser case, `purchase.spec.ts` "an out-of-stock product cannot be added". That was a strict-mode match on a hidden streamed duplicate, unrelated to the change, and the identical code passed in run 45362946418. It is fixed in the follow-up.
- PR #11 was merged as `efe383c`, which also merged PR #10. About 80 seconds later, `staging.beautyboxmarket.com` answered `X-Beautybox-Revision: efe383c…`. The wall held: the shop root answered 200, the catalogue API 401 without the code, and `beautyboxmarket.com` 200.
- DNS (1.1.1.1): `_dmarc.beautyboxmarket.com` now has one record, `p=reject; sp=reject; adkim=s; aspf=s`.

## Order e-mail (DR-059) — 24 November 2026

- **Run on the development machine (Windows, Node 22):** `npm run verify` passed: tokens, contract (v1.2 with CC-22 regenerated from the pinned baseline), image hashes, `next typegen` plus TypeScript, ESLint on the whole repository, and **217 unit tests** (27 files). That includes the new `resend-adapter.test.ts` (fixed endpoint, key only in the header, refusals versus unknown outcomes, 409, timeout, 64 KiB cap, no call without a key), `email-templates.test.ts` (every event has wording; link, contact and PIN warning; HTML escaping) and `env-email.test.ts`.
- **Not run on this machine:** the PostgreSQL integration suite (including the new `order-email.test.ts`) and the browser suite. The local test cluster was stopped and this worktree has no `.env.test`. GitHub Quality on the pull request runs both from a fresh PostgreSQL 16, and that run is the evidence for them.
- **Resend account (read through the connector, 24 November):** `beautyboxmarket.com` is verified in `eu-west-1` (DKIM `resend._domainkey`, SPF through `send` and `rsend`, MX to Resend). Usage was 0 of 100 a day and 0 of 3,000 a month. An inbox for `care@beautyboxmarket.com` was created. No e-mail was sent and no API key was created.
- **DNS finding (1.1.1.1, 24 November):** `_dmarc.beautyboxmarket.com` has **two** TXT records, `p=none` and `p=reject; sp=reject; adkim=s; aspf=s`. DMARC allows only one; the founder should delete one in Cloudflare (see PROGRESS).

## `main` after PR #9, and the live hosts — 23 November 2026

- **GitHub Quality on `main` `3986f28`** ([run 45151009162](https://github.com/Joshuahobby/BeautyBOX/actions/runs/45151009162)): tokens, contract, types, lint, unit and database integration passed. Browser: **71 passed, 1 failed**. The failure was `detail-audit.spec.ts` › "home section spacing survives the shared container rule at phone and desktop widths": `Expected: >= 28, Received: NaN`. PR #9's head `207c624` has the identical tree (`git diff 207c624 3986f28` is empty) and passed all 72 in [run 45146766125](https://github.com/Joshuahobby/BeautyBOX/actions/runs/45146766125), so this is timing, not a regression. A computed style reads as empty, giving `NaN`, when the element is replaced while the streamed page settles. The check now waits for the section to be visible and polls the padding. It has not been rerun from this machine; the next CI run on this change is the evidence.
- **Live hosts** (curl, 23 November): `beautyboxmarket.com` and `staging.beautyboxmarket.com` both answered `X-Beautybox-Revision: 3986f28e9456d1eab7bebab0af7da128d6e894d5`. Both rendered "Launching soon". `staging…/shop` rendered the wall, and `staging…/api/v1/catalog/products` answered 401 without the access cookie. Not checked that day: pages behind the access code, and the staging database (the database connector refused the query).
- **Staging database** (read-only SQL through the Supabase connector, 24 November): `public._prisma_migrations` ends at `20261030000000_staging_cleanup_function_paths`, matching `main`. The latest `commerce.settings_versions` is version 1 (2026-10-25, `SYNTHETIC_DEMO`): `support_contact` and `delivery_promise` null, `policies_approved` false, notifications off. The active dispatch location is "Demo dispatch point (synthetic pin)" (`DEMO`). The tariff is RWF 1,500 for 3,000 m, then RWF 300/km, rounded to RWF 100, with a rectangular demo coverage (`DEMO`). `commerce.products`: 21 rows. Nothing was written.
- **Content change, 24 November:** policies completed (DR-058). `npx prettier`, `npx eslint` on `src/content/policies.ts` and `src/content/beautybox.ts`, and `npx tsc --noEmit -p .` pass. The browser check `storefront-content.spec.ts` (no bracket placeholders, axe at 360/768/1440) runs in CI on this change.
- **Unchanged since the live payment evidence:** `git diff c93851a 3986f28` touches nothing under `src/adapters/payments`, `src/adapters/storage`, `src/modules/payments`, `src/modules/refunds`, `src/modules/media` or `src/app/api/v1/callbacks`. The sandbox runs (2026-10-24), the signed staging payment (2026-10-25) and the signed staging refund (2026-11-01) therefore still describe the current payment code. The six opt-in live tests have not been rerun since.

## Readiness completion — 23 November 2026

The six readiness improvements in merged [PR #7](https://github.com/Joshuahobby/BeautyBOX/pull/7) have one fresh, clean local validation chain for application head `ab880612199b017113dbffb189962bbce0b33550`: `npm run verify` passed tokens, the pinned API contract, responsive-image hashes, generated Next types, TypeScript, ESLint and **195 unit tests**; real-PostgreSQL integration passed **192 cases**, with six explicitly opt-in external cases skipped; and the production-build Chromium suite passed **all 72 browser cases in one run**.

Twelve direct PNG captures cover the storefront and product at phone/desktop widths, staff product editing at 320/360 px, ready and uncertain stock imports, staff loading/read recovery, an order action, and Finance-only refund approval. Capture checks found no horizontal overflow or broken images. The controlled three-run mobile comparison measured median LCP **5,704 → 1,068 ms**, image transfer **942,371 → 131,712 bytes**, and unchanged CLS **0.00251346**. GitHub [Quality run 43924106773](https://github.com/Joshuahobby/BeautyBOX/actions/runs/43924106773) and its Vercel status succeeded for the application head.

Evidence: [readiness ledger](READINESS-IMPROVEMENTS.md), [machine-readable results](evidence/readiness/verification.json), [capture metadata](evidence/readiness/captures.json), [optional preflight](evidence/readiness/optional-preflight.json). The preflight made zero provider requests and changed no settings. Two Supabase Storage and four pawaPay sandbox cases remain unexecuted because this checkout has no current isolated credentials. Google live routing and real SMS delivery remain owner-gated; Africa's Talking sending is disabled. No real payment/SMS, hosted data/settings change or cloud publication was performed in completing this evidence.

## Staging merge candidate — 16 November 2026

Fresh complete checks for [PR #6](https://github.com/Joshuahobby/BeautyBOX/pull/6): `npm run verify` passed tokens, pinned v1.2 contract, types, lint and **132 unit tests**; real-PostgreSQL integration passed **185 cases**, with six isolated external-service cases skipped; a fresh production build and **all 59 Chromium browser cases passed in one run**. This supersedes the earlier audit's split browser-run count below. The staging settings helper also passed a placeholder-only dry run and four-setting local CLI imitation, verifying secret flags and excluded owner credentials with zero Vercel requests.

Evidence: [verification.json](evidence/staging-merge/verification.json); handoff: [STAGING-MERGE.md](STAGING-MERGE.md). Application source is unchanged since the audited checkpoint. No schema migration, hosted reset/reseed, main merge, real payment, real SMS or cloud-environment publication was performed during preparation. The feature preview's Vercel membership failure and the owner-account checkpoint/merge route are described in the handoff.

## Full-detail and optional-item audit — 16 November 2026

- `npm run verify`: **132 unit tests** passed; tokens, pinned v1.2 contract, Next type generation/TypeScript and ESLint passed.
- `npm run test:integration`: **185 passed, six optional external cases skipped**. The added database regression checks that one available variant must satisfy the combined catalogue price/availability filters.
- Complete production-build Chromium run: **58 passed**. After the final contact-edit and staff-card changes, focused rebuilt-app runs passed **14 purchase/audit cases**, **seven final audit cases** and **three desktop staff regressions**. **59 distinct cases passed across these runs**; no single final 59-case run is claimed. Production rate limits remain intact; each independent browser test uses a synthetic documentation-only visitor address.
- Fresh final capture: **19 states**, zero detected axe violations, broken images or document overflow. Search 503 and dropped cart-response console errors are deliberately injected fault evidence. Manual location recovery, recipient/pin review, generic options, lost cart-response readback and nine staff entry pages at 360 px are covered.
- Local database restore preserved a synthetic order and pending job. A second database/media rehearsal verified two temporary synthetic images by SHA-256 through backup and scratch restoration. No hosted restore was attempted; dumps and private backups remain ignored.
- `npm run audit:optional`: **zero provider requests or settings changes**. Two Supabase Storage cases lack current isolated URL/secret; four pawaPay sandbox cases lack current sandbox mode/token. These are not passed live tests. Google key presence and separation are confirmed, but billing remains owner-reported closed, motorcycle coverage is unverified and the gate remains false. Optional Embed uses a dummy browser key and intercepted iframe response in tests. Real SMS is not implemented/configured and no messages were sent.

This audit ran in the managed Linux environment with Node 22.23.1 and real local PostgreSQL TEST data. Full findings, screenshot links and limits: [DETAIL-AUDIT.md](DETAIL-AUDIT.md). Every optional/deferred item: [SCOPE-COVERAGE.md](SCOPE-COVERAGE.md). Machine-readable results: [verification.json](evidence/detail-audit/verification.json). No main merge, deployment, cloud publication, hosted settings change or real payment was performed. Earlier dated results below are historical evidence, not proof that their external credentials/services are available in this checkout.

## Final Kigali/Google rebuild — 16 November 2026

- `npm run verify`: tokens, pinned v1.2 contract, TypeScript, ESLint and **120 unit tests passed**.
- `npm run test:integration`: **184 passed**, six optional external-service cases skipped. Nineteen Kigali/Google database cases use real PostgreSQL and mocked provider HTTP, including the full polygon/admin payload, versioned tariff/origin, preserved stock/order snapshots, stale quotes, competing changes, road fees, failures and billable place-resolution limits.
- Full production-build Chromium run: 50 passed; one new outage test expected wording that the app does not use. Corrected that assertion. The final production rebuild then passed **all 10 targeted checks**, covering the corrected case, late Places response vs newer pin intent, location-change repricing, route outage/no route, outside city, 360/768/1440 axe and fake-payment success/failure. **52 distinct browser cases passed across these runs**; this is not a claim that a final single 52-case run was performed. A subsequent four-case production rebuild also passed after adding a focused-heading check below the sticky header.
- Local configuration preview/apply/readback: settings version 1→2, Silverback Mall, 1,749 polygon vertices, starting RWF 250/km beyond 3 km, no release switches changed. Existing inventory location ID preserved.
- Google diagnostic preflight: configured key-presence booleans true, coverage gate false, **zero Google requests**. Live checks were not attempted because the latest owner evidence still shows closed billing. No actual motorcycle coverage/distance/fee is claimed verified.

Evidence and screenshots: `docs/evidence/delivery-rebuild/`; operation/runbook: `docs/integrations/GOOGLE-DELIVERY.md`. No hosted settings/deployment, main merge, cloud publication, real payment or SMS was performed.

## Product/cart rebuild — 16 November 2026

`npm run verify`: 90 unit tests plus tokens, contract, TypeScript and lint passed. `npm run test:integration`: 165 passed, 6 optional live cases skipped. Nine new cart-option database cases cover stock failures, same-product validation, merge/replay, stale versions, concurrent edits, frozen payment, quote invalidation and the authenticated HTTP operation. The purchase browser pass covered 16 cases including fake-payment success/failure, required shade and stock, mobile draft discard/confirmation, cart merging, keyboard focus, axe/reflow and outside coverage. Captures and visual findings: `docs/evidence/purchase-rebuild/`. All provider activity in these tests was simulated; no live Google evidence is claimed.

## Homepage/catalog rebuild — 16 November 2026

`npm run verify` passed with 90 unit tests, token and pinned-contract checks, TypeScript and ESLint. `npm run test:integration` passed 156 tests; 6 opt-in live cases skipped. A fresh production build and 10 selected Chromium browser checks passed, including responsive axe at 360/768/1440 px, mobile filters, carousel actions, keyboard mega-menu behavior, mobile query navigation, brand preservation and campaign/featured image loading. Final production-rendered captures report zero page/console errors, broken images or horizontal overflow.

Reproducible checks: `npx playwright test tests/e2e/storefront-rebuild.spec.ts tests/e2e/layout-a11y.spec.ts --grep "feature carousel|department mega|mobile category|brand discovery|homepage budget|storefront pages fit|mobile filter sheet|campaign artwork"`; local production screenshot capture: `node scripts/evidence/capture-storefront.mjs`. Evidence and exact scope: `docs/evidence/storefront-rebuild/verification.json`; visual review: `design-qa.md`. Google calls were not made. Existing purchase/delivery restoration beyond this checkpoint remains outstanding.

The legacy results below were recorded on Windows 10 with Node 22.23.1. Those integration tests used real PostgreSQL 16.15 with fresh tables per test. External providers were the deterministic simulators described in DECISION-LOG DR-016, except the opt-in rows naming Supabase Storage (dev project) and the pawaPay **sandbox** (DR-043). Those historical runs did not use pawaPay production, Google, an SMS provider or real money. Their external-service results have not been rerun in the current managed Linux checkout.

| Suite                                                                                                                                                                                                                                                                                     | Command                                                                                                           | Latest result                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Date       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| Token freshness                                                                                                                                                                                                                                                                           | `npm run design:tokens:check`                                                                                     | pass                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 2026-10-25 |
| Contract freshness (v1.1 generated from the baseline + CC-01..CC-20)                                                                                                                                                                                                                      | `npm run contract:check`                                                                                          | up to date (54 paths, 46 schemas)                                                                                                                                                                                                                                                                                                                                                                                                                                 | 2026-10-25 |
| Typecheck (TS 6.0.3, strict, `noUncheckedIndexedAccess`)                                                                                                                                                                                                                                  | `npx tsc --noEmit`                                                                                                | 0 errors                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 2026-10-25 |
| Lint (ESLint 9 + Next + React hooks rules; no `style` prop, no `next/image`)                                                                                                                                                                                                              | `npx eslint .`                                                                                                    | 0 errors, 0 warnings                                                                                                                                                                                                                                                                                                                                                                                                                                              | 2026-10-25 |
| Unit                                                                                                                                                                                                                                                                                      | `npm run test:unit`                                                                                               | **83/83 pass** (11 files; includes the access wall and staging settings)                                                                                                                                                                                                                                                                                                                                                                                          | 2026-10-25 |
| Integration (real PostgreSQL)                                                                                                                                                                                                                                                             | `npm run test:integration`                                                                                        | **153/153 pass** (15 files, including the launch list, the access wall through the proxy, the clean-up and the staging seed; the opt-in live Supabase Storage and pawaPay sandbox files are skipped)                                                                                                                                                                                                                                                              | 2026-10-25 |
| Supabase Storage adapter against the live dev buckets                                                                                                                                                                                                                                     | `RUN_SUPABASE_STORAGE_TESTS=1 npx vitest run --project integration tests/integration/storage-supabase.test.ts`    | **2/2 pass**; test objects removed                                                                                                                                                                                                                                                                                                                                                                                                                                | 2026-10-24 |
| App payment and refund path against the pawaPay sandbox (real database and domain code; MTN success, decline, Airtel insufficient balance and success; two refunds at once then the rest; refund refused after an outside refund is flagged; refund retried while another is in progress) | `RUN_PAWAPAY_SANDBOX_TESTS=1 npx vitest run --project integration tests/integration/pawapay-sandbox.test.ts`      | **4/4 pass**, three runs in a row (35–60 s each); the in-progress case must hit pawaPay's `INVALID_STATE` "already in progress" (up to three tries) and is retried under the same id and flagged                                                                                                                                                                                                                                                                  | 2026-10-24 |
| Browser checkout on the dev server with `PAYMENT_PROVIDER=pawapay`, `PAWAPAY_MODE=sandbox` and the job worker                                                                                                                                                                             | manual run in the built-in browser                                                                                | MTN `250783456789` paid only after the status check (BB-9V7X-8KQJ, RWF 5,100); one order retried three times: MTN `…039` not approved, Airtel `…049` insufficient balance, MTN `…129` pending ("don't pay again"), all as pawaPay reported                                                                                                                                                                                                                        | 2026-10-24 |
| pawaPay request signing against the sandbox (key `Beautyrequestsign`, signed-only on)                                                                                                                                                                                                     | one-off check with the adapter                                                                                    | our signature accepted (deposit and refund completed); another key under our id, an unknown id and no signature all refused with `HTTP_SIGNATURE_ERROR`; unsigned status checks still answer                                                                                                                                                                                                                                                                      | 2026-10-25 |
| pawaPay sandbox probe (adapter and raw answers, timings)                                                                                                                                                                                                                                  | `npx tsx --conditions=react-server --env-file=.env.local scripts/ops/pawapay-sandbox-probe.ts`                    | all answers recorded in `docs/integrations/PAWAPAY.md`; every call 160–900 ms                                                                                                                                                                                                                                                                                                                                                                                     | 2026-10-24 |
| Browser photo upload with `MEDIA_STORAGE=supabase` (real browser → signed URL → private bucket → staff preview; CSP guard on)                                                                                                                                                             | `npx playwright test tests/e2e/orders-staff.spec.ts -g "upload a product photo"` with Supabase settings           | **1/1 pass**; public bucket stayed empty (photo not approved); test objects removed                                                                                                                                                                                                                                                                                                                                                                               | 2026-10-24 |
| Browser (Playwright 1.64 + axe 4.14, Chromium), strict style CSP, every test fails on any CSP violation                                                                                                                                                                                   | `npm run test:e2e`                                                                                                | **32/32 pass** against a fresh production build (5.5 min), including finance closing a refund review (DR-043)                                                                                                                                                                                                                                                                                                                                                     | 2026-10-25 |
| Access wall and launch list in a real browser (dev server with the wall on, the main domain imitated by 127.0.0.1)                                                                                                                                                                        | manual run in the built-in browser                                                                                | shop pages show "Launching soon" without the code; wrong code refused; right code opens the page asked for; the main domain shows only the launch page and sends other paths to `/`; sign-up with e-mail and number accepted, an invalid number refused with a field error; privacy notice shown                                                                                                                                                                  | 2026-10-25 |
| Migration TLS check (RF-77) against a local fake PostgreSQL TLS endpoint with a test CA                                                                                                                                                                                                   | one-off `prisma migrate status` runs                                                                              | with `sslcert` + `sslaccept=strict`: wrong CA refused (untrusted root), right CA connects; without them a wrong certificate was accepted                                                                                                                                                                                                                                                                                                                          | 2026-10-25 |
| Live staging site (Vercel dub1 + Supabase eu-west-1), first deployment                                                                                                                                                                                                                    | curl against the three addresses; one scripted guest purchase through the public API                              | main domain and www: only the launch page, other paths 307 to /, APIs 401; staging: launch page without the access cookie, APIs 401, CSP/noindex/HSTS headers; wrong access code refused through the database rate limiter; staff sign-in page loads; Supabase Cron calls the job runner every minute (HTTP 200); order BB-J2JS-KAWB paid with MTN 250783456789 (sandbox): signed request accepted, signed callback verified, status check COMPLETED, one receipt | 2026-10-25 |
| Live staging site, refund with signed requests and callbacks                                                                                                                                                                                                                              | refund requested and approved by the administrator on the staff order page; result read from the staging database | Order BB-J2JS-KAWB was refunded in full (RWF 5,100) from the staff order page on 2026-11-01: approved 10:20:33 UTC, sent signed at 10:21:00, pawaPay's refund callback arrived with a verified signature at 10:21:02 and only prompted the status check, which confirmed it; refund SUCCEEDED with no flag, payment REFUNDED, refund case closed                                                                                                                  | 2026-11-01 |

## 2026-10-30 run (Linux cloud container)

Run in a fresh clone on Linux (Node 22.22.0, PostgreSQL 16 server binaries) rather than the Windows machine above, after `npm ci` and `npm run setup:local`. The contract freshness check was not run: it reads the handoff package, which is not in the repository.

| Suite                                                                            | Command                                                                  | Result                                                                                                                                                                                                           |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Token freshness                                                                  | `npm run design:tokens:check`                                            | pass                                                                                                                                                                                                             |
| Typecheck                                                                        | `npm run typecheck` (now runs `next typegen` first)                      | 0 errors                                                                                                                                                                                                         |
| Lint                                                                             | `npx eslint .`                                                           | 0 errors, 0 warnings                                                                                                                                                                                             |
| Unit                                                                             | `npm run test:unit`                                                      | **85/85 pass** (11 files; adds the bulk raw-upload delete for both storage adapters)                                                                                                                             |
| Integration (real PostgreSQL)                                                    | `npm run test:integration`                                               | **156/156 pass**, 6 opt-in live tests skipped (15 files; adds "raw upload clean-up" (3) in `media-publication.test.ts`; migration 20261030000000 applied, so the invariant triggers ran with `search_path = ''`) |
| Browser (Playwright 1.64 + axe, fresh production build, CSP guard on every test) | `npx playwright test`, pointed at the container's pre-installed Chromium | **32/32 pass** (3.8 min)                                                                                                                                                                                         |

## 2026-11-05 run (Linux cloud container)

After the review fixes to the pre-launch pages and the opening film's source. Same kind of container as above (Node 22.23.4, PostgreSQL 16 server binaries); contract freshness not run for the same reason.

| Suite                                                                            | Command                                                                                              | Result                                                                                                                                                                                                        |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Token freshness, typecheck, lint                                                 | `npm run design:tokens:check`, `npm run typecheck`, `npm run lint`                                   | pass, 0 errors, 0 warnings                                                                                                                                                                                    |
| Unit                                                                             | `npm run test:unit`                                                                                  | **87/87 pass** (13 files; adds the poster frame shared by the page and the film's export, and the Kigali year in the launch pages' footer)                                                                    |
| Integration (real PostgreSQL)                                                    | `npm run test:integration`                                                                           | **156/156 pass**, 6 opt-in live tests skipped                                                                                                                                                                 |
| Browser (Playwright 1.64 + axe, fresh production build, CSP guard on every test) | `npx playwright test`, pointed at the container's pre-installed Chromium                             | **40/40 pass** (3.1 min), including: the launch film pauses with less than a quarter of it on screen and plays again when scrolled back; "Launching soon" and preview access come to rest within five seconds |
| Opening film source (`promo/`)                                                   | `npm --prefix promo run lint`; every frame rendered before and after the source changes and compared | lint and types pass; **696/696 frames pixel-identical**, so the committed exports still match their source                                                                                                    |
| Lockup outlines                                                                  | `node scripts/design/outline-lockup.mjs <Inter v20 latin WOFF2>`                                     | regenerates `BeautyBox_Platform_Hub_Lockup_Outlined.svg` byte for byte                                                                                                                                        |

Before the set-up fix, a fresh `setup:local` produced a `.env.test` without `STAFF_AUTH_PROVIDER=test` and 35 integration tests failed with 401; the developer machine's `.env.test` had the setting added by hand. One run also failed "slows down guessing per address" when the test crossed a 10-minute rate-limit window boundary; rate-limit tests now start at the beginning of a window.

## Acceptance scenarios covered by automated tests

| Scenario                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Test (file › name)                                                                                                                    | Result                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T01: two (and six) concurrent buyers of the last units                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | integration `payments.test.ts` › T01 (2 tests)                                                                                        | pass; never negative, ledger reconciles                                                                                                                                      |
| T02: same idempotency key twice concurrently; changed payload rejected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `payments.test.ts` › T02/T03                                                                                                          | pass                                                                                                                                                                         |
| T03: different keys while unresolved; DB backstop (partial unique index)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `payments.test.ts` › T02/T03 (2 tests)                                                                                                | pass                                                                                                                                                                         |
| T04: initiation accepted, response lost; existing deposit recovered                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `payments.test.ts` › T04/T17                                                                                                          | pass (exactly 1 provider deposit)                                                                                                                                            |
| T05: duplicate success, older failure after success, DB refuses downgrade                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `payments.test.ts` › T05/T06                                                                                                          | pass (1 receipt, 1 commit, 1 notification)                                                                                                                                   |
| T06: forged and replayed callbacks; amount mismatch held for finance                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `payments.test.ts` › T05/T06 (2 tests)                                                                                                | pass                                                                                                                                                                         |
| T07: expiry racing success; committed stock never released                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `payments.test.ts` › T07/T08                                                                                                          | pass                                                                                                                                                                         |
| T08: late success after release, with and without stock                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `payments.test.ts` › T07/T08 (2 tests)                                                                                                | pass (reallocated, or paid and ON_HOLD with a refund case; no oversell)                                                                                                      |
| T10: extra verified collection after a superseded failure                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `payments.test.ts` › T10                                                                                                              | pass (overpayment refund case; fulfilled once)                                                                                                                               |
| T11 (database layer): concurrent approvals over budget; one refund in flight per deposit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `database-invariants.test.ts`                                                                                                         | pass                                                                                                                                                                         |
| T13: pin, basket, price or tariff change after quote; stale or expired quote; client total ignored                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `checkout.test.ts` › delivery quote (8 tests)                                                                                         | pass                                                                                                                                                                         |
| T14 (server): unsupported destination, route outage, no route, invalid phone, special parcel                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `checkout.test.ts`                                                                                                                    | pass; browser recovery states in e2e                                                                                                                                         |
| T15: other visitor guesses an order or payment id                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `checkout.test.ts` › T22; e2e `purchase.spec.ts` (stranger browser)                                                                   | pass                                                                                                                                                                         |
| T16: missing, aal1, non-staff and disabled staff; role capability denials audited                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `staff.test.ts` › T16 (4 tests)                                                                                                       | pass                                                                                                                                                                         |
| T17: worker dies after sending; lease reclaimed, deposit looked up, not resent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `payments.test.ts` › T04/T17                                                                                                          | pass                                                                                                                                                                         |
| T18: adjustment would consume reserved or committed units                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `staff.test.ts` › T18; `database-invariants.test.ts` › T18                                                                            | pass                                                                                                                                                                         |
| T22: cross-session cart/checkout/order/payment access; tampered totals                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `checkout.test.ts` › T22, client total                                                                                                | pass                                                                                                                                                                         |
| T23: demo or reference SKUs cannot publish or receive stock; production profile refuses demo publication                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `staff.test.ts`, `database-invariants.test.ts` › T23                                                                                  | pass                                                                                                                                                                         |
| T24: merchant-enabled methods differ from the allowlist                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `checkout.test.ts` › T24                                                                                                              | pass                                                                                                                                                                         |
| Review regressions RF-01..RF-06                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `review-regressions.test.ts` (7 tests)                                                                                                | pass                                                                                                                                                                         |
| Fulfilment path: prepare → assign rider → handover only to that rider → delivered; stock leaves only at handover                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `orders-refunds-access.test.ts` › I09                                                                                                 | pass; ledger reconciles                                                                                                                                                      |
| T09: CANCEL racing HAND_OVER (4 rounds, alternating which reaches the database first)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `orders-refunds-access.test.ts` › T09                                                                                                 | pass; both winners observed, loser always VERSION_CONFLICT; cancel keeps the receipt and opens a refund case                                                                 |
| AT11: cancel while payment unresolved, then late success                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `orders-refunds-access.test.ts` › AT11                                                                                                | pass; stock released, receipt AFTER_CANCELLATION, refund case, order never revived                                                                                           |
| Hold and resume; role denials for fulfilment/cancel audited                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `orders-refunds-access.test.ts`                                                                                                       | pass                                                                                                                                                                         |
| Customer cancellation request lifecycle (request, duplicate, stranger, staff cancel, declined by handover, refused after handover)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `orders-refunds-access.test.ts`                                                                                                       | pass                                                                                                                                                                         |
| T11 (workflow): concurrent approvals over budget; serialized provider submission; full refund                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `orders-refunds-access.test.ts` › T11                                                                                                 | pass; one approval REFUND_LIMIT, never more than one refund in flight, 2 provider refunds, order REFUNDED, 2 refund SMS                                                      |
| T12: refund submission times out; 3 staff "check" clicks; worker dies holding the job                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `orders-refunds-access.test.ts` › T12                                                                                                 | pass; exactly 1 provider refund, same refund id, one operation                                                                                                               |
| Payment reconcile never creates a deposit; delayed deposits listed for finance                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `orders-refunds-access.test.ts`                                                                                                       | pass                                                                                                                                                                         |
| T15: SMS link → one-time exchange → order session; reuse refused (same answer as a made-up token); same-browser reuse continues; session scoped to one order                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `orders-refunds-access.test.ts` › T15 (3 tests)                                                                                       | pass                                                                                                                                                                         |
| T15: expired link explains expiry; owner link only for a paid order and its own session; support reissue revokes links and sessions and sends a new link                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `orders-refunds-access.test.ts` › T15                                                                                                 | pass                                                                                                                                                                         |
| T19: SMS fails after verified payment (retried 3 times, then FAILED and flagged); unknown outcome never resent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `orders-refunds-access.test.ts` › T19 (2 tests)                                                                                       | pass; order stays PAID and visible, staff see SMS_FAILED                                                                                                                     |
| Photo upload: metadata stripped, WebP derivative, spoofed type / tiny / non-image rejected, SVG and oversize refused, ownership and role checks, verified product publishes with its photo public                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `media.test.ts` (4 tests); e2e editor upload                                                                                          | pass                                                                                                                                                                         |
| Monitoring probe: secret required; alerts for undelivered SMS, refunds awaiting decision, long-unresolved payment, job backlog; no personal data in the body                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `ops.test.ts` (2 tests)                                                                                                               | pass                                                                                                                                                                         |
| T20: backup → restore drill (row counts, migrations, constraints, indexes, triggers, pending jobs, ledger, runtime grants, `prisma migrate status`, media copy)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `npm run ops:drill -- --source beautybox_dev`                                                                                         | pass after all migrations incl. 20261023; dump 159,793 B, backup 1.52 s, restore 1.21 s, 45 tables, all 10 checks true (2026-10-22)                                          |
| Browser: private link from simulated SMS, cancellation request decided by staff, staff fulfilment with stale-screen conflict and axe scan, photo upload, admin disables a member, admin saves a settings version (finance read-only), admin adds a supplier (operations without settlement tools)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | e2e `orders-staff.spec.ts` (7 tests)                                                                                                  | pass                                                                                                                                                                         |
| Second review regressions RF-09..RF-38: serialized refunds never give up; provider amount mismatch; refund case closes when owed money is returned; reissue cuts off the placing browser; several orders per browser; expired reservation fails a never-sent deposit; redelivery after a failed attempt; cancel voids supplier obligations; media replay is idempotent; windowed alerts, refund-age and stock-drift alerts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `review-fixes.test.ts` (16 tests)                                                                                                     | pass                                                                                                                                                                         |
| Suppliers and settings: supplier create/edit, settlement only for valued shipped goods, settings versioning (new tariff version, location version bump, stale quote refused), production enabling refused while blocks remain                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `suppliers-settings.test.ts` (5 tests)                                                                                                | pass                                                                                                                                                                         |
| API contract conformance: real responses of every implemented operation validated with Ajv (2020-12, `additionalProperties` enforced) against `API-Contract-v1.1.openapi.json`, including error envelopes and status codes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `contract.test.ts`                                                                                                                    | pass (provider callback tested separately in `payments.test.ts`)                                                                                                             |
| Reconciliation sweep (13 read-only integrity checks)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `ops.test.ts`; `npm run ops:sweep -- --env-file .env.local`                                                                           | pass; 0 issues on the dev database (2026-10-22)                                                                                                                              |
| AT04: 3.0 km = 1,500; 3.1 km = 1,600; 5.0 km = 2,100 (and 8/10/15 km)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | unit `domain.test.ts`, integration quote boundaries                                                                                   | pass                                                                                                                                                                         |
| T21: 360/768/1440 layouts, 320 px reflow, keyboard, reduced motion, axe WCAG 2.2 AA                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | e2e `layout-a11y.spec.ts` (10 tests)                                                                                                  | pass; 0 axe violations                                                                                                                                                       |
| Strict style CSP (DR-039): `style-src` has no `'unsafe-inline'` and shares the per-response script nonce; a fresh nonce per response; `/api` gets a deny-all policy; 14 public pages have no inline `style=""` and no un-nonced `<style>`; a dialog's scroll lock still applies                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | e2e `csp.spec.ts` (3 tests), plus the `cspGuard` fixture that fails every browser test on any CSP violation (`tests/e2e/fixtures.ts`) | pass; 0 violations across all 31 browser tests                                                                                                                               |
| Self-service staff password reset (DR-040): sign-in link, request form validation, expired link explained in query or fragment, link parameters removed from the address bar, no password form without a link (never reuses a signed-in session), axe                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | e2e `staff-password-reset.spec.ts` (4 tests); unit `staff-password.test.ts` (password limits in characters and bytes, link reading)   | pass. Not automated: the live Supabase email, code exchange, authenticator step and password change (test environment has no Supabase project); first live use confirms them |
| Product photos in Supabase Storage (DR-041): a photo is public exactly while approved and its product not archived; applied right after each save, backed by a per-change job that converges under a real concurrent edit; storage failure leaves the save intact and the job finishes later; publication refuses (503) while photos cannot be made public; a photo of another product is refused; replayed upload requests get no URL once finished; declared size enforced on direct uploads                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `media-publication.test.ts` (10 tests), `media.test.ts` (4), `staff.test.ts` publication                                              | pass                                                                                                                                                                         |
| Storage adapters and CSP origins: duplicate copy treated as published, missing object read as null, other failures raised, keys validated before any call, 15 s timeout signal on every call; legacy local photos kept on unpublish; img-src gets the public media origin, connect-src gets Supabase only on staff pages; photo URLs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | unit `storage-adapters.test.ts` (5), `proxy-csp.test.ts` (3), `media-urls.test.ts` (4)                                                | pass                                                                                                                                                                         |
| pawaPay v2 adapter (DR-042) against a local imitation of the documented API: enabled methods from active configuration; deposits accepted, duplicates ignored, success only from a status check; lost response, HTTP 500, timeout and refused connection all unknown (looked up, never re-sent under a new id); definitive refusals with pawaPay's codes; ambiguous refusals (UNKNOWN_ERROR, no code) unknown; 401 and 403 handling; in-between statuses pending; answers about another id or over 1 MB ignored; refunds one at a time, never above what was paid, the sandbox's refund answers (`INVALID_STATE` "in progress" retried; `INVALID_AMOUNT`, "already refunded" and `DEPOSIT_NOT_COMPLETED` definite), the documented `REFUND_IN_PROGRESS` and guide-shape rejections, an `INVALID_STATE` without the in-progress wording definite; signed requests (and refusal without them); signed callbacks verified, and altered, re-targeted, stale, unsigned and unknown-key callbacks refused; key rotation picked up at most once a minute                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | unit `pawapay-adapter.test.ts` (18), `http-signatures.test.ts` (6, incl. pawaPay's documented digest and signature-base examples)     | pass                                                                                                                                                                         |
| pawaPay through the whole app: a sandbox success number is paid only after the status check; a lost initiation response resolves with exactly one deposit; a declined payment fails with pawaPay's code; a signed callback is recorded as verified and leads to payment, an altered one is refused (401) and stored; a refund is sent once and completes; a fractional refund amount is flagged, with no customer notice; a signed "completed" for a failed refund is flagged for finance; a refund refused after the payment was refunded outside the app is failed, flagged `NEEDS_REVIEW`, shown as an order exception, an ops alert and "under review" to the customer; a refund sent while another is in progress is retried under the same id, completes and is flagged; a wrong token keeps refunds waiting (not failed) until access works; a plain refusal fails unflagged; a flagged refund keeps its amount reserved (no second refund of it), "check now" answers that the records differ, and finance closes the review either way (`AS_RECORDED`; `PAID_BY_PROVIDER` for the amount paid back, partial or full, with the reference kept), audited; a failed outcome (status or refusal) after a verified "completed" callback is flagged whichever came first; a late refusal never overrides a refund another run moved on; a cancellation reusing a staff-request case takes it over, and money still owed keeps a case; an "in progress" review finance closed is not reopened by the next retry | integration `pawapay-flow.test.ts` (14)                                                                                               | pass                                                                                                                                                                         |
| Configuration guard: production pawaPay refused outside `APP_ENV=production` (also via a custom address), production never on the sandbox, token and mode required, signing settings in pairs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | unit `env-pawapay.test.ts` (6)                                                                                                        | pass                                                                                                                                                                         |
| Secrets never under `NEXT_PUBLIC_`: secret-like names, `sb_secret_` values and service-role JWTs are refused at startup without echoing values                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | unit `env.test.ts` (2 tests)                                                                                                          | pass                                                                                                                                                                         |
| Purchase path in a real browser (variant → cart → contact → pin → quote → pay → pending → verified → private order)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | e2e `purchase.spec.ts`                                                                                                                | pass (production build)                                                                                                                                                      |

**Not yet covered** (implementation pending, see PROGRESS):

- T20 on hosted infrastructure (the local drill passes; a Supabase restore rehearsal needs staging).
- AT07: real MTN and Airtel collections (G3).

## Latest browser run

2026-10-24, `npx playwright test`: fresh production build (`next build` + `next start` on port 3100, `NEXT_DIST_DIR=.next-e2e`) with the strict style CSP and local photo storage, test database reset and seeded with the 29-product demo catalog, one Chromium worker, CSP guard on every test. **31 passed (5.4 min), exit 0**: CSP (3), layout/axe (10), orders/staff (7), purchase path (7), staff password reset (4). The photo-upload test was also run with `MEDIA_STORAGE=supabase` against the live dev buckets: **1 passed (1.3 min)**.

Notes from the runs leading here:

- On 2026-10-23 one run timed out in the staff fulfilment test while the machine was also building and type-checking; its trace showed the axe scan taking 86 s instead of about 1 s, with every server call answered normally. It has passed on every run on an otherwise idle machine since.
- The server readiness probe now uses `/staff/sign-in`, which needs no shop data: a failed seed had left the test database empty, and probing the storefront (which then answers 503) blocked the setup that would seed it.
- The photo-upload test now waits for the preview image to load instead of checking once; with hosted storage the image arrives a second or two later.

## Staff overview work in progress — 5 December 2026

Source: `f7d85e1d18af8c4134f97e19fcf1283ee67809fe` plus local changes. `npm run verify` passed (37 unit files, 286 tests; tokens, contract, image hashes, typecheck and lint passed). Browser and mobile interaction checks, integration tests and deployment were not run in this pass.

## Staff overview mobile follow-up — 5 December 2026

Source: `f7d85e1d18af8c4134f97e19fcf1283ee67809fe` plus local uncommitted changes. A separate local Next.js development server and GET-only proxy used a synthetic ADMIN identity against the local TEST database; the database was not reset. Browser preview checks covered 320 and 390 px portrait, 700 px landscape, 768 px, 1024 px and 1440 px. The mobile menu opened and closed with keyboard Enter, displayed its destinations, and closed after navigating to Orders. Its links measured at least 44 px high in the 390 px view. The paid-orders card opened the PAID-filtered queue; page-level horizontal overflow was zero at the checked widths. A temporary five-digit card count did not overlap its label at 320 px. Fixed the narrow navigation, oversized cards, and extra space above short pages. `npm run verify` passed: token, contract and image checks, typecheck, lint and 286 unit tests across 37 files.

Not run: physical-device and screen-reader testing, PostgreSQL integration tests, the full browser suite, and deployment. Preview resizing is not a substitute for testing touch behavior on hardware.

Staging preparation: `npm run verify` passed again after adding `tests/e2e/staff-overview-mobile.spec.ts` (37 unit files, 286 tests). The new database-backed browser test was not run locally; the pull request CI runs it against an isolated test database.

## Clear cart (CC-32, DR-095) — 5 December 2026

- **Source:** branch `feat/clear-cart`, on top of `origin/main` at `65b2fec`. Environment: Windows (`C:/Users/Public/Joshua Backup/BeautyBOX/wt-clear-cart`); uncommitted Conductor doc entries preserved; primary checkout (`app/`) stash backup `0a4265e` retained.
- **Commands run and results:**
  - `npm run verify` → **PASS (exit 0)**:
    - `design:tokens:check`: `tokens.css is up to date`
    - `contract:check`: `[contract] v1.2.1 matches generated additions to the pinned v1.1 baseline`
    - `images:check`: `Responsive image hashes match all 64 sources and 192 variants`
    - `typecheck` (`next typegen && tsc --noEmit`): 0 errors
    - `lint` (`eslint .`): 0 errors, 0 warnings
    - `test:unit` (`vitest run --project unit`): **38/38 test files, 293/293 unit tests passed** (adds `tests/unit/cart-clear-input.test.ts` 7 schema tests, plus existing coverage).
  - `npm run test:integration` → **PASS (exit 0)**: **24/24 test files, 230/230 integration tests passed** (adds `tests/integration/cart-clear.test.ts` 10 atomic/race/idempotency/rate-limit tests for the new `DELETE /cart` endpoint).
  - `npx next build` → **PASS (exit 0)**: Next.js 16.4.6 production build compiled and generated all routes including `/api/v1/cart` `DELETE`.
  - `npx playwright test tests/e2e/clear-cart.spec.ts tests/e2e/cart-remove.spec.ts --trace off` → **9/9 passed** covering:
    - full page clear with cancel, Escape focus management, persisted removal across reload
    - header side cart clear with confirmation and focus return
    - network-failure reconciliation: lost DELETE response never reports success when items remain
    - keyboard tab order, default-to-Cancel, Escape cancels confirmation
    - double-submit reconciliation: rapid confirmation clicks reconcile to a single server mutation
    - stale version guard: changed cart in another window forces review before reconfirming
    - real payment-pending lock: both remove and clear stay disabled while FAKE provider scenario `002` (never settles) is unresolved
    - existing individual remove/quantity decrement coverage preserved
  - **Contract added:** `DELETE /cart` (`clearCart` operationId) with versioned, idempotent, guest-scoped, same-origin semantics (`scripts/contract/build-contract.mjs` → `docs/api/API-Contract-v1.2.openapi.json` bumped to `1.2.1`).
- **Not run locally, and why:**
  - Full `npm run test:e2e` suite: PostgreSQL server binaries are not installed in this Windows environment; the complete browser suite runs in GitHub Actions CI on draft PR.
  - Staging deployment: merging to `main` deploys staging and awaits founder approval (RELEASE-CHECKLIST G5). Public checkout remains closed; the access wall stays up.
- **Linked evidence:** PR for this feature, DECISION-LOG DR-095, CONTRACT-CHANGES CC-32, RELEASE-CHECKLIST (no gate moved; checkout stays closed).

## Staff workspace design pass — 5 December 2026

Source: `65b2fec76c157b87848799644ce35b7eee54e7d1` plus local changes. `npm run verify` passed: token, contract and image checks, typecheck, lint, and 286 unit tests across 37 files. Not run: page-specific browser and mobile visual checks, integration and browser suites, and deployment. The reference screenshot was reviewed; the reference website could not be opened by the web reader.

## Staff workspace mobile follow-up — 5 December 2026

Source: `65b2fec76c157b87848799644ce35b7eee54e7d1` plus local changes. A local development server used a GET-only test proxy and synthetic ADMIN. At 320 px the overview, orders list, catalog, new and existing product, catalog import, stock, stock import, offers, bundles, finance, suppliers, settings, staff, sign-in, password reset and MFA pages rendered without page-level horizontal overflow. A 390 px visual pass covered the catalog, stock, offers, settings, product creation, imports, bundles, finance, suppliers and team. Mobile tables now retain readable columns inside a scrollable region with a visible hint; a catalog table scroll was checked. The catalog bulk-action form now uses the intended scoped layout, and product checkboxes have a 44 px label target.

`npm run verify` passed, including typecheck, lint and 286 unit tests. Not verified: catalog selection and other hydrated interactions, because the local development preview did not hydrate the form; order detail, because this test database had no synthetic order; physical-device and screen-reader testing; integration and full browser suites; and deployment. These checks do not establish that the redesign is complete.

## Staff preview and order detail follow-up — 5 December 2026

Source: `65b2fec76c157b87848799644ce35b7eee54e7d1` plus local changes. The test proxy had not forwarded Next.js's development WebSocket; `scripts/evidence/staff-preview.mjs` now forwards it and restricts access to GET/HEAD against a local test server. Its cleanup command was checked after stopping the server. With the repaired development preview and a separate production build, catalog bulk action selection updated its count and action, a product variant was added in the form, blank product validation focused the first field, stock filtering worked, and supplier, stock and staff access dialogs opened and closed. Offer and bundle end forms opened and were dismissed; their mobile columns were widened. An invented order in the local TEST database rendered at 320 and 390 px, with cancel and delivery-fee dialogs opening and closing; focus returned after cancellation. No actions were submitted.

The synthetic order and some synthetic preview identities remain in the local TEST database from interrupted preview processes; no database reset or hosted write was performed. `node --check scripts/evidence/staff-preview.mjs` and `npm run verify` passed (37 unit files, 286 tests). Not run: the new database-backed catalog browser spec, full browser and integration suites, physical-device or screen-reader tests, or deployment. The production build was checked before the last CSS-only table-width change; that change was checked in development preview.

## Clear cart merge build � 5 December 2026

Source: merge 87ae71a (clear cart a9b88cb with origin/main cf71a97). `npm run build` passed locally on Windows. Integration and browser tests were not run for this merge; the requested verification was the production build. No deployment was run.


## Supplier management refresh - 8 December 2026

Source baseline: `0edaafa`; local changes on `design/suppliers-rebuild`. Generated the Prisma client with `npm run db:generate`. `npm run verify` passed before the final page edits (45 unit files, 327 tests); after those edits, `npm run typecheck` and targeted ESLint passed. The token, contract and image checks also passed. Hosted, database-backed, browser, physical-device and screen-reader checks were not run; no deployment or real settlement was attempted.


## Supplier management review - 9 December 2026

Source baseline `0edaafa`; local uncommitted changes on `design/suppliers-rebuild`. `npm run verify` passed (45 unit files, 327 tests) before the final empty-state copy adjustment. After that adjustment, typecheck, targeted ESLint, the production build and two targeted Chromium tests passed: supplier creation/role visibility and supplier pagination/view preservation, including a malformed cursor. The pagination test initially failed due to a test navigation race and passed after waiting for the URL. `npx vitest run --project integration tests/integration/suppliers-settings.test.ts` passed all 6 tests against an isolated local PostgreSQL TEST database with fake providers. Checks ran on Node 24, outside the repository's stated Node 22 range. No hosted deployment, real payment, physical-device or manual screen-reader test was performed; obligation pagination beyond 50 and a rendered visual review remain unverified.


## Supplier management verification - 9 December 2026

Source baseline `0edaafa`, with uncommitted changes on `design/suppliers-rebuild`. On Node 22.24.0, `npm run verify` passed (45 unit files, 327 tests); `npx vitest run --project integration tests/integration/suppliers-settings.test.ts` passed 6 tests. `npx playwright test tests/e2e/orders-staff.spec.ts -g "supplier obligations paginate|supplier page layout and accessibility"` passed both tests against a local TEST database and fake providers, including the production build, 55 synthetic open obligations, preservation of the supplier cursor, automated axe checks and page overflow checks at 1440 and 390 px. Captured both layouts and visually inspected them: tables scroll horizontally on the phone with a swipe prompt. No hosted deployment, live payment, physical-phone or manual screen-reader check was performed. The full integration and browser suites and PR CI were not run in this verification.

## Staff orders presentation — 8 December 2026

Source: local changes on `527a3f6`; the orders page matched `origin/main` at `0edaafa` before these edits. Scoped ESLint (`npx eslint` on the orders page) and `npm run typecheck` passed. Impeccable source detector returned no findings. Browser, physical-device and screen-reader review were not run; the authenticated, database-backed page was not available for a representative local render. No hosted data, payment or deployment was touched.

## Staff order bulk work in progress — 8 December 2026

Source: uncommitted work based on `527a3f6`; order queue baseline checked against `origin/main` at `0edaafa`. `npx eslint` on the order page, bulk component and fixture script passed; `npm run typecheck` passed. `scripts/seed-demo-orders.ts` created eight synthetic unpaid or cancelled orders in the loopback `beautybox_dev` database, guarded by the local deployment profile. No external payment or message was sent. The first focused browser test timed out at the Action selector; after fixing its accessible label, `npx playwright test tests/e2e/orders-staff.spec.ts -g "bulk preparation uses guarded"` passed (1 test), confirming a simulated paid order can move to preparation through the bulk control. After extending the same test, a second run also passed with an invalid delivery transition rejected before the order was moved to preparation. A mixed-result test failed twice in purchase setup: once because a cart scrim intercepted checkout, and once while integration tests were also resetting the same test database. It is being rerun with separate browser sessions and without a concurrent database test. Manual creation, deletion, complete bulk coverage, physical-device and screen-reader verification remain outstanding.

## Staff recipient correction — 8 December 2026

Source: uncommitted changes on `527a3f6`; upstream at inspection was `0edaafa`. `npx vitest run --project integration tests/integration/staff-orders-queue.test.ts -t "staff recipient corrections"` passed 3 tests: paid-order correction with version and permission checks and redacted audit, rejection while payment is unresolved, and invalidation of the quote for an unpaid editable checkout. Contract regeneration and `npm run contract:check` passed. Browser interaction, complete CRUD and wider regression checks remain outstanding. The integration database is test-only; no live payment or message was sent.

## Staff order removal — 8 December 2026

Source: uncommitted work on `527a3f6`, upstream `0edaafa`. Migration `20261208000000_order_archive` was applied to loopback development and test databases. The first attempt failed before applying because the SQL file had a byte-order mark; the file was corrected, each failed migration was marked rolled back, and both local migrations then applied. `npx vitest run --project integration tests/integration/staff-orders-queue.test.ts -t "staff order removal"` passed 2 tests covering role and version checks, retention, queue visibility, restore, audit and refusal for active orders or open refunds. The mixed-result and recipient-edit browser cases passed together after earlier fixture setup failures. The first browser removal/restore test navigated away before the save and failed; after fixing the wait, `npx playwright test tests/e2e/orders-staff.spec.ts -g "administrator can remove and restore"` passed (1 test). Staging migration, broader checks, manual creation and full bulk coverage remain outstanding; no hosted database or payment was touched.

## Staff orders continuation — 9 December 2026

Source: uncommitted changes on `527a3f6`, upstream `0edaafa`. Scoped ESLint and `npm run typecheck` passed. The first `npx vitest run --project integration tests/integration/staff-orders-queue.test.ts` failed because local PostgreSQL was stopped (ECONNREFUSED); after starting the local cluster, all 8 tests passed. Removal now also checks individual refund states and review flags. Manual order creation, full bulk coverage and wider verification remain unfinished; nothing was deployed.

## Staff orders verification — 9 December 2026

Source: uncommitted work on `527a3f6`; fetched upstream `0edaafa`. `npm run verify` passed: token, contract, image, type and lint checks, plus 321 unit tests in 43 files. Staff-created order checkout links are not implemented; `docs/STAFF-ORDER-HANDOFF-DRAFT.md` records the founder-selected handoff and remaining work. Hosted deployment and real-device checks were not run.

## Staff payment request — 9 December 2026

Source: uncommitted work on `527a3f6`, upstream `0edaafa`. `npx vitest run --project integration tests/integration/staff-orders-queue.test.ts -t "staff payment prompt"` passed one database-backed test using simulated payments: role and stale version rejection, same-key replay, no second unresolved attempt, staff audit attribution and paid status only after simulated verification. Typecheck, scoped lint and contract check passed. The staff payment API and interface, customer-consent guard, creation flow and browser experience have not yet been verified end to end. No real payment, SMS, hosted configuration or deployment was made.

The existing-order staff payment action and API were added locally on 9 December 2026. `npx vitest run --project unit tests/unit/staff-payment-input.test.ts` passed, checking affirmative customer confirmation. The staff-payment integration test passed again after binding the staff identity and order version into the idempotency hash and checking that a new key cannot issue a second unresolved prompt. `npm run typecheck`, scoped ESLint and `npm run contract:check` passed. The API route, staff action and end-to-end prompt have not been browser-tested; manual order creation remains unfinished. No real payment was initiated.

## Staff order preparation — 9 December 2026

Source: uncommitted work on `527a3f6`; fetched upstream `0edaafa`. `npx vitest run --project integration tests/integration/staff-orders-queue.test.ts -t "staff checkout preparation"` passed 2 database-backed tests using simulated providers: safe draft replay, changed-payload rejection, no payment during preparation, staff-owned draft access, idempotent prompt and verified-only paid status. Typecheck, scoped ESLint and contract check passed. `npx playwright test tests/e2e/orders-staff.spec.ts -g "staff prepares an order and requests"` passed (1 test) using fake providers; it reviewed a server-derived total and requested a simulated customer prompt. Complete bulk coverage, wider regression and real-device checks remain outstanding. No real payment or hosted change was made.

On 9 December 2026, `npx vitest run --project unit tests/unit/staff-payment-input.test.ts` passed 2 tests covering affirmative consent for existing and staff-created order prompts. `npm run verify` passed: design tokens, contract, image hashes, typecheck, lint and 323 unit tests in 44 files. Real pawaPay, hosted changes and physical-device tests were not run.

## API contract reconciliation — 9 December 2026

The contract generator was reconciled against `origin/main` at `0edaafa`, preserving CC-35 through CC-38 and adding the local order changes CC-39 through CC-42. `node scripts/contract/build-contract.mjs` and `npm run contract:check` passed. This does not reconcile the rest of the older working checkout with upstream or establish deployment parity.

## Bulk recipient corrections — 9 December 2026

Source: local changes on `527a3f6`; fetched `origin/main` at `32cdbfe`. `npx playwright test tests/e2e/orders-staff.spec.ts -g "bulk recipient edits require"` passed (1 test), using simulated payments and separate recipient details per order. Scoped lint and typecheck passed. Other bulk financial actions, reconciliation of the full working checkout with upstream, physical-device and screen-reader verification remain open. No real payment or hosted change was made.

## Bulk payment prompts — 9 December 2026

Source: local changes based on `527a3f6`; upstream `32cdbfe`. Earlier targeted browser runs failed at build (a stray source fragment), checkout location selection, and an alert locator that also matched a hidden route announcer. After fixing those issues, `npx playwright test tests/e2e/orders-staff.spec.ts -g "bulk payment requires customer confirmation"` passed one simulated-provider test. It checked consent and a queued prompt for one eligible order. Multi-order and failure/retry combinations, real devices, and real pawaPay were not tested. No hosted data or payment was touched.

## Bulk order actions — 9 December 2026

Source: uncommitted work on `527a3f6`; upstream `32cdbfe`. Targeted browser tests passed for per-order recipient correction, one consented simulated payment prompt, one fake-provider private-link reissue, and one refund request remaining in requested state. The refund browser test first failed because it expected capitalized status text; it passed after correcting the assertion. These results do not establish real message or payment delivery, full bulk financial coverage, or physical-device and screen-reader behavior. A subsequent targeted browser regression passed 3 tests for bulk preparation, customer-confirmed payment and refund request. After that run, an unconfirmed-outcome navigation warning was added; that warning has scoped lint and typecheck coverage but has not been browser-tested. No hosted data or provider was touched.

## Bulk financial actions — 9 December 2026

Source: uncommitted work on `527a3f6`; upstream `32cdbfe`. `npx playwright test tests/e2e/orders-staff.spec.ts -g "bulk refund approval requires"` passed one fake-provider test: a refund request required per-record review before approval and the interface reported a recorded decision rather than a completed refund. `npx playwright test tests/e2e/orders-staff.spec.ts -g "bulk uncertain outcomes warn"` passed one test with a mocked 503 and mocked successful retry, checking navigation warning and reuse of the same idempotency key; it is not evidence of real provider behavior. `npm run verify` passed typecheck, lint, contract, assets and 323 unit tests. Rejection, reconciliation and review-resolution bulk UI cases, multi-order financial batches, full upstream source reconciliation, physical-device and screen-reader review remain unverified. No live payment or message was sent.

## Bulk finance follow-up — 9 December 2026

Source: uncommitted work based on `527a3f6`, latest fetched upstream `998e066`. Targeted Chromium tests passed for bulk refund rejection, both refund review outcomes and a payment-status lookup. The review test directly set synthetic test-database refund states to simulate a provider discrepancy; it is not evidence of a real provider response. `npm run verify` passed 323 unit tests, lint, typecheck, contract and asset checks. A refund-status lookup browser test is running. Multiple-order financial batches, actual provider behavior, upstream source reconciliation and physical-device / screen-reader checks remain open. No hosted data or live payment was touched.

## Staff orders regression run — 10 December 2026

Source: uncommitted work on `design/checkout-mobile-steps` at `527a3f6`; `origin/main` fetched at `998e066`. Local loopback PostgreSQL and simulated providers only; no real payment, message or deployment.

- `npm run verify` passed: tokens, contract, 64/192 image hashes, typecheck, lint, 44 unit files and 323 unit tests.
- The first `npm run test:integration` attempt failed in `resetDatabase` because local `beautybox_test` had no tables. `node scripts/db/prepare-database.mjs .env.test beautybox_test TEST` rebuilt it with every migration, including `20261208000000_order_archive`.
- After the rebuild, 28 integration files passed and 2 were skipped (260 tests passed, 6 skipped). The only failure was `contract.test.ts › covers every implemented operation`.
- Added a contract-conformance case for `POST /staff/orders/drafts`, `POST /staff/orders/drafts/payment` and `POST /staff/orders/{orderId}/payment`. It covers SUPPORT refused (403), an unknown draft key (404), a stale order version (409), and accepted simulated prompts (201/202). `contract.test.ts` then passed 8 of 9.
- The remaining contract gap is `PATCH /staff/offers/{offerId}`, `POST /staff/offers/bulk-end` and `PATCH /staff/bundles/{bundleId}`. They were carried into the contract generator from upstream, but their routes are not in this `527a3f6` checkout. Upstream's contract test covers them; this closes only after the work is rebased on `origin/main`.
- `npx playwright test tests/e2e/orders-staff.spec.ts --project=chromium` passed all 26 tests (6.0 min) against a fresh `.next-e2e` production build on port 3100.
- Scoped ESLint and `tsc --noEmit` passed after these edits.
- Repaired encoding damage from earlier PowerShell writes: 156 mis-encoded lines in the `design/checkout-mobile-steps` working copy of this file (155 of them upstream text, for example `—` shown as `â€”`) were restored byte-for-byte, so the diff against `527a3f6` is additions only. Byte-order marks were removed from 10 new order files, and three files were returned to LF line endings.

Not run: the full browser suite, the bands and quote-isolation configs, physical-device and screen-reader checks, sandbox pawaPay, and staging.

## Staff orders branch verification — 10 December 2026

Source: `feat/staff-orders-crud-bulk` based on `origin/main` at `998e066`. Only the staff Orders work was carried over from the mixed `design/checkout-mobile-steps` working copy; the checkout, category and stock work stays there. Local loopback PostgreSQL, simulated providers and synthetic data only; no real payment, message or deployment.

- `node scripts/contract/build-contract.mjs` wrote contract v1.2.8 (CC-39 to CC-42). `npm run verify --engine-strict=false` passed: tokens, contract, 64/192 image hashes, typecheck, lint, 46 unit files and 329 unit tests.
- `npx vitest run --project integration` passed 30 files with 2 skipped (272 tests passed, 6 skipped). This includes `contract.test.ts › covers every implemented operation`, which now passes because the offers and bundles routes exist on this base.
- `npx playwright test` (default config): the first run had 161 passed, 2 failed and 11 skipped. Both failures were new bulk-refund tests that found `detangling-comb` (15 seeded units) out of stock once the whole suite had run. The new Orders tests now buy other simple synthetic products, and the staff composer test uses `Makeup Sponge Pair`. The rerun passed 163 with 11 skipped (12.7 min).
- `npx playwright test -c playwright.bands.config.ts` passed 17 tests; `npx playwright test -c playwright.quote-isolation.config.ts` passed 1 test.

Not run: pawaPay sandbox, physical-device and screen-reader checks, and staging. Migration `20261208000000_order_archive` has been applied only to the local development and test databases.

## Staff payment prompts against the pawaPay sandbox — blocked, 10 December 2026

Two opt-in cases were added to `tests/integration/pawapay-sandbox.test.ts` (skipped unless `RUN_PAWAPAY_SANDBOX_TESTS=1`): a staff-prepared order paid after a successful sandbox prompt, and a staff prompt for the same order after a declined sandbox payment. They typecheck and lint, but **they have not passed against pawaPay**. `RUN_PAWAPAY_SANDBOX_TESTS=1 npx vitest run --project integration tests/integration/pawapay-sandbox.test.ts` first stopped with `error:1E08010C:DECODER routines::unsupported`: `PAWAPAY_SIGNING_PRIVATE_KEY` in `.env.local` holds only the PEM header line plus one fragment, not a complete key. With signing removed from a temporary worktree copy of the file, all six sandbox tests (four existing and two new) failed with `PROVIDER_UNAVAILABLE`. A read-only `GET /v2/active-conf` returned `401 AUTHENTICATION_ERROR` ("The API token in the request is invalid"). The founder needs to issue a new sandbox API token and a complete signing key (`scripts/ops/pawapay-signing-key.ts`, then register the public key with the sandbox account) before this can be re-run. No deposit was created, and no money moved.

## Hosted order-archive migration — 10 December 2026

On founder instruction (10 December 2026: migrate and merge without sandbox proof), from `feat/staff-orders-crud-bulk` (only this branch's migration pending), with the owner connection from `.env.staging.local` (never printed):

- `npx prisma migrate status` reported one unapplied migration, `20261208000000_order_archive`; the other 14 were already applied.
- `npx prisma migrate deploy` applied `ALTER TABLE "commerce"."orders" ADD COLUMN "archived_at" TIMESTAMPTZ(3);`.
- Read-only checks afterwards: `_prisma_migrations` records the migration as finished and not rolled back. `commerce.orders.archived_at` is a nullable `timestamp with time zone`. `commerce.deployment_profile` is still `PRODUCTION` with `demo_data_allowed = false`. The runtime role has SELECT and UPDATE on the column. 0 orders are archived.

No row was written, and no payment or message was sent.

## Staff re-quote and correction-reason redaction — 10 December 2026

Source: `fix/staff-order-requote` from `origin/main` at `1759694` (PR #73). Two review findings from another session were checked against that code before fixing:

1. A verified payment failure sets the checkout to `EDITING` with no quote (`src/modules/payments/outcomes.ts`), and a staff-created order's guest token is discarded. Staff therefore had no way to get a new quote, and a retry from the draft is refused once an order exists. Fixed with `POST /staff/orders/{orderId}/quote` (CC-43). The order page and bulk list now share `staffPaymentReadiness`, which totals the current cart plus the current quote, the same figure `startPayment` charges.
2. `ORDER_EDIT_RECIPIENT` (and `ORDER_DELETE_ORDER`, `ORDER_RESTORE_ORDER`) were missing from the RF-23 redaction set, so Finance could read those reasons. Confirmed by running the new test against the old `staff-views.ts`, where it failed; it passes with the fix.

Local loopback PostgreSQL and simulated providers only:

- `npm run verify --engine-strict=false` passed (contract v1.2.9, 329 unit tests).
- `npx vitest run --project integration` passed 30 files with 2 skipped (274 tests passed, 8 skipped). This includes "a staff-created order whose prompt failed is re-quoted, prompted again and paid": refused while the prompt is pending, FINANCE refused, a stale version refused, a replay returns the same quote, one `ORDER_REQUOTED` audit, then a new prompt, PAID, and still one order. It also includes the RF-23 correction-reason test, and contract conformance for the new endpoint (403 SUPPORT, 200 re-quote, then a 202 prompt using the returned figures).
- `npx playwright test` passed 164 with 11 skipped (14.0 min), including the new browser test: a declined staff prompt, then "Get a new quote", then "Request payment" offered again, with one audit row and still one order.

Not changed: the recipient-correction audit still records only `{ recipientUpdated: true }`, so previous contact values stay out of the audit trail; a customer without e-mail still cannot open a staff-created order themselves (a founder decision under DR-104). Not run: pawaPay sandbox (credentials blocked), devices, hosted checks.

## Bulk order actions: selection in the list, eligibility and pre-filled corrections — 10 December 2026

Source: `design/bulk-orders-table` from `origin/main` at `55fb9d3`. These changes follow a review of the Bulk actions panel on `/staff/orders`:

1. **Recipient corrections no longer wipe details.** The bulk correction form started blank, and the server overwrites every recipient field, so saving a corrected name also cleared the e-mail, landmark and instructions. Each selected order now loads its current details from `GET /staff/orders/{orderId}` (existing endpoint, `orders.readContact` only) when the action is chosen, so the queue itself still lists no contact details (CC-11). Saving is refused while details are loading or failed to load, if the order changed after the page loaded, and when nothing was changed.
2. **Selection happens in the list.** Each table row and mobile card has a checkbox, and the table has a select-all box. Choosing an action marks orders it cannot apply to as "Not included", with the reason as the checkbox's description. The panel lists these orders with links and leaves them out of the batch, so nothing is sent for them. The eligibility rules are in `src/modules/orders/bulk-actions.ts` and follow the order page's command guards. They are only a hint: the server still checks every order.
3. Results show a tally (done, rejected, unconfirmed, not included). Each reference links to its order, and when some orders are rejected the panel says how to follow up.
4. Actions are grouped in workflow order (Fulfilment; Customer and payment; Refunds and finance; Close). No action is selected by default.
5. "Start another action" also clears the reason, rider, time, confirmation, custody and fee.
6. Errors appear directly above the Apply button. The browser's built-in form checks are off, so every message uses the same alert.
7. The no-quote message links to the order, where staff can get a new quote.

Also fixed: the bulk panel colours now use design tokens, and the product-option separator in Create order shows "·" instead of "?". Not done (follow-up): moving the per-action fields into a configuration table.

Local loopback PostgreSQL and simulated providers only:

- `npm run verify --engine-strict=false` passed: contract unchanged, 340 unit tests, including the new `tests/unit/bulk-actions.test.ts` (action groups, role filtering and eligibility by state and record).
- `npx vitest run --project integration` passed 30 files with 2 skipped (274 tests passed, 8 skipped).
- `npx playwright test` first run: 163 passed, 1 failed, 11 skipped. The failure was `staff-overview-mobile` at 320px. The panel is no longer collapsed, and its action list made the orders page 6px too wide. After the fix, `tests/e2e/orders-staff.spec.ts` and `staff-overview-mobile.spec.ts` passed 33 of 33. The bands config passed 17 and the quote-isolation config passed 1.
- New or changed browser tests:
  - An order the action cannot apply to is shown as not included, and Apply refuses an empty batch.
  - An order cancelled in another tab after the page loaded is rejected by the server, while the other order succeeds. The tally and order links are shown, and "Start another action" clears the fields.
  - The recipient correction is pre-filled. An unchanged save is refused. Changing the name keeps the e-mail and phone, read back from the database.
  - At 320px the page has no horizontal scroll and axe finds no WCAG 2.2 AA violations, both with the correction form open and with an order not included. A desktop axe check also passes. Screenshots are saved as test output. The axe check found two contrast problems in the first version (accent-coloured text buttons, and rows dimmed with opacity), and both were fixed before this run.

Not run: devices, hosted checks, pawaPay sandbox.

## Bulk order actions: one table per action — 10 December 2026

Source: `refactor/bulk-action-config` from `origin/main` at `ce157b7`. This is the follow-up promised in the previous entry. Staff see no change in the panel, its wording or the requests it sends.

- `src/modules/orders/bulk-requests.ts` holds one entry per bulk action. Each entry lists the shared fields it shows, the per-order form it uses, its success message, its confirmation warning and the request it builds (endpoint and body) for one order. `bulkFormError` checks the form in the same order as before: reason, each order's entries, then rider, time and fee. This replaces the nested conditionals in `submit()` and the success message that used to be inferred from the endpoint path.
- The panel keeps one form state instead of eleven `useState` hooks. The per-action fields moved to `BulkFields.tsx`. `BulkOrders.tsx` went from 1,164 lines to about 380.
- Finance and refund record checks now reuse `paymentChoices` and `refundChoices`, the same functions that decide eligibility.
- New `tests/unit/bulk-requests.test.ts` (14 tests):
  - Every action on the screen has an entry in the table.
  - The exact endpoint and body for each order command, the payment prompt, link reissue, refund request, refund decision, provider check and refund review resolution.
  - Every validation message, including future times, fee limits, refund amounts above the receipt balance, unreviewed finance records, and recipient corrections that are not loaded or change nothing.

Local loopback PostgreSQL and simulated providers only:

- `npm run verify --engine-strict=false` passed (contract unchanged, 354 unit tests).
- `npx vitest run --project integration` passed 30 files with 2 skipped (274 tests passed, 8 skipped).
- `npx playwright test` passed 165 with 11 skipped (15.4 min), including every bulk test unchanged. The bands config passed 17 and the quote-isolation config passed 1.

Not run: devices, hosted checks, pawaPay sandbox.
