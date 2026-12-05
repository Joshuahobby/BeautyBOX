# Domain docs

BeautyBOX is one shop with one shared domain vocabulary. Read `docs/PROGRESS.md` ("Where Phase 1 stands") before work to learn the current state.

## Decisions

`docs/DECISION-LOG.md` is the authoritative record for founder decisions (DR-001 onward). Read the decisions relevant to the area before designing or changing it. Record a new decision there in its existing table format; use the next number stated in `AGENTS.md`. Do not create a parallel ADR log for the same decision.

## Vocabulary

If `GLOSSARY.md` exists at the repository root, read the terms relevant to the work and use them consistently in issues, proposals, code and tests. Create or extend it only when a real domain term needs definition. `docs/DECISION-LOG.md` remains authoritative where it settles the meaning of a term.

## API and evidence

For API work, consult `docs/CONTRACT-CHANGES.md` and `docs/api/API-Contract-v1.2.openapi.json`. For claims about what was tested or deployed, consult `docs/TEST-EVIDENCE.md` and the revision header on the deployed site.
