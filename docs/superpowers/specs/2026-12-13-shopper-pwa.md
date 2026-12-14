# BeautyBOX shopper PWA

13 December 2026 · Source `dfaeb5dff320cf984b01e25b41be38cc41e7b5ff` · Approved for implementation on 14 December 2026

The founder confirmed Q1–Q29 in four rounds. This document proposes how to implement them. DR-144 authorizes all six phases and supersedes the original invitation cooldown. Public activation requires a separate decision after verification. No change to live checkout, payments or messaging is authorized here.

## Confirmed decisions

### Round 1

**Q1 · DR-115 · Shopper scope** — Build one shopper PWA for the existing shop. Keep staff online and defer seller apps, commissions and payouts.

**Q2 · DR-116 · Offline shopping** — After a successful online visit, let shoppers reopen the shop, browse previously viewed products and images, see last-known prices and queue cart edits. Checkout, payment, tracking, staff and Neza require a connection.

**Q3 · DR-117 · Optional installation** — Keep the full online shop usable in a browser. Provide iPhone installation instructions and an optional invitation after engagement.

**Q4 · DR-118 · Order alerts** — Offer opt-in alerts for payment received, order confirmed, dispatched, delivered and cancelled. Exclude promotions, price drops, restocks and cart reminders.

**Q5 · DR-119 · Mobile experience** — Support English and French throughout. Include a branded launch experience, standalone navigation, safe areas, touch feedback, keyboard-aware layouts, connectivity indicators and safe updates. Verify on real phones.

### Round 2

**Q6 · DR-120 · Price changes** — Show the old and current RWF prices and require acknowledgement of changes before checkout.

**Q7 · DR-121 · Stock changes** — Preserve requested quantities for review. Offer an explicit quantity correction and keep sold-out lines visible until removed.

**Q8 · DR-122 · Cart conflicts** — Merge independent changes automatically. Ask the shopper to resolve competing changes to a line, including removal versus an edit. Prevent duplicate additions.

**Q9 · DR-123 · Retention** — Keep the shell until superseded, product images up to 30 days, listings up to 7 days and offline cart data up to 30 days subject to guest validity. Show the last refresh time. Never cache checkout, payment, private order or Neza data.

**Q10 · DR-124 · Payment recovery** — Reconnect to the existing attempt automatically. Never resend a payment request automatically. Offer a shopper-initiated retry only after the server establishes failure.

**Q11 · DR-125 · Lock-screen privacy** — Show only generic status text. Exclude products, amounts, addresses and customer details. Open the protected order experience on tap.

**Q12 · DR-126 · Guest subscriptions** — Require no account. Bind consent to an authorized order and device, allow unsubscribe and end enrollment after the final update.

**Q13 · DR-127 · Safe updates** — Download quietly. Offer Update available when safe. Never force a reload during checkout, payment or pending cart synchronization.

### Round 3

**Q14 · DR-128 · Architecture** — Extend Next.js with a manifest, Serwist subject to build compatibility, IndexedDB, Background Sync with reconnect fallback, Web Push with VAPID, PostgreSQL and the existing queue and pawaPay integration.

**Q15 · DR-129 · Cache policy** — Allowlist public resources. Use CacheFirst for versioned assets, StaleWhileRevalidate for product images and NetworkFirst for public listings. Use the live cart API with a minimal local snapshot. Keep private routes network-only.

**Q16 · DR-130 · Data budget** — Limit cached product images to 150 and 30 MB, whichever comes first. Limit listing snapshots to 5 MB. Evict old images first. Avoid catalogue pre-downloads and automatic video downloads. Prioritize pending edits.

**Q17 · DR-131 · Branding** — Use BeautyBOX for both names, the existing B artwork for standard and maskable icons, #FCF6F1 for the background, standalone display, unrestricted orientation and the storefront homepage.

**Q18 · DR-132 · Invitation timing** — Invite on the second visit or after the first cart addition. Suppress invitations for 120 minutes after dismissal and when installed. Keep instructions in Help.

**Q19 · DR-133 · Enrollment timing** — Offer Enable order alerts on the pending payment and successful order screens. Request permission only on explicit action. Keep email independent.

**Q20 · DR-134 · Performance** — Target LCP ≤ 2.5 seconds, INP ≤ 200 ms and CLS ≤ 0.1 at the mobile 75th percentile where data permits. Target cached offline startup ≤ 1.5 seconds. Require zero duplicate cart additions or payment attempts from sync.

**Q21 · DR-135 · Delivery phases** — Deliver installation and mobile polish, offline browsing, cart synchronization, payment recovery, Web Push and final verification in that order. Provide independent controls and rollback.

### Round 4

**Q22 · DR-136 · Staff controls** — Add audited Mobile App settings for installation invitations, offline browsing, offline cart sync, push and payment recovery. Default all five off.

**Q23 · DR-137 · Credentials** — The founder creates and controls separate staging and production VAPID credentials. Keep private keys server-side. Missing credentials disable push alone.

**Q24 · DR-138 · App Settings** — Expose installation, notification management, storage usage, downloaded content removal, pending edits, update checks and privacy information from the storefront menu. Discard unsynced edits only with explicit confirmation.

**Q25 · DR-139 · Expired sessions** — Offer restoration to a new cart only after explicit consent and fresh price and stock checks. Never transfer order access or silently replay edits into another session.

**Q26 · DR-140 · Push failures** — Allow at most three attempts for definite temporary failures. Remove expired subscriptions, stop on revocation, avoid duplicate sends on unknown outcomes and end enrollment after the final update. Keep shopping and email available.

**Q27 · DR-141 · Privacy notices** — Before public activation, publish English and French disclosures covering device data, retention, push services, subscriptions, withdrawal and local deletion.

**Q28 · DR-142 · Device acceptance** — Require real Android Chrome and iPhone Safari checks for installation, standalone navigation, offline use, sync, interrupted sandbox payments, push, updates during checkout, both languages, screen readers and enlarged text.

**Q29 · DR-143 · Release authority** — Approve the specification before coding. Run automated tests and production builds, verify in isolation and on phones, present evidence and limitations, then obtain explicit founder approval before progressive public activation and monitoring.

## Implementation and acceptance plan

The following details are engineering proposals for review. Each phase must preserve ordinary online shopping when its feature is disabled or unsupported.

### 1. Installation and mobile experience

- Check Serwist against the existing Next.js 16.4.6 production build before adopting it. If incompatible, propose a small standalone worker and verify its update behavior before proceeding. Keep worker registration and activation separate from invitation visibility.
- Generate standard, maskable and Apple touch icons from the brand source. Check icon cropping, launch background and the homepage in standalone mode. Keep the existing storefront routes and language preference. Treat external payment navigation as browser-controlled. Test leaving and returning to the app without assuming a particular browser window.
- Apply safe-area padding to fixed controls with viewport-fit cover. Preserve pinch zoom and text selection. Check 16px form inputs, dynamic viewport heights, keyboard visibility, touch press feedback and hover-capable pointers. Keep pull-to-refresh where appropriate. Check Neza, cart and checkout overlays for overlap in portrait and landscape.
- Treat a cart addition as an exception to first-visit suppression. Keep invitations out of checkout and payment. Show manual instructions when an install prompt is unavailable. Never block a purchase on installation or permission.
- Test multiple open tabs and a waiting worker. Defer activation while any client has an active checkout, unresolved payment or pending edits. Preserve compatible queue readers across updates and rollback.

### 2. Public offline storefront

- Precache a versioned, non-personalized offline shell and its essential assets. Save only explicitly public product fields and images already requested. Separate language variants. Exclude guest-specific HTML, server component streams, private or no-store responses, access-wall pages, redirects, errors, signed links and all mutations. Keep the existing access wall effective wherever configured.
- Prefer fresh listings. Fall back on connectivity failure, label cached data with its age and show a retry action. Respect a live removal or access denial immediately. Show an offline explanation for unseen or expired content. Never infer availability from a cached image.
- Enforce both age and size limits on writes and reads. Treat retention as an upper bound. If browser storage is missing, full or cleared, keep online shopping usable. Confirm a local write before showing an edit as saved. Test quota exhaustion, cleanup, English/French switching and a cold offline launch with no prior cache.

### 3. Cart reconciliation

- Keep only the variant, display fields needed offline, last observed price, original and desired quantities, base cart version, opaque cart identity and stable operation identifier in IndexedDB. Never persist credentials, phone numbers, delivery pins or payment details in this queue.
- Show pending edits immediately after durable save. Trigger one coordinated sync on supported background events, reconnect, foreground return or reopening. Fetch the live cart first. Pause during payment locks, changed guest identity or unresolved conflicts. Never queue Buy Now, checkout, orders or payments.
- Compare each line with its base. Keep remote-only changes, apply local-only edits against the current version and treat matching outcomes as complete. If both sides diverge, show both quantities. Recheck availability and prices. Keep blocked edits visible for review. Require a fully reconciled cart before checkout.
- Use the existing version and idempotency protections. On a lost response, read back before retrying. Reuse an operation key only for the same request. Never repeat an ambiguous increment. Verify replay safety against the server's actual idempotency lifetime. Test two tabs, device restart, repeated reconnects, expired sessions, partial failure and explicit discard.

### 4. Payment recovery

- Require a successful live server check before checkout and payment initiation. Keep the server's quote, accepted total, allocation and provider verification authoritative. A connectivity signal or redirect cannot establish success.
- If initiation may have reached the server, show an unresolved state and recover through the authorized server session even when the response containing the attempt ID was lost. Resume existing status checks on reconnect or reopening. If the attempt cannot be identified safely, provide tracking or support and prevent automatic resubmission.
- Test disconnection before submission, immediately after submission, after mobile money approval and during status polling. Cover pending, confirmed, on hold, failed and unknown outcomes. Verify a single attempt and no duplicate order. Use simulated providers locally and an isolated sandbox for device proof. Disabling recovery must retain existing manual checks and payment safeguards.

### 5. Order notifications and privacy

- Extend the existing notification outbox with independent push delivery records. Deduplicate by order, event and subscription. Keep provider acceptance distinct from device receipt. Check authorization and consent again before sending. Avoid logging subscription endpoints or keys.
- Use separate payment and order events. If payment succeeds but allocation is on hold, never report an order confirmation. Suppress stale events after newer states. For a late opt-in, show the current state in the app and send future events only. End enrollment after the terminal event is handled, including exhausted retries.
- If installation opens a fresh browser session, require the existing protected order access flow before enrollment. An alert link alone grants no access. Test dismissal, revoked permission, offline unsubscribe, expired subscriptions, wrong guest, a shared device and a push outage. Show pending unsubscribe until confirmed by the server.
- Review both privacy notices and App Settings in both languages. Separate clearing device downloads from cancelling notifications and discarding edits. Verify that push failure or a missing key cannot disable checkout, email or the existing customer messaging setting.

### 6. Verification and rollout

1. Record each build revision, migration and contract change. Run the repository verification suite, a separate production build and visible-element browser tests. Document the environments and failures. Verify that private data never enters the worker caches or offline queue.
2. Confirm database, notification credentials, hosts and payment provider are isolated before hosted testing. A staging hostname alone is insufficient. Use synthetic shoppers and sandbox payments only. Never send live SMS or invoke production pawaPay.
3. Run Q28 on both platforms, including an older Android phone, 200% zoom, TalkBack and VoiceOver. Capture device, OS, browser, language, connectivity conditions and actual notification receipt. Record unsupported capabilities and test their fallbacks. Emulation cannot close these checks.
4. Measure Q20 on representative storefront routes. Time a repeat offline launch from opening the installed app to usable cached content. Record device and network profiles, run counts and raw results. Distinguish controlled measurements from field percentiles. Mark missing evidence explicitly.
5. Present results, remaining risks and rollback evidence for founder approval. Enable one capability at a time through audited settings. Monitor startup, sync failures, duplicates, unresolved payments and push failures without recording private payloads.
6. On regression, disable the affected capability, stop new work and preserve pending edits. Provide a worker rollback that bypasses stale caches on reconnect. An offline device cannot receive a remote switch immediately. Verify recovery with an older installed build before activation.

## Source references

- [Storefront layout](../../../src/app/layout.tsx) and [brand icon](../../../src/app/icon.svg)
- [API response policy](../../../src/server/http/api.ts) and [request protections](../../../src/proxy.ts)
- [Cart client](../../../src/components/cart/CartProvider.tsx) and [server cart](../../../src/modules/cart/cart.ts)
- [Payment initiation](../../../src/modules/payments/start-payment.ts) and [outcomes](../../../src/modules/payments/outcomes.ts)
- [Order access](../../../src/modules/orders/private-links.ts), [notification intents](../../../src/modules/notifications/intents.ts) and [delivery handler](../../../src/modules/notifications/handler.ts)
- [Staff settings](../../../src/modules/settings/admin.ts), [privacy copy](../../../src/content/policies.ts) and [decision log](../../DECISION-LOG.md)
