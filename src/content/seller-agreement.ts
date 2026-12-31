// The BeautyBOX Seller Agreement, version 2026-12-v1 (Phase 2, P2-G1).
//
// Plain English, written from the founder-approved Phase 2 decisions (DR-146 to DR-149, DR-165, DR-170 to
// DR-172, DR-175, DR-176, DR-178, DR-179, DR-185, DR-186, DR-203, DR-204) and from the shop's own approved
// policies (src/content/policies.ts). It is a DRAFT until the founder has approved it and counsel has
// reviewed it (RRA tax and EBM, Rwanda FDA, Law No 058/2021): docs/legal/SELLER-AGREEMENT-REVIEW.md lists
// what each reviewer must confirm. Nothing here is legal advice. Publishing means the module
// src/modules/vendors/agreement.ts lists it under AGREEMENT_VERSION; applications still need the founder
// to switch vendorSignupEnabled on.
//
// A change to any figure below is a change of terms. It needs a new version (DR-175), and
// tests/unit/seller-agreement.test.ts fails until this text and the product settings agree again.
// Browser-safe: no server imports.
import type { SellerAgreement } from "@/lib/seller-agreement";
import { beautybox, businessContact } from "./beautybox";

/** The figures the agreement states. The test ties each one to the setting or rule that enforces it. */
export const AGREEMENT_TERMS = {
  version: "2026-12-v1",
  /** settings.defaultCommissionBps, in percent. */
  commissionPercent: 10,
  /** settings.newVendorPayoutHoldHours. */
  holdHours: 168,
  /** settings.trustedPayoutHoldHours: the hold of a shop with Faster payout. */
  fasterHoldHours: 48,
  /** settings.minPayoutRwf. */
  minPayoutRwf: 5000,
  /** settings.vendorAcceptSlaMinutes: the shop confirms an order within this long. */
  acceptMinutes: 30,
  /** RETURN_WINDOW_HOURS in src/modules/returns/policy.ts. */
  returnWindowHours: 168,
  /** Money owed to BeautyBOX for longer than this removes Faster payout (DR-171). */
  owedDaysFasterPayout: 14,
  /** The notice BeautyBOX gives to close a shop without a serious reason. A call of the draft, for the founder. */
  closeNoticeDays: 14,
  /** Wrong pickup codes before a stop locks (DR-185). */
  pickupCodeAttempts: 5,
  /** Days after which a replaced or rejected identity document is deleted (src/modules/vendors/kyc-purge.ts). */
  replacedDocumentDays: 30,
  /** Days after a shop is closed when its identity documents are deleted (kyc-purge.ts). */
  closedDocumentDays: 90,
} as const;

const T = AGREEMENT_TERMS;
const rwf = (amount: number) => `RWF ${amount.toLocaleString("en-US")}`;
const days = (hours: number) => hours / 24;

/** Worked example for the fee: a RWF 15,000 sale. */
const EXAMPLE_SALE = 15_000;
const EXAMPLE_FEE = (EXAMPLE_SALE * T.commissionPercent) / 100;

export const SELLER_AGREEMENT: SellerAgreement = {
  version: T.version,
  title: "BeautyBOX Seller Agreement",
  sections: [
    {
      heading: "1. About this agreement",
      paragraphs: [
        `1.1 This agreement is between BeautyBOX, ${beautybox.location} ("BeautyBOX", "we", "us"), and the person or business that applies to sell on BeautyBOX ("you"). It covers your shop, your products, your orders and your money on the BeautyBOX marketplace.`,
        "1.2 You accept this agreement by ticking the box at the end of your application. We record the version and the time. We may approve or refuse your application. If we refuse it, we tell you what to fix when we can, and you can apply again. The agreement starts for you when we approve your shop.",
        '1.3 "Your order" means the part of a shopper\'s order that is for your products. A shopper can buy from several shops in one order.',
        "1.4 BeautyBOX's public Terms and Delivery & returns pages are written for shoppers. Between you and us, this agreement decides.",
      ],
    },
    {
      heading: "2. Who can sell",
      paragraphs: [
        "2.1 You must be 18 or older. You sell either as a registered beauty business in Kigali (with an RDB registration and a TIN) or as an individual with a National ID or passport.",
        "2.2 Give true and complete details: your shop name, your pickup address in Kigali, your opening hours, your identity documents and your payout account. Keep them up to date. The name on your payout account must match the name on your National ID or RDB certificate.",
        "2.3 We check who you are and what you sell. We may ask for more documents, including a registration, licence or approval that Rwandan law requires for your products.",
        "2.4 Your shop has one pickup address in Kigali at a time. To move it, enter the new address in Shop settings and confirm it with the code we e-mail you. We then check the new address, and until we confirm it our riders keep collecting from the old one.",
        "2.5 Your seller account is yours alone. Keep your password and security codes private, do not share the account, and tell us at once if you think someone else has used it. You are responsible for what is done with your account.",
      ],
    },
    {
      heading: "3. What BeautyBOX does",
      paragraphs: [
        "3.1 We run the marketplace. We show your shop and products, take the shopper's payment, collect your orders from your pickup address with our own riders, deliver them in Kigali, and look after shopper questions, returns and refunds.",
        "3.2 The shopper pays BeautyBOX once, through pawaPay, for the whole order. BeautyBOX is the merchant of record for that payment. We pay you your share after delivery, as section 6 explains.",
        "3.3 Only BeautyBOX riders collect and deliver orders. Do not hand an order to anyone else, and do not deliver it yourself.",
        "3.4 We do not promise a number of visits, sales or orders. We may change how the marketplace works, including delivery areas, delivery times and how products are shown.",
      ],
    },
    {
      heading: "4. Your products",
      paragraphs: [
        "4.1 Sell only genuine, safe products that you are allowed to sell in Rwanda. Products must not be expired, counterfeit, tampered with or unsafe, and their labels must be intact.",
        "4.2 These are not allowed: products that contain hydroquinone or mercury, steroids that are not registered, and products sold with medical claims (for example, that they treat, cure or prevent a disease). Nothing the law prohibits is allowed.",
        "4.3 For every product, give a clear photo of the label that shows the ingredients, the expiry date and the batch number, together with an accurate title, brand, category, description, price in Rwandan francs (RWF), stock and options such as shade or size. Use your own photos, or photos you have permission to use.",
        "4.4 We review each product before shoppers see it. We usually answer within 1 working day, but we cannot promise it. We may approve a product, ask you to change it, or refuse it. Adding or removing a photo later sends the product back for review.",
        '4.5 If we switch on "Products approved without review" for your shop, your new products go live without review. We may still check, pause or remove any product at any time, and we may ask you for proof, such as a registration or approval. If we pause a product for a Rwanda FDA reason, we remove "Products approved without review" from your shop.',
        "4.6 Keep your stock accurate and never promise what you cannot supply. You set your own prices. You may run offers (percentage discounts) and bundles of two to six of your own products. The app asks you to confirm large discounts so that a typing mistake does not cost you money. A price or offer you have set is the price you must honour on orders placed while it runs.",
        "4.7 Shoppers can review your products and your shop after delivery. Our staff check the written words before they show. Do not write, pay for or ask for false reviews, and do not review your own shop.",
        "4.8 You keep the rights to your logo, photos and descriptions. You give us a free, non-exclusive licence to use your shop name, logo, photos and descriptions to run and promote the marketplace: on our website and apps, in e-mails, in our chat assistant Neza and in our marketing. It lasts while your products are listed, and afterwards for our order records. You promise that you own these or have permission to use them, and that they do not break anyone's rights.",
      ],
    },
    {
      heading: "5. Orders and handover",
      paragraphs: [
        `5.1 When a shopper has paid for an order that includes your products, you get a notice in the seller app. Confirm your order within ${T.acceptMinutes} minutes. Only the minutes when your shop is open count.`,
        `5.2 We remind you at ${T.acceptMinutes / 2} minutes. At ${T.acceptMinutes} minutes BeautyBOX Operations calls your shop. At ${T.acceptMinutes * 2} minutes, if you have still not confirmed, your items are cancelled and refunded to the shopper automatically, and the rest of the order goes ahead. Failing to confirm orders again and again can lead to a pause or suspension. We tell you in the seller app if these times change.`,
        "5.3 If you cannot supply an item, mark it out of stock straight away. The shopper is refunded for it. If that leaves a much smaller order, the shopper may choose to cancel the rest. Repeated out-of-stock cancellations can be treated as a breach of this agreement.",
        "5.4 Pack each order so that the products arrive clean, sealed and undamaged. Pack what the order lists and nothing else. Have it ready when the BeautyBOX rider arrives, during your opening hours.",
        `5.5 The rider tells you a four-digit pickup code. Type it into the seller app to confirm that you handed the order over. Never give an order to someone who cannot say the code. After ${T.pickupCodeAttempts} wrong codes the pickup locks, and Operations then confirms the pickup.`,
        "5.6 If an order is lost or damaged, or its handover is disputed, BeautyBOX Operations decides each case. There is no automatic split. Operations looks at the pickup record, any photos and what the shopper and you tell it, decides who bears the loss, and gives you its reasons. You can ask Operations to look again if you have new information.",
        "5.7 The shopper pays the delivery fee to BeautyBOX. You do not pay it and you do not receive any part of it.",
      ],
    },
    {
      heading: "6. Fees, holds and payouts",
      paragraphs: [
        "6.1 Signing up and listing products are free.",
        `6.2 The standard BeautyBOX fee is ${T.commissionPercent}% of the price the shopper pays for your items in an order. The delivery fee is not part of it. The fee is rounded to a whole franc, with a half rounded up. For example, on a sale of ${rwf(EXAMPLE_SALE)}, the fee is ${rwf(EXAMPLE_FEE)} and you keep ${rwf(EXAMPLE_SALE - EXAMPLE_FEE)}.`,
        "6.3 The fee is all-in. BeautyBOX pays the mobile-money charges for collecting the shopper's payment. There is no charge for signing up, listing products or receiving a payout. The only other amounts that can come out of your balance are the ones in sections 5.6, 6.10, 6.11 and 7.",
        "6.4 We may agree a different fee for your shop. The fee for each order is recorded when the order is placed and shown on the order in the seller app. A later change does not change an order that was already placed.",
        `6.5 When an order is delivered, its earnings are added to your balance in the Money tab. We confirm delivery with our own clock, not a time typed in by anyone. The earnings are held for ${days(T.holdHours)} days (${T.holdHours} hours) from that moment.`,
        `6.6 If we switch on "Faster payout" for your shop, the hold is ${T.fasterHoldHours} hours instead. We decide, and we look at how long you have sold, how many orders you have delivered, how many were returned and whether any product was paused. If you owe BeautyBOX money for more than ${T.owedDaysFasterPayout} days, we switch Faster payout off.`,
        `6.7 We pay out on Tuesdays and Fridays, once the balance that is ready is at least ${rwf(T.minPayoutRwf)}. A smaller balance waits for the next payout day. We pay to the MTN Mobile Money, Airtel Money or bank account you registered, and only after we have checked that it is in your name.`,
        "6.8 When the payout account of an approved shop is changed, we e-mail the shop owner and the shop's contact address at once, a 24-hour wait starts, and BeautyBOX Finance checks the new account before the next payout. If you did not make the change, tell us straight away.",
        "6.9 We may pause payouts to your shop, and your earnings then stay in your balance, while we check a shopper's complaint about an order, while a reset of your two-step verification is in progress, while we check your documents or account details, while we look into a suspected breach or fraud, and while your shop is suspended. While a shopper has an open return request, only the earnings from that order wait for it.",
        "6.10 If your balance falls below zero, for example after a return, your future sales cover it before your next payout. If you stop selling, you must pay us what you owe when we ask, and we may also take it from any money we later owe you.",
        "6.11 You can see a statement of each month in the Money tab, to print or download. It is not a tax invoice. If we pay you too much or too little by mistake, we correct it: we may take an overpayment from later payouts, and we pay you what we owe you.",
      ],
    },
    {
      heading: "7. Returns and refunds",
      paragraphs: [
        `7.1 One returns policy applies to every shop. A shopper can ask for a return for ${days(T.returnWindowHours)} days (${T.returnWindowHours} hours) from the moment we confirm delivery. A change of mind is accepted only for an item that is unopened and sealed. An opened item is accepted only if it is faulty, damaged, wrong or expired. We may accept a later return as an exception, and we write down the reason.`,
        "7.2 Every return goes through BeautyBOX. A rider collects the item, Operations inspects it and records the refund. Then the item goes back to you, or Operations writes it off. Do not refuse a return, and do not contact the shopper about it.",
        "7.3 When we refund a returned item, we take back from your balance what you earned on it: the price less our fee. BeautyBOX does not keep its own fee on a returned item.",
        "7.4 If the item came back for a change of mind, the shopper pays the rider's collection fee, taken from the refund, and the delivery fee is not refunded. You pay nothing more than section 7.3 says.",
        "7.5 If the item came back because it was faulty, damaged, wrong or expired, you pay the rider's collection fee, and the shopper gets the delivery fee of that order back once. When one return covers several shops, the delivery fee is shared between the shops in that return only. A shop with nothing returned does not pay. Operations may decide differently when the fault was not yours, as section 5.6 explains.",
        "7.6 If an order is cancelled before it leaves, the shopper is refunded and you do not earn on the cancelled items.",
      ],
    },
    {
      heading: "8. Shoppers and their information",
      paragraphs: [
        "8.1 BeautyBOX handles all contact with shoppers. You do not see a shopper's name, phone number, e-mail address or address. Do not try to find them, to contact them, or to ask them to buy or pay outside BeautyBOX.",
        "8.2 If you ever learn personal information about a shopper, use it only to complete that order, keep it safe, do not share it, delete it when you no longer need it, and follow Rwanda's Law No 058/2021 on the protection of personal data and privacy. Tell us at once if it is lost or exposed.",
        "8.3 Do not ask a shopper to change or remove a review.",
      ],
    },
    {
      heading: "9. Your information",
      paragraphs: [
        "9.1 We keep details about you and your shop, your identity and business documents, your payout account, your orders and money records, and records of what is done in the seller app. We use them to check who you are, run your shop, pay you, keep the marketplace safe and meet legal duties. Your shop name, logo, banner, neighbourhood, description, products and ratings are shown to the public. Your identity documents, payout account and money records are not.",
        `9.2 Identity and business documents are stored privately. Only authorised BeautyBOX staff can open them, and every opening is recorded. A document that you replace, or that belongs to an application we do not approve, is deleted ${T.replacedDocumentDays} days later. When your shop is closed, we delete your identity documents ${T.closedDocumentDays} days later. We keep a record that they were checked. Other records are kept while your shop is open, and then for as long as Rwandan tax, accounting or anti-fraud law requires.`,
        "9.3 Providers that act for us store and process your information, including Supabase (database and files, in Ireland), Vercel (hosting, in Ireland), Resend (e-mail, in Ireland) and pawaPay (payments). We transfer information outside Rwanda only as Law No 058/2021 allows.",
        `9.4 You can ask to see, correct or delete your information, or to object to its use. We may have to keep some records because the law requires it, and we explain when that is so. To ask, call ${businessContact.phone} or e-mail ${businessContact.email}. If you are not satisfied with our answer, you can complain to the National Cyber Security Authority (NCSA).`,
      ],
    },
    {
      heading: "10. Fair play",
      paragraphs: [
        "10.1 Follow the law, including consumer protection, health, tax and product laws.",
        "10.2 Do not place or arrange orders on your own shop, or ask others to, to raise your ratings or earnings. Do not use BeautyBOX to receive or move money for anyone else.",
        "10.3 Do not sell to BeautyBOX shoppers outside BeautyBOX to avoid the fee.",
        "10.4 Do not misuse the seller app, try to reach another shop's data, or abuse our staff, our riders or shoppers.",
      ],
    },
    {
      heading: "11. Pausing, suspending and closing your shop",
      paragraphs: [
        "11.1 You can pause your shop yourself: in the seller app, open the Shop tab and choose \"Pause my shop\". A paused shop is hidden from shoppers and takes no new orders, and orders that are already paid go on to delivery and payout. You can open it again the same way. We e-mail the owners and the shop's contact address each time. If we paused your shop, only we can open it again.",
        "11.2 We may pause or suspend your shop if you break this agreement or the law, if a product is unsafe or not allowed, if you gave false information, if we suspect fraud, if there are many complaints, if you repeatedly miss orders, or if a regulator or court requires it. A suspended shop is hidden at once, unpaid checkouts stop, orders not yet collected are put on hold, and Operations may cancel your part of an order so that the rest is delivered. Payouts and profile changes are blocked while we look into it. We tell you why and what you can do, unless the law or safety stops us.",
        "11.3 You can close your shop yourself: in the seller app, open Shop settings and choose \"Close my shop\". You type the word CLOSE and enter a code we e-mail to you. You can close it when you have no active orders, your balance is not below zero, the return period of your last delivered order has ended, no shopper has an open return request, and, if we owe you money, you have a payout account that we have checked. Your shop and products are hidden from shoppers at once. Closing is final: a closed shop is not opened again. If you want to sell with us later, you can apply for a new shop with the same account, from your closed shop's page; section 11.4 says when you need our agreement first. You can do that while we are taking applications, once nothing is owed either way, no order is left to finish, no return is still possible or open, and no payout is on its way. It is a new application, and we review it like any other. We pay your remaining balance on the next payout day, even if it is below the usual minimum. Your statements stay available to read, also after you apply again, and we e-mail the owners and the shop's contact address when the shop is closed.",
        `11.4 We may end this agreement and close your shop by giving you ${T.closeNoticeDays} days' notice. We may do it at once for a serious breach, a product that is not allowed, fraud, or when the law or a regulator requires it. Orders that are already paid are completed or refunded as this agreement says, and we settle the money between us. If we closed your shop, or you closed it yourself while that notice was in force, you can apply for a new shop only after we have agreed to it: contact us.`,
        "11.5 Sections 5.6, 6.10, 7, 8, 9, 14 and 15 continue after this agreement ends, for as long as they are needed.",
      ],
    },
    {
      heading: "12. Changes to this agreement",
      paragraphs: [
        "12.1 If we change the fee or any other charge, the hold times, the payout terms or any other term that matters to you, we publish a new version of this agreement and tell you in the seller app and by e-mail. We may correct wording or contact details without a new version when your rights do not change.",
        "12.2 You must accept the new version before your next payout and before you list a new product. Orders placed before keep the terms they were placed under.",
        "12.3 If you do not want to accept a new version, you can close your shop yourself as section 11.3 says, and we pay you what you are owed under the terms you accepted.",
      ],
    },
    {
      heading: "13. Taxes and your business",
      paragraphs: [
        "13.1 You run your own business. You are not an employee, partner or agent of BeautyBOX.",
        "13.2 You are responsible for your registrations, licences and taxes, such as VAT or income tax where they apply to you, and for the receipts or invoices that Rwandan law requires you to issue. You are responsible for the safety, quality and legal compliance of your products, including the rules of the Rwanda Food and Drugs Authority.",
        "13.3 Our statements are not tax invoices. If Rwandan law requires BeautyBOX to issue an invoice or receipt for its fee or for sales made through BeautyBOX, or to withhold or report tax on money paid to you, we will do it and tell you what we need from you.",
      ],
    },
    {
      heading: "14. Responsibility",
      paragraphs: [
        "14.1 You are responsible for your products, including their authenticity, quality, safety, labelling and claims. If a shopper, an authority or anyone else makes a claim because of your products or because you broke this agreement, you deal with it and you cover BeautyBOX's reasonable losses and costs from it.",
        "14.2 We run the marketplace with reasonable care. To the extent the law allows, we are not responsible for lost profit, lost sales, loss of goodwill or indirect loss, or for interruptions we cannot control, such as a network or mobile-money outage.",
        "14.3 Nothing in this agreement limits a responsibility that the law does not allow to be limited, including for fraud, deliberate wrongdoing, death or personal injury.",
      ],
    },
    {
      heading: "15. Disagreements and the law",
      paragraphs: [
        "15.1 Rwandan law governs this agreement.",
        `15.2 If you disagree with us, tell us first (call ${businessContact.phone} or e-mail ${businessContact.email}) and we will try in good faith to settle it. If we cannot, the competent courts of Rwanda decide.`,
      ],
    },
    {
      heading: "16. General",
      paragraphs: [
        "16.1 This agreement, with the rules shown in the seller app, is the whole agreement between you and BeautyBOX about selling on BeautyBOX.",
        "16.2 If a part of it cannot be enforced, the rest still applies. If we do not use a right straight away, we have not given it up.",
        "16.3 You cannot give your shop or this agreement to someone else without our written agreement.",
        `16.4 We contact you in the seller app and at the e-mail address on your account. Keep it working. To reach us, call ${businessContact.phone} or e-mail ${businessContact.email}, ${businessContact.hours}.`,
        "16.5 This agreement is in English.",
      ],
    },
  ],
};
