# Neza shopping assistant pilot

11 December 2026 · Design approved by the founder (DR-108) · BeautyBOX source `f5e8f7f`

## Purpose and decisions

Help a shopper find a suitable item on the Kigali shelf or understand how the shop works, in English or French. Success means the shopper can open a matching product, find the applicable policy or reach Help when BeautyBOX lacks the answer. Neza identifies herself as BeautyBOX’s automated shopping assistant and uses *vous* in French.

The founder chose the name, languages and scope in DR-106 and the hosted interpreter in DR-107. The founder approved the pilot design in DR-108. The provider, commercial terms, spending limit and public launch require separate decisions.

## Approaches considered

| Approach | Shopper experience and trade-off |
| --- | --- |
| Guided choices with local keyword matching | Common questions stay within BeautyBOX. Mixed-language requests and follow-ups depend on the phrases the shop has anticipated. |
| Guided choices with a hosted interpreter (chosen) | A shopper can type a request naturally. The model extracts shopping criteria and shop topics. BeautyBOX verifies matches and supplies the answers. This adds processing by a third party and a cost per request. |

Both paths use the same catalog and policy functions. A future channel can reuse these functions. The pilot covers the website and public shop information. Private orders, cart changes, payments, diagnosis and treatment recommendations are outside its scope.

## What shoppers see

Place “Ask Neza” beside shop search and on Help (superseded by DR-112: one floating launcher at the bottom right of every shop page, opening a chat). Open a panel with a close button, a language control, a question field and suggested actions such as “Find a product” and “Check delivery”. Keep focus inside the open dialog, restore focus to the launcher on close, and announce the result count once. Use short, complete messages in each language. Keep brand, product and shade names as printed.

For example, a shopper types *« Une huile pour cheveux sans parfum à moins de 10 000 RWF. »* Show **Huile pour cheveux**, **Sans parfum** and **Moins de 10 000 RWF** as editable criteria alongside any matches. The price ceiling is exclusive. If the shelf has oils in budget but fragrance is undocumented, say *« La fiche de ces huiles ne précise pas si elles sont sans parfum. Voulez-vous les voir quand même ? »* Show these items only after the shopper accepts the change. Distinguish an incomplete or failed catalog read from a verified empty result.

Display clear matches immediately. Ask one question if ambiguity changes eligibility. Keep confirmed constraints when the shopper switches language or refines the request. An explicit language choice takes precedence over the language of the latest message. Use transient page memory for the session, with a clear start-over action. Closing and reopening within the same page preserves the search. A reload starts fresh.

## From words to a shop answer

1. Tapping a guided choice updates typed search criteria locally or selects a reviewed help topic. This path needs no model call. Typing a question sends a single bounded request through a BeautyBOX server endpoint. The server checks the feature setting, rate limit, sensitive input and remaining budget before contacting the interpreter.
2. Give the interpreter the current screened message, selected locale and the minimum confirmed criteria needed to understand a follow-up. Accept a schema-validated set of proposed edits and public shop topics, including unresolved phrases. Preserve existing constraints unless the shopper clearly changes them. Reject unsupported actions or values. A malformed or ambiguous interpretation leads to clarification or guided choices. Model output cannot supply display prose, product IDs, links, queries or tool calls.
3. Use the public catalog in `src/modules/catalog/catalog.ts` for published products and live option prices and availability. Synonyms help find candidates. Check type, brand, shade, size, budget and availability against the same purchasable option. Verify subjective or ingredient-related requirements only from explicit reviewed product information. Unknown remains unknown. Cover all relevant candidates before claiming no matches. Rank qualifying items by relevance with a stable tie-breaker. Show up to three matching cards with exact option, RWF price, availability and product link.
4. Resolve shop topics independently of product matching so a combined question gets both answers. Pair English and French answers with their reviewed source revision. Use `src/content/policies.ts`, public Help, and the same published settings and payment-method sources the storefront uses. Recheck changing facts at answer time. Distinguish support hours, dispatch times and shop opening hours. Direct exact-fee questions to the destination checker. For private order or payment issues, link to Help or the normal private order access flow. Never ask for an order reference in Neza.
5. If a translation is missing or stale, explain that in the chosen language and link to the published source with its language identified. Offer the configured staff contact through Help. Sending a shopper to Help never promises an available agent or an immediate reply.

## Sources the pilot needs

Use the effective storefront price after any current offer for both matching and display. Recheck availability and price when a result is opened through the shop. For product claims, begin with a small, reviewer-maintained vocabulary in the repository. Each accepted claim binds a product or option ID to explicit label wording in its reviewed catalog content and the reviewed content version. Invalidate the claim on a version change. A product-wide claim must apply to every option it covers. Use bilingual search terms for lookup, then verify the exact claim. Leave gaps visible. A general catalog backfill and a new staff attribute editor are outside this pilot.

Author Neza's interface strings, topic answers and synonyms in both languages. The founder nominates a bilingual reviewer before the content review. Keep reviewed topic pairs in source control and bind them to a fingerprint of the authoritative policy passage. A changed passage invalidates the pair. Insert structured live values into reviewed sentences. If a free-text setting changes, require a matching reviewed translation before showing it in French, or offer the original labelled as English. Support hours come from public support contact hours, dispatch hours from the active dispatch location. Physical opening hours remain unknown unless separately published. The pilot translates Neza's experience. It preserves catalog names and links to the existing storefront.

## Data, cost and staff controls

Before free-text submission, name the selected processor and explain in both languages what text it receives. Link to the updated privacy notice and keep guided choices directly available. Keep raw questions and conversations out of BeautyBOX logs, analytics, error reports and persistent storage. Screen obvious contact details, private links, payment identifiers and PIN requests before sending. Divert sensitive requests to Help. Screening cannot guarantee that ordinary text contains no personal information. Provider retention, training use, processing locations and contractual terms must be checked for the actual account before customer traffic.

Call the provider only from the server. Send no browser cookies, customer or order identifiers, location, private shop records or staff data. Use one call per submitted turn, bounded input and output, a timeout and no automatic paid retry. A shared monthly ledger reserves the maximum call cost atomically before dispatch. Charge known usage, release unused reservations and conservatively retain the reserved amount for uncertain or timed-out calls. If the limit or price is unknown, the ledger is unavailable, or the monthly allowance is exhausted, serve guided choices. This limit covers interpreter usage. Review other provider charges separately.

Use the existing hashed guest-session rate limiter plus the shared global spending limit. Track each UTC billing month in the provider billing currency. Use an audited monthly allowance and a versioned price schedule for the selected model covering fixed charges and the maximum input and output units. Reserve against the month of dispatch. Reconcile ambiguous calls against provider usage when available. Otherwise count the full reservation for that month. A new month has its own allowance. An unknown tariff or billing basis keeps hosted calls disabled.

Start disabled. Staff enable or disable Neza through the versioned, audited Staff Settings flow. Disabled hides the entry points and every Neza-specific endpoint refuses new requests, including guided reads. Interpreter failure leaves guided discovery and reviewed answers available while Neza is enabled. Normal shop search, Help and checkout operate independently. Provider credentials remain server-side under the existing secret-handling rules.

## Evidence for a pilot decision

| Check | Proposed acceptance |
| --- | --- |
| Bilingual discovery | A bilingual reviewer prepares 40 paired requests, including mixed language, exclusions, ambiguous terms and follow-ups. For answerable cases, a relevant option appears in the first three cards at least 90% of the time in each language. Gap at most five percentage points. Every claimed match satisfies every hard constraint. |
| Commercial and policy accuracy | Include an expired offer, cheap sold-out shade, unsupported ingredient claim, stale translation, unknown opening hours and a delivery-fee request with only a district. Zero invented stock, prices, policy promises or fees. |
| Failure and privacy | With synthetic inputs, exercise sensitive text, invalid interpreter output, timeout, concurrent requests near the cap and disabled settings. Confirm the intended fallback, budget accounting and absence of raw text from BeautyBOX telemetry. |
| Shopper control | On a phone and with keyboard and screen reader, edit a criterion, switch language, open the exact product and reach Help. Verify focus, zoom and usable guided choices when the provider is unavailable. |

Measure aggregate product opens, unresolved topics, edited criteria, guided fallbacks, latency and interpreter cost by language. Record counts and topic codes only. Run paired synthetic cases first with fixtures to check BeautyBOX logic, then against the selected real model to measure interpretation after trial spend is authorized. Score answerable shopping requests against fixture option IDs. Score unknown, empty and help cases separately for correct handling. Use identifiable synthetic test phrases to check application logs, hosting logs, traces, error reports and analytics on success and failure. Record which surfaces could be inspected. Treat unavailable evidence as an open pilot check.

Use paired test results and actual pilot outcomes to decide which catalog fields or approved answers need improvement.

## Delivery sequence and ownership

Engineering can build and verify the public read-only functions, guided flow and interpreter contract with synthetic fixtures. A bilingual reviewer checks paired replies against their sources. Engineering first compares published account terms, structured output support and price estimates. The founder selects a trial provider and authorizes its terms and a capped synthetic evaluation before paid calls. Engineering then measures interpretation quality, latency and actual cost on that account. The founder approves the customer processor, monthly allowance and bilingual notice after those results and before any customer text is sent. Staff can then run a limited pilot and disable it from Settings. Public enablement is a separate release decision. The implementation plan will identify contract, settings, migration and verification changes after design approval.
