# Shopper app verification and release

14 December 2026 · [Approved scope](superpowers/specs/2026-12-13-shopper-pwa.md) · DR-115 to DR-144 · CC-48

The existing shop remains open. DR-144 authorizes implementation and isolated testing. Public activation requires a separate founder decision. See [test evidence](TEST-EVIDENCE.md) for what has actually been checked.

## What changes for shoppers

The shop works in the browser without installation. On compatible devices App settings and Help explain installation. An invitation can appear on the second visit or after the first addition to the cart. Dismissing either the invitation or the browser prompt suppresses it for **120 minutes**. There is no invitation during checkout, payment or protected order access.

After an online visit the offline storefront shows previously viewed products, last-known prices, a refresh time and a reconnect action. English and French are available for the app controls, offline storefront, alerts and device privacy disclosure. The existing online storefront and catalog retain their original copy. A shopper can remove downloads without discarding cart changes. Clearing browser site data can remove both and end protected access.

## Controls and shutdown

Use **Staff → Settings → Mobile App**. These five switches start off. Save a reason for each change. The staff settings history records the version and operator. Use the same screen to reverse a change.

| Control | Enabled behavior | When disabled |
| --- | --- | --- |
| Installation invitations | Show a dismissible prompt to eligible shoppers. | Stop invitations. Installed icons stay on the device. |
| Offline browsing | Keep a public shell, viewed listings and approved images. | Stop serving downloaded products and clear the downloads on reconnect. |
| Offline cart | Save exact quantities locally, recheck with the server and ask the shopper to resolve conflicts. | Reject new sync writes and preserve pending edits for review or explicit discard. |
| Payment recovery | Ask the server about the existing request after an interruption. | Leave normal payment status and protected order lookup available. Never resend a request automatically. |
| Order alerts | Offer opt-in on a pending payment or an open order when the keys are valid. | Stop new enrollment and sending. Existing shoppers can still withdraw while a browser subscription exists. Email settings are separate. |

**The seller app is separate (DR-160, DR-161, 17 December 2026).** Phase 2 Milestone 2b adds a second, independent worker for sellers at `/vendor/sw.js` with scope `/vendor`. It has its own manifest (`public/pwa/vendor.webmanifest`), caches whose names start with `bb-vendor-`, its own offline screen, and its own push enrolments in `commerce.vendor_push_enrollments`. It reads its settings from `GET /api/v1/vendor/app`, not `/api/v1/mobile-app`. Seller alerts depend only on the `vendorPushEnabled` switch in Staff → Settings (off by default) and the shared VAPID keys, never on the five switches above. The shopper worker does not control `/vendor`. Turning the shopper switches off, or the shopper worker unregistering after `BB_DISABLE`, leaves the seller worker registered, and the seller worker never touches `/shop-worker.js`, `bb-public-*` caches or the `beautybox-shop` database. The browser test `tests/e2e/vendor-pwa.spec.ts` checks this.

The full shop remains online. With the last capability disabled the worker unregisters and removes its own caches when it receives the change. A disconnected device cannot receive a settings change until it reconnects. Wait for old tabs to close or check again from a foreground tab. An update stays waiting while checkout, payment, another tab or unsynced changes are present. No update forces a payment page to reload.

## Data handling

- Next builds a versioned offline shell from `src/pwa` using esbuild. Serwist serves matching same-origin versioned assets from Cache Storage first. Never cache an HTML response from Next, a server-component stream, a mutation, a private API response or a redirect. The offline document contains no session data.
- The worker tries the network first for public product JSON. An offline response includes its saved timestamp in `X-BeautyBOX-Offline`. An HTTP error does not trigger a fallback. Product summaries and public API snapshots share a 5 MB budget and expire after seven days. Public product images refresh in the background, expire after 30 days and have a combined limit of 150 files and 30 MB. Browser eviction can happen earlier.
- IndexedDB holds minimal cart display fields, price, quantity, the original cart and version, and operation identifiers for up to 30 days. Background Sync runs where supported. Reconnect, foreground return and reopening provide alternative triggers. The server checks identity, versions, payment locks, stock and price. A changed guest needs explicit restoration. A previous removal never deletes a new guest’s line.
- Checkout and payment require a live response. The device retains only non-authorizing hashes for interrupted submission. Payment status comes from the existing server verification flow. A check for an unsent request can close that exact intent against late arrival. A new payment always requires a shopper action. An unresolved payment needs tracking or support.
- Order push uses encrypted subscriptions and a distinct delivery per order, event and device. An alert can report payment receipt without confirming a stock hold. A tap opens a protected order URL. A terminal event, lost access, an expired subscription or withdrawal ends delivery. Temporary rejections get at most three attempts. An uncertain send is flagged for review without automatic redelivery. Provider acceptance alone does not establish receipt.

## Before testing away from localhost

1. Confirm a separate HTTPS origin, a separate test database and synthetic customer data. Verify the app environment, database deployment profile and sandbox pawaPay configuration independently. The current staging hostname shares the live database. Never use it as a sandbox.
2. Follow the [migration steps](DEPLOYMENT.md#shopper-pwa-migration-and-staging-steps). Keep the live shop controls off. Confirm the application revision, registration scope, manifest and correct media origin. The public image store must permit readable cross-origin image responses to cache those photos.
3. The founder supplies separate `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` for each environment. Use a matching P-256 pair encoded as unpadded base64url and a valid contact URI. Only the public key goes to the browser. Do not copy subscriptions or keys between environments. A missing key disables alerts alone.
4. Use synthetic orders, sandbox payments, no real SMS and no customer messages. Enable one capability at a time through the audited screen in the isolated environment. Verify both the enabled and disabled cases.

## Device acceptance record

Record date, revision, device model, OS, browser version, language, network, observations and open defects for each run. Include a lower-powered Android phone and physical iPhone. Emulator and desktop measurements supplement the phone records.

| Check | Evidence required before activation |
| --- | --- |
| Install and navigation | Browser and standalone launches, home icon and mask, launch background, safe areas, browser back, keyboard, portrait and landscape, install dismissal at 119 and 120 minutes, installed suppression. |
| Offline | Cold first visit, warm reopen, absent or expired products, quota pressure, image refresh, no private content, working reconnect and clear downloads. |
| Cart | Competing devices, removals, stale prices, sold-out items, partial failures, lost replies, repeated reconnect, changed guest, restoration, and zero duplicate additions. |
| Payment | Disconnect before submission, after submission, after mobile money approval and during status checks. Verify pending, failed, paid and on-hold states, including return from an external app. Count attempts and orders on the server. |
| Push | Explicit permission, dismissal and denial, home-screen mode on iPhone, locked-screen wording, protected links on a shared device, actual receipt, revoked permission, offline withdrawal, provider failure and end of enrollment. |
| Update and rollback | Start with the prior worker and at least two open pages. Install a candidate, try during checkout and with queued edits, and finish safely. Disable each setting, reconnect and verify pending data survives. |
| Accessibility | English and French, human French review, TalkBack, VoiceOver, keyboard navigation, 200% text and zoom, contrast, announcements, touch targets and focus recovery. |
| Performance | Record raw launch timings, profile and run counts. Target usable offline content within 1.5 s. Where field data permits, mobile 75th-percentile targets are LCP ≤ 2.5 s, INP ≤ 200 ms and CLS ≤ 0.1. |

## Release decision

Present evidence, missing checks, regressions and a rollback owner to the founder. After approval, enable one capability at a time. Review startup, failed sync, unresolved payment attempts, duplicate operations, push rejections and expiry cleanup. Do not log guest cookies, customer data, notification payloads or subscription keys. Stop the affected capability on regression. Before rolling application code back, stop new alert jobs and let the current worker settle outstanding sends. Keep the compatible additive database schema.
