# Seller Agreement 2026-12-v1: what each reviewer must confirm

**Status: the founder approved the text on 30 December 2026, and stated on 31 December 2026 that the agreement is reviewed and approved and may be revised later for any change (DR-220).** Engineering was not shown written answers to the questions below, so they stay here as the list a later revision should check. Written by engineering from the founder's decisions. It is not legal advice, and engineering has no record that it was reviewed by counsel, the Rwanda Revenue Authority (RRA), the Rwanda Food and Drugs Authority (Rwanda FDA) or a data protection officer. The text to read is [SELLER-AGREEMENT-2026-12-v1.md](SELLER-AGREEMENT-2026-12-v1.md). It is generated from `src/content/seller-agreement.ts`, which is the text sellers will see.

**Nothing opens by merging this.** Applications stay closed until the founder switches `vendorSignupEnabled` on in Staff → Settings. No application has ever been sent, so nobody has accepted a version yet, and the text can still change under the same version. After the first seller accepts, any change of terms is a new version (DR-175).

**Sections 11.3 and 11.4 were reworded on 31 December 2026 (DR-224), after the approval and under the same version.** The founder asked for the "contact us" wording in 11.3 to be fixed and for a decision on whether a shop BeautyBOX closed may apply again. 11.3 now says that a seller who closed their own shop can apply for a new shop from the closed shop's page, and when. 11.4 now says that a seller whose shop BeautyBOX closed, or who closed it while BeautyBOX's notice was in force, can apply only after BeautyBOX has agreed to it. **The founder gave the go-ahead to merge the change on 31 December 2026, after it was described to them; the new sentences themselves are quoted in pull request #143 for them to read.** The version stays `2026-12-v1` because nobody has accepted it: a read-only count on the hosted database on 31 December 2026 at 07:53 UTC found no shop with an accepted version. The same read showed that seller applications are switched on there, so a first acceptance can come at any time. The count was read again at 08:57 and 09:31 UTC that day and was still 0, and once more at 10:42 UTC, immediately before the change was merged at 10:43 UTC ([steps](../DEPLOYMENT.md#beautyboxs-consent-to-a-new-shop-31-december-2026)): still 0. So the reworded 11.3 and 11.4 are part of `2026-12-v1`. From the first acceptance on, any change to the text ships as a new version.

## 1. The founder

Please read the text and answer these. Each is a call that engineering made because no decision covered it.

| # | Call | Section | Why |
| --- | --- | --- | --- |
| 1 | BeautyBOX may close a shop with **14 days' notice** (at once for a serious reason). | 11.4 | A contract needs a number. 14 days matches the "owed for more than 14 days" rule (DR-171). |
| 2 | A seller who will not accept a **new version** can ask to close the shop and is **paid what they are owed** under the old terms. | 12.3 | DR-175 says a seller accepts the new version before the next payout or listing. Without an exit, that would hold a seller's earned money hostage. |
| 3 | The fee is described as **all-in**: no charge to sign up, list or receive a payout. | 6.3 | The spec says "all-in commission". No decision names the cost of sending a payout, so this decides that the seller never pays it. Say if that is wrong. |
| 4 | BeautyBOX may use a shop's name, logo, photos and descriptions **in its own marketing**, free of charge. | 4.8 | Marketplaces need this. Say if you want it limited to the site and apps. |
| 5 | The seller **covers BeautyBOX's losses** from claims about their products, and BeautyBOX has **no money cap** on its own liability beyond the usual exclusions. | 14 | Common, but counsel should shape it. |
| 6 | **Rwandan law and the courts of Rwanda**, after a first attempt to settle. | 15 | Matches the approved shop Terms. Counsel may prefer mediation or arbitration first. |
| 7 | No selling to BeautyBOX shoppers **outside BeautyBOX to avoid the fee**. | 10.3 | The spec wants to prevent this ("disintermediation"). |
| 8 | A seller who **stops selling must repay** a balance below zero when asked. | 6.10 | The spec blocks closing with a negative balance but does not say what happens if a seller disappears. |
| 9 | English only. | 16.5 | The shop's French policy text is partial. A French and Kinyarwanda version is a later task. |
| 10 | The contracting party is written as "BeautyBOX, Silverback Mall, Kicukiro, Kigali, Rwanda", as in the approved shop Terms. | 1.1 | **Please give the registered company name, TIN and address**, and decide whether they belong here. |

Corrections made while writing:

- The four main points on step 4 said "48 hours for trusted sellers". Since DR-171 the 48 hours belongs to the **Faster payout** setting, not to every trusted shop. The summary now says "48 hours for shops with faster payout". Please approve this wording together with the text.
- The spec said unapproved applications' documents are deleted after 90 days. The built job deletes a **replaced or rejected** document after **30 days**, and a **closed shop's** documents after **90 days**. The agreement states what the job does (9.2). A unit test fails if the job and the text disagree.

## 2. Counsel, and the RRA tax and EBM review (P2-G1)

1. **Merchant of record (3.2, 6, 13).** The text says the shopper pays BeautyBOX and BeautyBOX pays the seller its share after delivery (DR-170). Please confirm the legal shape (merchant of record, commercial agent or consignment), who owns the goods at each step, and what BeautyBOX may say about it.
2. **Receipts and invoices (13.3).** Who issues the electronic billing machine (EBM) receipt to the shopper, who issues an invoice for BeautyBOX's fee, and whether BeautyBOX must withhold or report tax on payouts to sellers. The text only says that BeautyBOX will do what the law requires and tell the seller what it needs. Please replace it with the real rule.
3. **VAT on the fee and on the sale.** The text says nothing about whether "10%" includes VAT. 6.2 must say.
4. **Individuals without a TIN.** 2.1 lets an individual sell with a National ID or passport. Please confirm that is allowed, and what tax rules apply to them.
5. **The seller's liability (14), the notice period (11.4) and the exclusion of indirect loss (14.2).**
6. **Lost or damaged goods (5.6).** Founder decision: Operations decides each case, with no automatic split. Please check the wording is enforceable.
7. **Payouts held for a complaint, a review or a suspension (6.9).** Please check that holding earned money is permitted on these terms.
8. **Governing law and disputes (15).**

## 3. Rwanda FDA and product rules (4)

The criteria in 4.2 are the spec's text: label photo, no hydroquinone, no mercury, no unregistered steroids, no medical claims (DR-165). Counsel or a regulatory adviser should confirm (DR-169 says this wording still needs review before an outside pilot): what registration or notification Rwanda requires for cosmetics, whether the list is complete, and whether "medical claims" needs a definition.

## 4. Data protection officer and the National Cyber Security Authority (NCSA) (9)

Section 9 is the only place the seller's own data is described. The public Privacy page covers shoppers only. Please confirm that 9 is enough for sellers, or write a separate seller notice. Check the overseas transfer wording (9.3) against the authorisation that Law No 058/2021 requires.

## 5. pawaPay and the Bank of Rwanda (BNR)

Merchant of record needs pawaPay's confirmation and a lawyer's or accountant's before real money moves (DR-170). Nothing in this agreement changes that gate: M3b stays blocked until both arrive. If either says no, the fallback is consignment, which means a new version of sections 3, 6 and 13.

## 6. What the text leaves out because the product does not do it yet

Nothing is left on this list. The four things it held are now built and promised: the notice to the shop when a payout account changes, in 6.8 (DR-212), the security code for moving the pickup address, in 2.4 (DR-213), the owner's own pause of the shop, in 11.1 (DR-214), and the owner closing the shop, in 11.3 and 12.3 (DR-215). The notices go to the owner's sign-in e-mail and to the shop's contact e-mail. Both may be the same inbox that receives the security code, so they protect against a stolen sign-in, not a stolen mailbox; a separate channel such as SMS waits for SMS, DR-057. For 2.4 the code is not the only check: BeautyBOX Operations looks at the new address before riders are sent to it, and until then riders keep going to the old one. Founder: if you want the code alone, Operations' step is the part to remove. A pause needs no code: it hides the shop, moves no money and is undone with one tap, and the owners and the contact address are told each time. A pause BeautyBOX set cannot be undone by the shop. Closing is stricter: the owner types the word CLOSE and enters an e-mailed code, and it is refused while the shop has orders to finish, a balance below zero, a return period still running, an open return request, or money to be paid and no payout account that Finance has checked. A closed shop is hidden from shoppers at once, its identity documents are deleted 90 days later, its balance is paid out in full on the next payout day (the RWF 5,000 minimum does not apply), and its owner can still read the money and statements. Closing is final: BeautyBOX staff have no way to open a closed shop again. One thing for the founder: the closed shop's sign-in stays tied to the closed shop, so the same sign-in cannot start a new shop yet. The agreement's 11.4 says "we may close your shop": an administrator now does that from the staff shop page, after 14 days' notice (recorded and e-mailed to the owners and the contact address) or at once for one of the four reasons the text lists, and BeautyBOX pays the shop what it owes once Finance has checked its payout account (DR-216). The text of 11.4 is unchanged.)

If you want something else promised, build it first.

## 7. Where each fact comes from

| Fact in the text | Source |
| --- | --- |
| Free sign-up, 10% fee, 7-day and 48-hour holds | DR-148, DR-171, DR-176; `prisma/schema.prisma` defaults |
| Payouts on Tuesdays and Fridays, minimum RWF 5,000 | Spec §4.3.E, DR-179, `minPayoutRwf` |
| Confirm within 30 minutes, reminder at 15, call at 30, cancel at 60 | DR-175, DR-186 |
| Pickup code, five wrong tries | DR-185 |
| Returns: 7 days, sealed for a change of mind, who pays the collection fee and delivery refund | DR-172, DR-178, `src/modules/returns/policy.ts` |
| Operations decides lost or damaged goods | DR-175 |
| Open return request holds back only that order | DR-203 |
| New version accepted before the next payout or listing | DR-175 |
| Product rules and review | DR-165, DR-171, `moderation-checks.ts` |
| Payout account in the seller's name, 24-hour wait, Finance check | Spec §4.3.A, DR-179, `payouts/destination.ts` |
| Contact details and "Silverback Mall" | `src/content/beautybox.ts`, approved shop Terms |

## 8. After approval

1. The founder approved the text on 30 December 2026. Counsel's changes, if any, are made in `src/content/seller-agreement.ts`.
2. Run `npm run agreement:export` to refresh the readable copy. A unit test fails while it is out of date.
3. If the text changes after the first seller has accepted, add a new version instead: add the new text to `PUBLISHED` in `src/modules/vendors/agreement.ts`, move `AGREEMENT_VERSION` to it, update `AGREEMENT_SUMMARY_VERSION`, and keep the old text so that what each seller accepted can still be read.
4. The founder switches `vendorSignupEnabled` on only after P2-G1 is closed.
