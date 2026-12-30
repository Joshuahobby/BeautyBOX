# BeautyBOX: instructions for coding agents

BeautyBOX Phase 1 is a Rwanda beauty shop: guest checkout, RWF, pawaPay mobile money and Kigali delivery from one shop. The founder decides scope and release. Agents implement, verify and keep the documentation true.

## Start here

1. Read **`docs/PROGRESS.md`, section "Where Phase 1 stands"**: the current state, what is live, what blocks launch (with owners) and **the next actions**. Treat it as the source of truth for status.
2. Then read as needed:
   - `docs/RELEASE-CHECKLIST.md`: the launch gates G0â€“G5.
   - `docs/DECISION-LOG.md`: decisions DR-001 onward. A founder decision recorded there overrides older baseline documents.
   - `docs/CONTRACT-CHANGES.md` and `docs/api/API-Contract-v1.2.openapi.json`: the API.
   - `docs/DEPLOYMENT.md`: staging operations.
   - `docs/TEST-EVIDENCE.md`: what has actually been run.
   - `docs/SETUP.md`: local set-up.
   - `docs/integrations/`: pawaPay, Google, Africa's Talking.
3. The original handoff package (`BeautyBOX-Handoff-v1.0`) is not in Git. The pinned contract baseline in `docs/api/baseline/` replaces it for the API (DR-053). If a copy of the package exists next to the repository, it is read-only reference.

## Agent skills

### Issue tracker

BeautyBOX tasks and specs use GitHub Issues in `Joshuahobby/BeautyBOX`. See `docs/agents/issue-tracker.md`.

### Triage labels

Use `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human` and `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Use one BeautyBOX vocabulary and the existing founder decision log. See `docs/agents/domain.md`.

## Keep the documentation current, in the same PR as the change

- **`docs/PROGRESS.md`:** update the dated "Where Phase 1 stands" section (status table, blockers, next actions) whenever the state changes.
- **`docs/DECISION-LOG.md`:** one row per decision, in the existing table format. The next free number is in the "Numbering" line below.
- **API changes:** add them in `scripts/contract/build-contract.mjs`, then regenerate (`node scripts/contract/build-contract.mjs`; `npm run contract:check` must pass), and describe them in `docs/CONTRACT-CHANGES.md`.
- **`docs/TEST-EVIDENCE.md`:** add a dated entry with the source commit, the commands run and their results, and **what was not run, and why**. Never present a skipped or mocked check as passed.
- **`docs/RELEASE-CHECKLIST.md`:** update a gate's row when its status changes.
- **A new migration:** list it in the RELEASE-CHECKLIST migration item and in the staging steps of `docs/DEPLOYMENT.md`.
- **Wording:** plain English. Write dates as absolute dates (for example "24 November 2026"), never "today".
- **Numbering:** the next decision is **DR-220**. DR-048 and DR-049 are reserved for PR #3. The next contract change is **CC-66**; CC-23 is reserved for PR #3. DR-218, CC-64 and contract version 1.2.28 belong to draft PR #134 (automatic shop links), which is not on this branch.

## Safety rules

- **Data and providers:**
  - Synthetic data only in local, test and isolated staging environments. Gate G2 passed on 26 November 2026 (DR-063) and the live shop opened on 10 December 2026 (DR-105), so the hosted PRODUCTION database holds real shop data; never seed demo data or run dark runs there.
  - pawaPay **sandbox** only. Never call production pawaPay or move real money.
  - No real SMS; SMS is a phase after launch (DR-057).
  - Real e-mail goes only from staging, and only to addresses the founder controls.
- **Secrets** live only in `.env.local`, `.env.prod.local` and `.env.staging.local`, which the founder holds and which are ignored by Git.
  - Never put a secret in Git, chat, logs, PR text or commit messages.
  - To check that a key is present, test its pattern; never print it.
  - The founder creates and pastes keys themselves.
- **Phase 2 deployment targets (DR-153, M0 Task 2).** After the split, `main` uses `.env.prod.local` for `PRODUCTION` with `npm run prod:migrate` and `npm run prod:env-push -- --confirm PRODUCTION`. The `staging` branch uses `.env.staging.local` for isolated `STAGING` with `npm run staging:migrate` and `npm run staging:env-push -- --target production --confirm STAGING`. Use `.env.prod.local` to avoid Next.js auto-loading `.env.production.local` ahead of `.env.local` during local production builds and Playwright tests. Never store live credentials in an auto-loaded file. Verify the profile and database before using these scripts.
- **Until the split is verified, treat the existing staging target as live.** Merging to `main` deploys to the Vercel production target, including `staging.beautyboxmarket.com`.
  - The hosted database serves the live shop (deployment profile `PRODUCTION`; `.env.staging.local` says `APP_ENV=production`). Apply a branch's new migration to it **before** merging, with `npm run hosted:migrate -- --legacy-prod-staging-file` (DR-114):
    - first run it without `--apply`: read-only, it checks every applied migration against this checkout and lists what is pending;
    - then `npm run hosted:migrate -- --legacy-prod-staging-file --apply --confirm PRODUCTION`. Each migration runs in its own transaction with short lock and statement timeouts; a failure rolls it back and stops.
    - Run it from a checkout of that branch, updated from `main`: it stops if the database has a migration this checkout lacks, and it applies **every** pending migration, so never run it from a branch with unrelated unmerged migrations, such as PR #3's `20261101000000`.
    - A migration must be additive and compatible with the build that is live (DR-037), and must not need to run outside a transaction.
  - Never run `npm run staging:bootstrap` against the hosted database: it resets the runtime role and records a `STAGING` profile with demo data. It now refuses a `PRODUCTION` profile.
  - After a deploy, confirm the live build with the `X-Beautybox-Revision` header.
- **Legacy production settings before the split only:**
  - Before `npm run staging:env-push -- --target production --legacy-prod-staging-file --confirm PRODUCTION`, validate `.env.staging.local` by loading `serverEnv()` with that file. A setting that fails validation stops staging from starting.
  - Then redeploy: `npx vercel redeploy https://staging.beautyboxmarket.com --target production`.
- **Hosted operating settings** change only through Staff â†’ Settings, which versions and audits them. The one direct SQL change so far (staging settings version 2, DR-060) was founder-approved. Do not repeat it without approval.
- **Founder decisions:** never open public checkout or live payments, open the launch list, switch off the access wall, or create production resources without the founder's explicit decision (RELEASE-CHECKLIST G5).
- **Pull requests:**
  - **Commit author:** every commit must use author `Joshuahobby <gashua02@gmail.com>` with no AI or co-author attribution trailers. Verify the author during reviews and before pushing.
  - CI ("Build, data and browser checks") runs on pushes and PRs targeting `main` or `staging`.
  - Keep PRs as drafts until CI passes, then merge with **Create a merge commit**.
  - Browser tests must assert on visible elements, `.filter({ visible: true })`: React streaming briefly renders hidden duplicates, which caused CI flakes in runs 45151009162, 45291924231 and 45362920532.

## Repository freshness

- Before reviewing the product, choosing implementation changes, or starting a new task, check the working tree and fetch the latest GitHub refs. Compare the local commit with the intended upstream branch (normally `origin/main`).
- Preserve local work. Fast-forward an outdated clean baseline when appropriate; if branches diverge or local changes overlap, reconcile them without discarding work. Do not review an old local checkout as though it were the current product.
- Record the source commit used for builds, screenshots, reviews and verification. Check upstream again before final handoff if work has continued while the task was in progress.
- Treat GitHub source and a deployed site's version as separate facts. Do not claim deployment parity without evidence for the deployed commit. When live-site access is unavailable, use the latest GitHub source locally and state that limit instead of reverting to an older implementation.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
