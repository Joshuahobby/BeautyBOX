## Summary

This PR removes manual coordinate inputs, nudge arrows, and Google Maps embed preview from the checkout delivery zone picker, simplifies the UI to area selection + GPS + optional place search, and fixes two critical reliability issues.

## Changes

### UI Simplification (DR-095)

- **Removed from checkout:**
  - Manual latitude/longitude form and coordinate displays
  - Nudge arrow controls (Move pin N/S/E/W)
  - Google Maps iframe embed preview and embed-key prop
  - Associated CSS and imports

- **Retained:**
  - Six Kigali area chips (approximate neighbourhood reference points)
  - Geolocation ("Use my current location")
  - Provider-backed place search (when configured)
  - Optional landmark and delivery instructions fields
  - Internal destination coordinates + server-authoritative quote
  - Copy now explicitly says area uses approximate neighbourhood location and asks for building/gate landmark

### Adapter Isolation Fix

**Root cause:** Eager adapter registry initialization constructed the pawaPay signing key even when only a BANDS routing adapter was requested. A malformed signing key caused `error:1E08010C:DECODER routines::unsupported` during checkout quote requests (observed in Vercel runtime logs at 2026-12-04T18:26:39.909Z).

**Fix:** `src/adapters/registry.ts` now builds each adapter lazily and independently. A broken signer no longer blocks distance-band quotes, media, SMS, email, or place adapters. Payment initialization still fails closed; enabled-methods handling marks payment unavailable.

### Stale-Quote Retry Fix

**Root cause:** After a successful PATCH that changed only recipient/landmark details, the old time-valid client quote was retained. If the subsequent quote or final read failed, retry took the `unchanged` shortcut and entered payment with a null total.

**Fix:** `src/app/(shop)/checkout/CheckoutFlow.tsx:459–462` now clears the obsolete quote immediately after committing the new checkout revision. Four recovery test scenarios cover quote/final-read failures with and without a prior quote; each requires a fresh quote, no 409 conflict, updated details, and enabled payment button.

## Testing

All verification passed on the isolated worktree:

- `npm run verify` — 286 unit tests, typecheck, ESLint, design tokens, API contract, image hashes
- `npm run test:integration` — 214 passed, 6 opt-in skipped (local synthetic TEST PostgreSQL)
- **Default browser suite** — 38/38 delivery/purchase/accessibility cases passed
- **BANDS distance-band suite** — 16/16 cases (all 6 areas, estimate/quote/total parity, reload, GPS races, responsive, axe)
- **Invalid-signer isolation suite** — 1/1 passed: malformed signer cannot break BANDS quote; payment remains disabled
- **Recovery regression suite** — 4/4 cases: quote/final-read failures with/without prior quote all recover
- Reverse patch applicability and `git diff --check` clean

All tests use local synthetic data, simulated payments, and the TEST PostgreSQL cluster. No live money, real SMS, or live Google calls.

## Scope Boundaries

- **Does NOT publish** the checkout UI changes (founder merge authorization required).
- **Does NOT change** access wall, holding page, checkout restrictions, or payment mode.
- **Does NOT** initiate any payment or signing requests.
- Staging deployment remains at `0e39f49c4b7464ae2400eea991669a83d315d5a3` with access wall ON and holding page on main domain.

## Follow-up Items

- Founder approval required before merging to `main` (which deploys staging).
- Authenticated staging quote verification pending working preview access.
