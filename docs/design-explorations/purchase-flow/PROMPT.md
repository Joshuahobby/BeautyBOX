# Message to start the coding agent

Paste the text below into Claude Code or Codex, opened in the BeautyBOX repository.

---

We have a design for the purchase flow screens (product, cart, checkout, tracking, delivery zones, help) plus three account screens. Everything you need is in `docs/design-explorations/purchase-flow/`. Start with `HANDOFF.md`; the `reference/*.dc.html` files are the design sources and `reference/assets/` holds their images.

Please:

1. Follow `AGENTS.md` first: check the working tree and fetch `origin/main`, then read `docs/PROGRESS.md` ("Where Phase 1 stands").
2. Read `HANDOFF.md` fully. Use the `reference/` files only to look up exact values (sizes, copy, breakpoints, behaviour, state transitions). Do not copy their sample products, prices, order numbers or codes into the app.
3. Before writing code, list the "Decisions the founder needs to make" from `HANDOFF.md` and ask me about any that block Part A. My answers so far:
   - Scope for now: Part A only (guest purchase flow — no accounts).
   - Checkout stays closed to the public: sandbox/staging only, as `AGENTS.md` requires.
   - Tokens and type: keep `src/design/tokens.json` and Manrope (DR-020); the designs' colours map to the nearest token per the table in `HANDOFF.md`.
   - Record each answer in `docs/DECISION-LOG.md`, starting at the next free number.
4. Build Part A on a new branch, one screen at a time in the order given (Product → Cart → Checkout → Tracking → Delivery picker → Help), reusing the existing components named in `HANDOFF.md`. Keep every rule in `AGENTS.md`: synthetic data, sandbox only, no public checkout.
5. Treat the "accessibility contract" section of `HANDOFF.md` as acceptance criteria: 44 px touch targets, visible focus, WCAG AA contrast, ARIA live announcements for state changes, errors linked to inputs, no double-submit on payment, reduced-motion support.
6. Check it as described in "Checking the result":
   - no sideways scroll from 320 to 1920 px on every touched screen
   - the full guest journey in Playwright (product → cart → checkout form → sandbox payment waiting → confirmation → tracking)
   - `npm run verify` and the browser tests
   - screenshots at 390, 768, 1024 and 1440 px compared with the design files
7. Update `docs/PROGRESS.md`, `docs/TEST-EVIDENCE.md` and the decision log in the same PR. Open the PR as a draft and tell me what differs from the design, and why.

Do not start Part B (Login, Account, Orders list) — accounts are post-launch unless I say otherwise, and each screen there needs a decision row and schema work first.
