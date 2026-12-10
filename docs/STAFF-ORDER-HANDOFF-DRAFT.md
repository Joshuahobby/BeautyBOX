# Superseded on 9 December 2026

The founder subsequently requested staff-initiated payment prompts for customers without e-mail (DR-104). The secure-link-only proposal below is historical and is not the chosen flow.

﻿# Staff-created order payment handoff — working design

9 December 2026. The founder chose a secure checkout link for staff-created orders. This is an implementation plan; the feature is not yet available.

A staff-created order needs its own guest checkout identity. Staff must not initiate a payment on the customer's behalf. The customer reviews the current basket, delivery quote and total, then starts payment through the existing guarded checkout flow. The order remains unpaid until the existing verified payment path confirms it.

The handoff must use a random, short-lived, single-use token held in the URL fragment. Store only a keyed hash, never log the token, and atomically consume it during a rate-limited same-origin exchange. Exchange must create an appropriately scoped HttpOnly session. A plain guest token in a URL is unsuitable because it grants access to a cart and checkout for its full lifetime. The exchange must not silently replace a shopper's existing guest cookie and lose access to their cart: preserve the existing session or require an explicit, recoverable transition. Reject expired, revoked, used and unknown tokens without disclosing order details. Reissue must invalidate prior links.

Create and audit the staff order under a server-checked capability and idempotency key. Derive prices and availability from the catalogue, validate recipient and coverage, bind the quote to the checkout revision and recheck all of them at payment initiation. Do not reserve stock permanently for an unpaid draft. A failed or retried creation must not make duplicate active orders or disclose contact information. The delivery mechanism must respect the existing notification settings and the founder's restrictions: no real SMS; any real e-mail only from staging to founder-controlled addresses until separately authorized.

Before shipping, cover concurrent exchange and reissue, expired and replayed tokens, an existing shopper cart, permission denial, stale prices and quotes, stock changes, cancellation before payment, and verified payment confirmation. Record the migration and API changes in the project contract and deployment documentation. No provider calls or hosted changes are authorized by this plan.
