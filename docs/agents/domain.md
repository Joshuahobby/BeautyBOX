# Domain docs

In Phase 2, BeautyBOX sells as a marketplace: BeautyBOX Official (`FIRST_PARTY`) and verified Kigali Vendors (`THIRD_PARTY`). Use the terms in the [glossary](../../GLOSSARY.md). Read `docs/PROGRESS.md` ("Where Phase 1 stands") before work to learn the current state.

## Decisions

`docs/DECISION-LOG.md` is the authoritative record for founder decisions (DR-001 onward). Read the decisions relevant to the area before designing or changing it. Record a new decision there in its existing table format; use the next number stated in `AGENTS.md`. Do not create a parallel ADR log for the same decision.

## Vocabulary

Read the terms relevant to the work and use them consistently in issues, proposals, code and tests. Create or extend it only when a real domain term needs definition. `docs/DECISION-LOG.md` remains authoritative where it settles the meaning of a term.

Two terms that are easy to misread:

- **`VendorOrder` covers first-party slices too.** Every order revision gets a slice for BeautyBOX Official as well as for each Vendor (DR-155 to DR-157). The "Vendor" in the model name does not make it third-party only; filter by the seller's `type` when a rule is for Vendors alone.
- **"Trusted" (`trustedAutoPublish`) means automatic publishing of a shop's products only** (DR-165). It says nothing about payouts; any payout-hold tier in Milestone 3 is a separate setting.

## API and evidence

For API work, consult `docs/CONTRACT-CHANGES.md` and `docs/api/API-Contract-v1.2.openapi.json`. For claims about what was tested or deployed, consult `docs/TEST-EVIDENCE.md` and the revision header on the deployed site.
