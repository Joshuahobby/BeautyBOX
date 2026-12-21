# BeautyBOX storefront content review

16 November 2026. Prepared under the owner's instruction to use the supplied documentation and create suitable BeautyBOX content where needed. This is a staging content release; it does not open public ordering or mark policies approved.

## Completed content

- Homepage introduction and About BeautyBOX page: current shop, guest shopping, transparent totals, Kigali delivery and order help.
- Help page: working topic links and complete payment/refund, delivery/address-change and cancellation/returns guidance. Contact details continue to come from the existing operational settings.
- Delivery/returns, terms and privacy: complete readable staging drafts, replacing bracket placeholders. Existing draft labels and production publication gates remain in place.
- Footer: About link, customer-facing shop description and Kigali-calendar copyright year.

## Sources and decisions

| Content                                                                                                                                        | Grounding / status                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Single BeautyBOX shop, physically held stock and supplier arrangements, guest checkout, RWF, mobile-money payment                              | Supplied Phase 1 Product Brief and FSD; current implementation                                                                                       |
| Kigali-first delivery and Silverback Mall, Kicukiro location                                                                                   | Owner decisions recorded in CONTINUATION-PLAN.md and src/config/delivery/kigali.ts                                                                   |
| Delivery fee/total before payment, confirmed pin, status verification, no duplicate payment while unresolved                                   | Supplied FSD and implemented checkout/payment flow                                                                                                   |
| Current product/shade/cart behavior and private order/cancellation links                                                                       | Implemented application; no customer account or live rider tracking promised                                                                         |
| Change-of-mind return within seven calendar days, unused/unopened/original packaging, hygiene exceptions with defective-goods rights preserved | New BeautyBOX draft policy choice made under the owner's content-creation authorization. Operations/founder/legal review required before publication |
| Privacy data purposes, optional GPS/maps, pawaPay, Vercel and Supabase, essential cookies                                                      | Current source and deployment documentation. No claim of completed transfer/retention/regulatory approval                                            |
| Broader business plan's booking, CRM, independent vendors and AI features                                                                      | Future vision, deliberately not represented as current shop functionality                                                                            |

The older Product Brief's proposed additional-distance tariff is superseded by the owner's later starting tariff recorded in the current Kigali configuration. Public draft policy explains the quote process rather than hardcoding a fee that could conflict with versioned settings.

## Facts not supplied

The provided preparation checklist explicitly leaves support contacts/hours, physical inventory/photos and business/legal inputs open. The business-plan PDF does not supply a support phone, email, operating hours or a legal registration identity. These cannot be created as factual working contact channels or verified stock.

Before public launch, the business must supply/confirm:

1. A monitored support phone and/or email, response/operating hours and escalation process in staff settings.
2. Real counted SKU/variant stock, current prices and reviewed photographs. Reference/demo products and illustrative packshots are not evidence of real stock.
3. Legal seller/controller identity and contact; reviewed terms, privacy purposes, processor/hosting arrangements, lawful bases, retention schedule, rights/complaint process and applicable consumer obligations.
4. The proposed seven-day change-of-mind policy and hygiene/return-delivery rules, plus actual refund handling and provider timing.
5. Delivery operating hours, rider arrangements, final service promises and the production release prerequisites already listed in RELEASE-CHECKLIST.md.

No policiesApproved, checkout/payment, live-routing, SMS, launch-list or access-wall setting is changed by this release. Direct contacts display only if configured. No guessed telephone number, email address, opening hours, tax identifier or merchant readiness claim is introduced.

## Update — 24 November 2026 (DR-058)

The founder supplied the support contact: **+250 788 641 811**, **care@beautyboxmarket.com**, open **24 hours a day, 7 days a week**. The policies now quote it (`businessContact` in `src/content/beautybox.ts`). The Help page still shows the support contact from the settings, so an administrator enters the same three values in Staff → Settings. Points 1 and 3 above are therefore mostly closed.

The founder asked for the legal and privacy drafts to be reviewed, completed and approved. They were checked against Rwanda's Law No 058/2021, and the gaps were filled:

- **Privacy notice:** the data controller and contact; the reason for each use (contract, legal obligation, security, consent for location); the named processors (pawaPay with MTN and Airtel, Vercel, Supabase, Google, the delivery rider); storage in Ireland, with the commitment to store abroad only as the law permits; retention tied to tax and accounting law; security and breach notice to customers and NCSA; the full list of rights, free of charge; the right to complain to NCSA; no sale, advertising use or solely automated decisions; and a "last updated" date.
- **Terms and delivery/returns:** the seller and its contact, and the laws of Rwanda as governing law.

This review is not legal advice. Before an administrator sets `policiesApproved`, the founder must:

1. Confirm the registered business name. The notices say "BeautyBOX"; if the registered name differs, the notices must use it.
2. Register BeautyBOX with NCSA as a data controller.
3. Hold NCSA's authorization to store personal data outside Rwanda. The privacy notice already commits to this.
4. Accept the seven-day change-of-mind return policy as written.
5. Make sure `care@beautyboxmarket.com` actually receives and is monitored.

Also supplied on 24 November: the **delivery promise** "Delivered within 3 hours in Kigali", and **riders deliver 24/7**, so the dispatch hours are 24/7 too. Both go into Staff → Settings with the support contact. The policies keep pointing to "the delivery window shown for the order", so they stay true if the promise changes. Before launch, operations should be sure 3 hours holds at night and in rain. When order e-mail is built (DR-057), the privacy notice must name the e-mail provider before the first message is sent.

## Update — 18 December 2026: seller catalogue copy (Phase 2 Milestone 2c)

The seller product, stock, offer and bundle screens and the staff Moderation page add new copy (DR-164 to DR-168). None of it reaches shoppers while `marketplaceEnabled` is off.

**Approved by the founder, as written:**

- **Composer and product list (17 December 2026):** every string of the new-product and edit pages, including the state names "Paused by BeautyBOX" (a SUSPENDED product) and "Changes needed" (a REJECTED product), and the plain words "Shop web link", "Product code (automatic)" and "You keep … after 10% BeautyBOX fee" in place of `slug`, `SKU` and basis points.
- **Moderation (17 December 2026):** the three check labels ("A photo clearly shows the ingredient, expiry and batch label.", "No hydroquinone, mercury or unregistered steroids.", "No medical claims."), the words staff are asked to look at (hydroquinone, mercury, steroid, clobetasol, betamethasone, cure, treat), the three seller e-mail and push texts ("Product approved", "Product changes needed", "Product paused"; the staff note is never in the e-mail), the Trusted-seller copy, no e-mail when the system approves a Trusted shop's product, and the staff Moderation labels. The typical wait shown to sellers is "within 1 working day" (founder decision, 16 December 2026).
- **Photo changes after submission (17 December 2026):** messages 1 to 3 as written. Message 4 was replaced: while photos upload, a grey line says "Saving is available when your photos finish uploading."; only after a failure, a red line says "Retry or remove the photos that failed, then save."; and the reason Save is unavailable is shown beside the button. This change shipped with the stock work.
- **Stock (17 December 2026)** and **offers and bundles (18 December 2026):** approved with the fixes listed below.

**Approved fixes, applied by the M2c fix wave on 18 December 2026** (on branch `t3/phase2-m2c`; see the [evidence](TEST-EVIDENCE.md#phase-2-milestone-2c-final-fix-wave--18-december-2026)):

- Photos: a failed photo shows one red message, not two.
- Stock: "Check the adjustment." is now "Enter a valid stock change."; a member of a paused or closed shop sees "Your access to this shop is paused." instead of the add-products message; "Saving stock…" shows only while the request is in flight. The stock control still asks for a reload after a conflict, so its conflict message is unchanged.
- Offers and bundles: an invalid discount says "Enter a discount from 1% to 90%."; a shop that is not approved sees "Your shop needs approval to run offers."; Staff → Offers shows a seller's offer as "Shop offer · <shop name>" with only End now, and Staff → Bundles does the same for a seller's bundle.

**New copy from the fix wave, approved by the founder as written on 18 December 2026** (each string as it appears; none reaches shoppers):

- Seller product list pill and product page: "Approved · not in the shop yet", with one reason: "Add stock to put it in the shop.", "Its photos are being prepared for the shop." or "BeautyBOX has one more step to finish before it goes in the shop."
- Seller approval e-mail and push (replaces the body that said the product was live): "BeautyBOX approved your product. Sign in to your seller account to see whether it is in the shop yet."
- Seller composer, before submitting with a failed photo: "1 photo was not sent. Retry or remove it, then submit." or "<n> photos were not sent. Retry or remove them, then submit."
- Seller offer form: "Choose when the offer ends." (an offer with no end date), "Enter a name for the bundle." (a bundle with no name) and "Choose when it starts." (a cleared start date); the form now shows these instead of the browser's own "Please fill out this field." bubbles. Also the group name "Type of promotion" for the offer or bundle choice, and "Products:" before the product names on a bundle card.
- Seller stock buttons, read by screen readers: "Increase stock for <option>" and "Decrease stock for <option>".
- Staff → Moderation: the tab "Approved", its heading "Approved seller products", its empty text "No seller products are approved yet.", the date label "Decided" (and "Sent" on the pending tab), the shop status "In the shop", "Not in the shop yet" or "Taken out of the shop by staff", the waiting reasons "No stock yet. It goes in the shop on its own when the seller adds stock.", "Its photos are being made ready. It goes in the shop on its own once they are." and "A publication check still fails. Fix it, then publish the product from Staff → Catalog.", and the row link "Pause or send back" (read as "Pause or send back <title>").
- Staff → Moderation product page: "The product has no stock. When it is approved and the seller adds stock, it goes in the shop on its own.", "The product stays out of the shop until these are fixed. Then publish it from Staff → Catalog:" and the blocker line "The seller adds stock in the seller app."
- Staff → Moderation decision: "Keep the note to 500 characters or fewer." for a long note; after a decision with no address to write to, "Product approved. No e-mail was sent: the shop has no address to send it to." or, for a send-back or pause, "Product sent back." or "Product paused." followed by "The seller can see your note in the seller app. No e-mail was sent: the shop has no address to send it to." When an e-mail was queued, the approved wording "The seller has been told" is unchanged.
- Staff → Catalog: the row link "Review in Moderation" (read as "Review <title> in Moderation") on a seller's product.
- Staff vendor page, above a seller's identity document (Task 9): "{N} page, about {X.X} MB. Opening a page is recorded in the audit trail." or "{N} pages, about {X.X} MB. Opening a page is recorded in the audit trail."; for a document promoted before page sizes were recorded, "Uploaded file: {size}, pages may be larger. Opening a page is recorded in the audit trail."
- Seller product page after a resubmission: "Shoppers see this product again once BeautyBOX approves it." now shows only for a product that was in the shop; the title "Changes saved and sent for review" is unchanged.

**Retired:** the Trusted-shop resubmission notice. After staff send a product back, every shop's next change goes to staff review with the standard notice (DR-165, founder decision of 17 December 2026).

**Still needs review before an external seller pilot:**

1. **Legal review of the Rwanda FDA wording.** The criteria text (`FDA_CRITERIA_TEXT` in `src/modules/catalog/moderation-checks.ts`) is the Phase 2 specification's sentence verbatim, and the three check labels follow it. The founder approved the wording; a legal or regulatory reviewer has not. The label-photo check applies to every category until the founder names the categories that need it.
2. **The reviewer's message when an approval waits for photos.** Answered in substance by the fix wave (DR-165 amended, ruling R17): the Approved tab and the product page show "Not in the shop yet" with the reason, including "Its photos are being made ready. It goes in the shop on its own once they are." The founder approved that wording with the list above on 18 December 2026.
3. **Answered on 20 December 2026: the product-decision e-mails need no legal review (DR-169).** The three e-mails ("Product approved", "Product changes needed", "Product paused") keep the wording the founder approved. Item 1, the FDA wording, still needs legal review.

## Phase 2 Milestone 3a copy (staff and shop owners only)

**Approved by the founder on 21 December 2026**, with three edits, from the batch the M3a tasks produced. Shoppers see none of it in M3a. The final fix wave of M3a (21 December 2026, branch `t3/phase2-m3a-final-fix`) put the three edits into the code: the refund-limit, payout amount and collection-fee messages now read "RWF 5,000", and the two replacement sentences are in place. The strings below are the approved wording. Messages that existed before M3a, such as "Only N RWF remains refundable from this payment.", were not part of the batch and keep their old form.

**The three founder edits:**

1. Amounts always read "RWF 5,000" (the project's `formatRwf`), including the refund-limit message, the payout amount messages and the collection-fee cap message.
2. "Nothing more is owed on this refund case." replaces "At most RWF 0 is still owed…" when the refund-limit amount would be 0.
3. "This payout is being reviewed. Resolve the review first." replaces the message for cancelling a payout that is in review.

**Trusted shops (Staff → Vendors, DR-171).** "Products approved without review"; "Faster payout (48 hours after delivery)"; "Trusted guide: 60 days selling, 20 delivered orders, under 5% returned, no product paused in the last 30 days"; "This pause is for a Rwanda FDA reason".

**Record a return (Staff → Orders, DR-172, DR-178).**

- Dialog: "Record a return", "Items returned", "Reason for the return", "What happens to the item". Reasons: "Change of mind (unopened and sealed)", "Faulty", "Damaged", "Wrong item", "Expired". "The item is unopened and sealed". What happens: "Put back on the shelf", "Write off", "Return to the shop". "Collection fee", with the help "Starts at the delivery fee. Lower it, or enter 0, if the rider's collection cost less." "Why this return is accepted late". "Note about the items", with the help "Recorded in the order history."
- Introduction: "Order {reference}. Record what the rider collected and Ops inspected. The refund is worked out by the server and shown before anything is saved."
- Preview: "Refund preview", "Refund to the customer" (always the full amount), "Delivery fee refunded". When an earlier goodwill refund used up the payment, two lines under the total: "Through pawaPay" and "Paid by BeautyBOX directly".
- Buttons and result: "Review refund", "Record return", "Back"; "Return recorded"; the announcement "Return recorded. Refund to the customer: RWF X."
- Order page: "Returns", "No returns recorded.", "Recorded returns", with the columns "Recorded", "Reason" and "Units".
- Screen readers: "One more {product}", "One fewer {product}", "Units of {product} to return", "of {n} that can be returned", "delivered {n}", "already returned {n}".
- When something is wrong: "Choose at least one item to return."; "Enter a whole amount in RWF, or 0."; "At most the delivery fee (RWF X)."; "A change of mind return is accepted only for an unopened, sealed item."; "The 7-day return window has passed. Only an administrator can accept this return, with a reason."; "Only an administrator can accept a return after the return window."; "Give the reason for accepting this return late."; "Add a note about the returned items."; "Your role does not allow recording returns."; "This order's delivery has not been confirmed, so nothing can be returned yet."; "Only a delivered order can have a return."; "This item is not part of the order."; "Each item can be listed once."; "Return at least one unit of each item."; "Only N of this item can still be returned."; "This shop's items were cancelled before delivery, so they cannot be returned."; "Only BeautyBOX's own products can be put back in stock."; "Only a shop's products can go back to the shop."; "This item's stock records cannot take it back. Record it as written off."; "Items from a shop and BeautyBOX items can only be written off together."; "The collection fee must be 0 or more."; "The collection fee can be at most the order's delivery fee (RWF N)."; "This order has no verified payment to refund."

**A shop cancels its part of an order (DR-177).** "This order's payment is not finished yet. Cancel the whole order, or try again once the payment is confirmed."; "You can cancel only your own shop's items."; "Give a reason."; "These items belong to an earlier version of the order."; "This shop's items are already cancelled."; "This order was cancelled."; "These items have already been collected. Handle them through the returns process."; "Only an order on hold for unavailable stock can be resolved here."; and in the order history, "A shop's items were cancelled before pickup: {reason}".

**Refunds (DR-177).** "At most RWF X is still owed on this refund case." and, when X would be 0, "Nothing more is owed on this refund case."

**Shop payouts, for Finance (DR-179).** "This shop already has a payout in progress. Finish or cancel it first."; "Payouts to this shop are on hold."; "This shop has not given a payout destination."; "Finance has not verified the current payout destination."; "The payout destination changed less than 24 hours ago. Try again later."; "The seller changed the payout destination, so the draft payout was cancelled."; "Enter a payout amount of at least RWF 1." and "Enter a whole number of RWF, at least 1."; "The matured balance is below the minimum payout of RWF N.", "The minimum payout is RWF N." and "At most RWF N can be paid out now."; "A different person must approve this payout."; "Only an administrator can approve their own payout."; "Write a note saying why you are approving your own payout."; "Only a draft payout can be approved."; "Approved. Finance sends the money by hand and records the result."; "Enter the transfer reference before marking a payout paid."; "The transfer reference is too long." and "Use at most 120 characters."; "Write a note saying what happened."; "Only Finance or an administrator can handle payouts."; "This payout changed since you opened it. Reload to see the current state."; "Automatic payouts are not switched on"; and, for cancelling a payout that is in review, "This payout is being reviewed. Resolve the review first."

**Not yet covered.** M3a adds no payout screen or route, so the payout messages are not shown to anyone yet; they are approved now so that M3b can use them. The wording of the rest of the payout screens belongs to M3b.

**Awaiting founder approval: two sentences that were not in the approved batch.** Task 6 ships these two sentences in the staff screens; they were not part of the batch the founder approved on 21 December 2026. Until the founder approves or changes them, they stay as written:

1. Staff → Vendors, a shop's page (`src/app/staff/(workspace)/vendors/[sellerId]/page.tsx`, line 75): "Balance has been below zero since {date and time}. Faster payout is removed when money is owed for more than 14 days."
2. Staff → Catalog, the pause decision (`src/components/staff/ModerationDecision.tsx`, line 168): "When ticked while pausing, the shop's “Products approved without review” setting is turned off. Faster payout stays unchanged." Since the final fix wave the question is answered with Yes or No rather than a tick box, so "When ticked" no longer fits; a suggested replacement is "When the answer is Yes, the shop's “Products approved without review” setting is turned off. Faster payout stays unchanged." The code keeps the current sentence until the founder decides.

**Awaiting founder approval: new copy from the final fix wave (21 December 2026).** None reaches shoppers. Until the founder approves or changes them, they stay as written:

1. Staff → Catalog, the pause decision (`src/components/staff/ModerationDecision.tsx`, lines 161 and 165): the two answers "Yes" and "No" to "This pause is for a Rwanda FDA reason". The pause button stays disabled until one is chosen.
2. Refunds, for Finance (`src/modules/refunds/refunds.ts`, controller ruling R20, DR-177): "Approve the refunds owed for returned or cancelled items first.", shown when approving a goodwill refund would leave too little to pay a return or a cancelled shop's items.
3. Shop payouts, for Finance (`src/modules/payouts/payouts.ts`, DR-179): "The payout destination changed after this payout was reserved. Cancel it and reserve a new one.", shown when approving a payout whose shop changed its destination after the payout was reserved. No screen shows it in M3a.
