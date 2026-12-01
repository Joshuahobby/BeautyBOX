# Registered name / consent — reconciliation status (Forge prep note)

**Source:** BeautyBOX-OS/plans/2026-11-30-reconciliation.md (Forge, 30 November 2026)
**Branch:** `docs/reconcile-registered-name-consent` @ `742dea9` (== `origin/main`, PR #27 merge)
**Worktree:** `C:/Users/Pc/beautybox-reconcile-2026-11-30`

## Position recorded as missing on `main` (WIP-only, not approved for release)

- Registered seller name: `BeautyBOX LTD` (founder-confirmed; launch board G2 row; DR-058 context).
- Consent versioning: launch-list consent (`LAUNCH_CONSENT_VERSION`, DR-045) and order-e-mail channel consent (DR-057/DR-059).
- Code location: `origin/wip/2026-11-24-local-reconcile` @ `bd82cc3` — commits `d8856ca` ("Confirm BeautyBOX LTD as the registered seller"), `f081494`, `e7bb88d`; local `410f1fd`. Not in `origin/main`.

## Decision-record numbering

- `DR-078`: taken by pawaPay onboarding in the dirty checkout (not located on this machine; preserved untouched per the preservation rule).
- Registered-name/consent record: `DR-079`, to be assigned and recorded by Scribe after Proof review. Forge does not assign DR numbers. **No DR row added in this branch.**

## Evidence

- `npm run verify` on the branch: PASS (exit 0) — design tokens check up to date; contract check v1.2 over pinned v1.1 baseline; responsive images check 64 sources / 192 variants; `next typegen` + `tsc --noEmit` OK; `eslint` clean; vitest unit 34 files / 274 tests passed.
- Dirty checkout `C:/Users/Pc/app` @ `47fc27f` (`feat/remove-staging-demo-products`): clean and byte-untouched by this plan; `docs/DECISION-LOG.md`, `docs/PROGRESS.md`, `docs/TEST-EVIDENCE.md`, `app/check-db.mjs` preserved as found. The dirty checkout described in the charter is not present on this machine (see plan FINDINGS).
- Evidence set A (local/WIP 24 November 2026 baseline) and set B (hosted/GitHub) cited in the plan; no historical result relabeled as fresh.

## Exclusions

- `app/src`, `app/tests`, `app/prisma`, migrations, settings, `.env*`, secrets: none changed.
- PR #14 (`e4ea67a`, delivery details) untouched; not duplicated.
- Demo withdrawal not re-applied from either history (local `47fc27f` vs origin PR #26/#27 `200d899` -> `742dea9`).

## Status

Draft — for Proof independent review, then Scribe records. Not merged, not deployed. Rollback: delete the worktree and branch; leave the draft PR unmerged or close without merge.
