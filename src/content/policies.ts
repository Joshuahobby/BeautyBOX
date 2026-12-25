// Complete staging drafts, created with the owner's authorization from the Phase 1
// brief/FSD and current implementation. Publication still depends on the existing
// policiesApproved setting. See docs/CONTENT-REVIEW.md for facts and proposals.
// Reviewed and completed 2026-11-24 against Rwanda's Law No 058/2021 on personal
// data protection (DR-058); that review is not legal advice.
import { beautybox, businessContact } from "./beautybox";

const CONTACT = `call ${businessContact.phone} or e-mail ${businessContact.email}, ${businessContact.hours}`;

export type PolicyTopic = "delivery-returns" | "terms" | "privacy";

type Policy = {
  title: string;
  sections: { heading: string; paragraphs: string[]; language?: "en" | "fr" }[];
};

/**
 * The policy for a /help/<topic> segment; inherited names such as "constructor" are not topics. Pass
 * `accounts`, `returnRequests` or `reviews` as true only while that switch is on: the policies then also
 * explain it. `requestsKept` and `reviewsKept` say that the switch has been on before: the privacy policy goes on
 * saying what we keep. With all of them off this is the approved policy itself.
 */
export type PolicySwitches = { accounts?: boolean; returnRequests?: boolean; reviews?: boolean; requestsKept?: boolean; reviewsKept?: boolean };
export function policyFor(
  topic: string, { accounts = false, returnRequests = false, reviews = false, requestsKept = false, reviewsKept = false }: PolicySwitches = {},
): Policy | null {
  if (!Object.hasOwn(POLICIES, topic)) return null;
  if (topic === "delivery-returns" && returnRequests) return RETURNS_WITH_REQUESTS;
  if (topic !== "privacy") return POLICIES[topic as PolicyTopic];
  const approved = accounts ? PRIVACY_WITH_ACCOUNTS : POLICIES.privacy;
  const kept = { returnRequests: returnRequests || requestsKept, reviews: reviews || reviewsKept };
  return kept.returnRequests || kept.reviews ? privacyWith(approved, kept) : approved;
}

export const POLICIES: Record<PolicyTopic, Policy> = {
  "delivery-returns": {
    title: "Delivery & returns",
    sections: [
      {
        heading: "Delivery in Kigali",
        paragraphs: [
          "BeautyBOX fulfils orders from its own shop in Kigali. Delivery is available within the service area supported at checkout. Confirm your location and a reachable delivery phone number before requesting a delivery fee.",
          "Delivery is priced by distance from our shop to your confirmed destination. The delivery fee and full order total are shown before payment. A changed destination or basket may require a new quote, which you can review before paying. We do not add an undisclosed delivery charge after payment.",
          "Add an accurate entrance pin, a useful landmark and any access instructions. Orders are prepared according to the operating arrangements and delivery window shown for the order. If a fee or delivery window cannot be confirmed, we will not replace it with an invented promise. Check your private order page for progress; it does not provide live rider tracking.",
        ],
      },
      {
        heading: "Changes and unsuccessful delivery",
        paragraphs: [
          "If you need to change an address after payment, contact support with your order reference promptly. We will check whether the order has been handed to a rider and explain the available options before agreeing a change.",
          "If delivery cannot be completed, keep your delivery phone reachable and check your order page. Any new delivery arrangement or additional charge must be explained and agreed before proceeding; it is not an automatic second debit.",
        ],
      },
      {
        heading: "Requesting a cancellation",
        paragraphs: [
          "Open your private order page and choose Ask to cancel this order, or use the support details on our Help page. We review the request against the order's fulfilment status. Sending a request does not cancel the order by itself.",
          "Where cancellation is accepted after a verified payment, any refund is reviewed against that payment. If payment is still pending, we continue checking the existing transaction rather than asking you to pay again.",
        ],
      },
      {
        heading: "Damaged, incorrect or defective products",
        paragraphs: [
          `Contact support as soon as you notice a problem: ${CONTACT}. Give your order reference and a description of what happened. Keep the item and its packaging, and provide photos where useful. We will review the issue and explain the appropriate next step, which may include a replacement, return or refund.`,
          "Do not send products back before receiving return instructions. We inspect returned goods before deciding whether they can be restocked. No substitute product is sent without your agreement.",
        ],
      },
      {
        heading: "Change-of-mind returns",
        paragraphs: [
          "For a change-of-mind return, contact us within seven days of delivery: 7 times 24 hours from the moment the delivery is confirmed. The item must be unused, unopened and in its original packaging with seals and labels intact. We will explain the return arrangement and any return-delivery cost before you decide whether to proceed.",
          "Opened cosmetics and other hygiene-sensitive products are not eligible for a change-of-mind return. This does not remove any rights that apply to damaged, incorrect or defective goods. These return arrangements remain subject to applicable consumer rights.",
        ],
      },
      {
        heading: "Payments and refunds",
        paragraphs: [
          "Available payment methods are shown at checkout. Mobile-money payments are processed through pawaPay. Approve the request in your provider's prompt on your phone; BeautyBOX never asks for your wallet PIN.",
          "An accepted payment request is not yet a confirmed payment. If a payment remains pending or your wallet was debited without confirmation, use the existing payment page to check its status before attempting another payment.",
          "Approved refunds follow the original transaction and the payment provider's supported process. The private order page shows refund progress. A refund is marked complete only after confirmation; provider processing time can vary. Use the Help page if the displayed status and your wallet activity do not match.",
        ],
      },
    ],
  },
  terms: {
    title: "Terms",
    sections: [
      {
        heading: "Shopping with BeautyBOX",
        paragraphs: [
          `The seller is BeautyBOX, ${beautybox.location}. To reach us, ${CONTACT}.`,
          "These terms describe purchases from the BeautyBOX shop in Kigali, Rwanda. BeautyBOX handles the products, basket and fulfilment offered through this storefront. Supplier arrangements are managed by BeautyBOX and do not create separate customer deliveries.",
          "You can check out as a guest. Provide accurate recipient details, a reachable delivery number and a confirmed destination. Keep your private order page confidential because it provides access to your order information.",
        ],
      },
      {
        heading: "Products, options and prices",
        paragraphs: [
          "Read the product description and choose the required shade, size or other option before adding it to your cart. Prices are shown in Rwandan francs (RWF). The cart and checkout recheck current prices and availability before payment.",
          "Products in a cart are not a promise of unlimited stock. If availability or price changes, review the updated basket before proceeding. We do not substitute a different product or option without your agreement. Images identified as illustrative are examples, not verified photographs of BeautyBOX stock.",
        ],
      },
      {
        heading: "Ordering and payment",
        paragraphs: [
          "Review the products, delivery destination, delivery fee and full total before authorizing payment. Only the payment methods currently offered at checkout can be used. Your paying phone may differ from the delivery phone.",
          "A payment request being accepted by a provider does not mean collection succeeded. Order confirmation follows verified payment. If an availability issue needs resolution after payment, BeautyBOX will show the relevant order status and review the appropriate next step with you.",
          "An order receipt is available for a verified paid order. It should not be treated as a tax invoice unless it is expressly identified as one. Never share a mobile-money PIN with BeautyBOX or anyone claiming to act for the shop.",
        ],
      },
      {
        heading: "Delivery, cancellation and returns",
        paragraphs: [
          "Coverage and delivery charges depend on the confirmed destination and supported parcel. Review the delivery and returns policy for address changes, cancellation requests, unsuccessful delivery and return arrangements. No undisclosed delivery fee is added after payment.",
          "Contact support using the details on our Help page and provide your order reference. Keep useful payment or delivery information, but do not send your wallet PIN or publicly share the private order link.",
        ],
      },
      {
        heading: "Questions and your rights",
        paragraphs: [
          "If something goes wrong, explain the issue through the available support channel so BeautyBOX can investigate the order and proposed resolution. Payment, fulfilment and refund records are checked before a financial status is marked complete.",
          "These terms are intended for BeautyBOX purchases in Rwanda and are governed by the laws of Rwanda. They do not exclude rights that apply under relevant law, including consumer protection law. Updates to the shop's published terms do not silently change the recorded contents or total of an existing order.",
        ],
      },
    ],
  },
  privacy: {
    title: "Privacy",
    sections: [
      {
        heading: "Who we are",
        paragraphs: [
          `BeautyBOX, ${beautybox.location}, decides how the personal information used by this shop is handled (the data controller). For any privacy question or request, ${CONTACT}.`,
          "This notice explains what we collect when you shop, why, who receives it, where it is stored, how long we keep it and the rights you have under Rwanda's Law No 058/2021 on the protection of personal data and privacy.",
        ],
      },
      {
        heading: "Information used to handle your order",
        paragraphs: [
          "BeautyBOX uses the information you provide to operate the shop and handle your purchases: recipient name, delivery phone, e-mail address if you choose to give one, delivery pin and instructions, products and options, order and payment references, paying phone where needed, and support or return information you choose to provide.",
          "A guest session connects your browser with its cart, checkout and private order access. The site uses essential session cookies for these functions only; it does not use advertising or tracking cookies. This checkout does not require a customer account. BeautyBOX never collects your mobile-money PIN.",
        ],
      },
      {
        heading: "Shopping on this device",
        language: "en",
        paragraphs: [
          "When you use offline shopping, this device can keep recently viewed products for up to 7 days, their images for up to 30 days and your cart and unsent edits for up to 30 days. Other people using the same browser may see them. Prices and stock are checked again online. We keep the files needed to open the app until it updates.",
          "App settings lets you clear downloaded products and images without losing cart changes. You can also discard pending changes. Clearing all site data in your browser removes saved preferences, downloads and unsent edits, and may sign you out of private order tracking.",
          "We remember the app language, installation status, visits and when you dismiss an invitation. To check an interrupted payment, we may save a random request fingerprint. It cannot authorize a payment or open an order. The offline shop does not save checkout forms, payment responses, private orders or chat messages.",
          "If you enable alerts for an order, we store an encrypted browser subscription and your chosen language. Your browser’s push service delivers encrypted updates. Notifications may appear on the lock screen. Opening one still requires access to the order.",
          "Turn alerts off in App settings or block notifications in your browser. Reconnect to finish unsubscribing. We stop order alerts after delivery or cancellation, when access ends or when you unsubscribe. We use these alerts only for order updates.",
        ],
      },
      {
        heading: "Achats sur cet appareil",
        language: "fr",
        paragraphs: [
          "En mode hors ligne, cet appareil peut conserver les fiches consultées pendant 7 jours, les images pendant 30 jours et le panier et ses modifications en attente pendant 30 jours au maximum. Toute personne utilisant le même navigateur peut les voir. Les prix et les stocks sont vérifiés en ligne. Les fichiers nécessaires à l’ouverture de l’application restent disponibles jusqu’à sa mise à jour.",
          "Dans les réglages de l’application, vous pouvez effacer les fiches et les images sans perdre vos modifications du panier, ou supprimer les modifications en attente. Effacer toutes les données du site dans le navigateur supprime les préférences, les téléchargements et les modifications non envoyées. Vous risquez aussi de perdre l’accès au suivi privé de vos commandes.",
          "Nous mémorisons la langue, l’état de l’installation, les visites et le moment où vous fermez une invitation. Pour vérifier un paiement interrompu, nous pouvons conserver l’empreinte d’une requête aléatoire. Elle ne permet ni de payer ni de consulter une commande. La boutique hors ligne ne conserve ni les formulaires de commande, ni les réponses de paiement, ni les commandes privées, ni les conversations.",
          "Si vous activez les alertes pour une commande, nous enregistrons votre abonnement chiffré et la langue choisie. Le service de notifications de votre navigateur transmet les messages chiffrés. Ils peuvent apparaître sur l’écran verrouillé. L’accès à la commande reste protégé.",
          "Désactivez les alertes dans les réglages de l’application ou bloquez les notifications dans votre navigateur. Reconnectez-vous pour terminer la désinscription. Les alertes cessent après la livraison, l’annulation, la fin de votre accès ou la désinscription. Elles servent uniquement au suivi de commande.",
        ],
      },
      {
        heading: "Why we may use it",
        paragraphs: [
          "We use order information because it is needed to perform the purchase you ask for: checking availability, quoting and agreeing delivery, verifying payment, preparing and delivering the order, providing private status updates and handling cancellations, returns and refunds.",
          "We keep payment, refund and order records because the law requires business and tax records. We use limited technical information, such as rate limits and security logs, in our legitimate interest in keeping the shop and customers' payments safe. Browser location is used only if you allow it, and you can withdraw that permission at any time in your browser.",
          "We do not sell your information, use it for advertising or make decisions about you by automated means alone.",
        ],
      },
      {
        heading: "Location and optional maps",
        paragraphs: [
          "Browser location permission is optional. You can search for a place or enter the destination manually instead. A confirmed location is used to check coverage, calculate delivery and fulfil the order.",
          "When Google place search, routing or an optional street-map preview is enabled, the relevant location request is sent to Google to provide that feature. A street-map preview loads only when requested. Denying browser location permission does not prevent manual destination entry.",
        ],
      },
      {
        heading: "Neza, the chat assistant",
        paragraphs: [
          "Neza is BeautyBOX's chat assistant. It answers questions about the shop, finds products, and helps you check an order or reach our team. Using it is optional: shop search, the Help page and our team work without it.",
          "When you send a message, Neza sends it to an AI service together with the earlier messages of the same chat, the language you chose and BeautyBOX's published shop information, so it can write a reply and search the shop. It does not send your name, address, orders or payment details. A message that contains a phone number, e-mail address, link, order reference or PIN is not sent: Neza answers it with fixed wording, and earlier messages like that are left out of what is sent.",
          "Product details, prices and stock always come from BeautyBOX, not from the AI service. BeautyBOX checks each reply before it is shown and replaces it if it contains a link, or a number or e-mail address that is not in BeautyBOX's own information. Neza does not give health or legal advice or handle requests about your personal data; it points you to the right place instead. To check an order, Neza shows a form whose details go to BeautyBOX only, never to the AI service.",
          "Messages are sent through OpenRouter to Anthropic, or to Google if Anthropic is unavailable. We use only services that are set up not to keep your messages and not to use them to train AI. BeautyBOX does not keep the text of your messages either: the conversation stays in your browser tab until you close the tab or start a new chat, and we record only that a message was sent, its language and its cost.",
        ],
      },
      {
        heading: "Who receives it",
        paragraphs: [
          "Necessary information is handled by authorized BeautyBOX staff and by providers acting for us under their data-processing terms: pawaPay and your mobile-money network (MTN or Airtel) for payment, Vercel for website hosting, Supabase for the database and photo storage, Resend for order e-mails, Google for place search and routing when enabled, OpenRouter, Anthropic and Google for Neza chat messages, and our delivery rider for fulfilment. The rider receives only what is needed to deliver, not your payment or support history.",
          "If you give an e-mail address at checkout, we e-mail your order confirmation, delivery and refund updates and private order links to it, through Resend. An e-mail address is optional: without one there is no e-mailed confirmation or private link, and you reopen the order from the browser where you placed it or with our help by phone. We do not use your e-mail address for marketing. Order updates are also shown on your private order page. We do not send SMS yet; this notice will name the SMS provider before any SMS is sent.",
          "We disclose information to public authorities only where the law requires it.",
        ],
      },
      {
        heading: "Where it is stored",
        paragraphs: [
          "Our database is hosted by Supabase in the European Union (Ireland), our website runs on Vercel servers in Ireland, and Resend sends our e-mail from its European Union (Ireland) region. Google may process location requests outside Rwanda. Neza chat messages are processed by OpenRouter, Anthropic and Google, mainly in the United States, without being kept. BeautyBOX stores and transfers personal information outside Rwanda only as Law No 058/2021 permits, including the authorization it requires, and only with providers bound to protect it.",
        ],
      },
      {
        heading: "How long we keep it",
        paragraphs: [
          "Order, payment and refund records are kept for as long as Rwandan tax and accounting law requires. Delivery details, support messages and return information are kept only as long as needed to complete the order and deal with any claim about it, then deleted or anonymised. A deletion request may require some records to be retained; BeautyBOX will explain the reason when responding.",
        ],
      },
      {
        heading: "Keeping information safe",
        paragraphs: [
          "Connections to the shop are encrypted, payer phone numbers are stored encrypted, and staff access is limited by role and protected by an authenticator app. Keep your private order link confidential and use the site's access-link process when opening an order on another device.",
          "If a breach of personal data is likely to affect you, we will tell you and the National Cyber Security Authority as the law requires. If you believe an order link or personal information has been exposed, contact us straight away, without sending a wallet PIN.",
        ],
      },
      {
        heading: "Your rights",
        paragraphs: [
          "You can ask to see the personal information we hold about you, to correct it, to delete it, to restrict or object to its use, and to receive it in a form you can pass to someone else. You can also object to decisions made by automated means alone. Include your order reference where relevant; we may need to verify your connection to an order before disclosing or changing information.",
          `To use these rights, ${CONTACT}. We answer without charge. If you are not satisfied with our answer, you can complain to the National Cyber Security Authority (NCSA), Rwanda's data protection supervisory authority.`,
          "This notice covers the shop's ordering experience. The opening-day notification list has its own privacy notice and consent flow. Joining that list is separate from buying products and is not a condition of checkout. We will update this notice when our processing changes and show the date of the latest version. Last updated: 13 December 2026.",
        ],
      },
    ],
  },
};

// Approved by the founder on 25 December 2026 (Phase 2 M4a, DR-199 to DR-202, DR-206).
// The privacy policy above, with what an account adds. Nothing of this is shown while accounts are off.
const ACCOUNT_SECTION: Policy["sections"][number] = {
  heading: "Your account, if you create one",
  paragraphs: [
    "You can create an account with your e-mail address and a 6-digit code we send to it. There is no password. An account holds your e-mail address, your name, your favourite products, which orders you saved to it and up to 5 delivery addresses. A saved address holds the name you give it, the recipient's name and phone, the exact place on the map, the landmark and your instructions for the rider.",
    "If you sign in with Google, Google gives us your e-mail address and your name. We put that name on a new account automatically; you can change or remove it on your account page. The account then also holds the reference that connects it to Google. We do not receive your Google password.",
    "We use this information only to give you the account you asked for: to sign you in, show your orders, fill in a saved address at checkout and keep your favourites. We do not use it for marketing.",
    "Cloudflare runs a security check in your browser when you sign in, to make sure that a person and not a program is asking. It sees technical details such as your network address and browser, not your code.",
    "You stay signed in for 30 days on each device, or until you sign out. You can sign out of all devices at once from your account page. A sign-in code works once and for 10 minutes. To send it, we store the address you typed, and we keep that address until about a day after the code has expired, even if you never create an account.",
    "Accounts use a few essential cookies: bb_account keeps you signed in for 30 days, bb_account_hint also lasts 30 days and tells the page that it can ask who is signed in, bb_code ties a code to the browser that asked for it for 10 minutes, and bb_known remembers for 180 days that you have signed in on this browser before, so that other people's wrong tries do not lock you out. If you choose Google, three more cookies protect that sign-in while it is under way. None of them is used for advertising or tracking.",
    "When a sign-in ends, we keep the record of it for 30 more days and then delete it. We also keep a record of important account actions, such as creating the account, signing in and out, saving an order or an address, connecting Google and deleting the account, so that we can look into misuse. That record does not contain your e-mail address, your name or a delivery address. We have not set a date for deleting this record of account actions.",
    "You can delete your account from your account page when your saved orders and any refunds are finished. We then delete your e-mail address from the account, your name, the Google connection, your saved addresses, your favourites and every sign-in. Your orders stay, with a record that each once belonged to an account that no longer exists, because tax law requires us to keep order records. An order keeps the delivery and contact details it was placed with for as long as the section on how long we keep information says.",
  ],
};

/** Each change: the words of the policy above, and what they become. */
const WITH_ACCOUNTS: [string, string][] = [
  ["This checkout does not require a customer account.", "Accounts are optional: you can always buy as a guest, without one."],
  ["Resend for order e-mails, Google for place search and routing when enabled,", "Resend for order e-mails and account codes, Google for place search and routing when enabled and for Google sign-in if you choose it, Cloudflare for the security check when you sign in,"],
  ["and only with providers bound to protect it.", "and only with providers bound to protect it. Account information is kept in the same database."],
  ["for as long as Rwandan tax and accounting law requires. Delivery details,", "for as long as Rwandan tax and accounting law requires. Account information is kept until you delete your account. Delivery details,"],
  ["Last updated: 13 December 2026.", "Last updated: 24 December 2026."],
];

const PRIVACY_WITH_ACCOUNTS: Policy = {
  ...POLICIES.privacy,
  sections: POLICIES.privacy.sections.flatMap((section, index) => {
    const changed = {
      ...section,
      paragraphs: section.language === "fr" ? section.paragraphs : section.paragraphs.map((text) => WITH_ACCOUNTS.reduce((now, [from, to]) => now.replace(from, to), text)),
    };
    return index === 0 ? [changed, ACCOUNT_SECTION] : [changed];
  }),
};

// Approved by the founder on 25 December 2026 (Phase 2 M4b, DR-203, DR-204 and DR-206).
// How to ask for a return is shown only while return requests are on. The privacy sections stay once their switch
// has been on, because requests and reviews stay too. The rules of a return do not change; only where to ask does.
const RETURNS_WITH_REQUESTS: Policy = {
  ...POLICIES["delivery-returns"],
  sections: POLICIES["delivery-returns"].sections.flatMap((section) => {
    if (section.heading !== "Change-of-mind returns") return [section];
    return [
      {
        heading: "Asking for a return on your order page",
        paragraphs: [
          "Once your order is delivered, you can ask for a return on your private order page, within seven days of delivery. The page shows the last day and time. Choose Ask for a return, the items and the reason. You do not need an account. A request does not start a refund by itself: we review it, and our answer is on the same page.",
          "If you changed your mind, the item must be unopened and sealed, and you pay for the collection. The page shows the most it can cost before you send the request; it is never more than the delivery fee of your order. If an item is damaged, incorrect, defective or expired, you do not pay for the collection, and we also pay back the delivery fee of the order, once.",
          "We contact you to arrange the collection. Keep the item and its packaging until then. The refund on the page is an estimate: we confirm the amount after we check the items. You can cancel a request until we have received a part of it, and you can ask up to five times for one order.",
          "You can always contact support instead. If something is wrong with an item and the seven days have passed, contact support too.",
        ],
      },
      {
        ...section,
        paragraphs: section.paragraphs.map((text) => text.replace("contact us within seven days of delivery", "ask on your order page or contact us within seven days of delivery")),
      },
    ];
  }),
};

const RETURN_REQUEST_SECTION: Policy["sections"][number] = {
  heading: "If you ask for a return",
  paragraphs: [
    "When you ask for a return on your order page, we keep these details with the order: the items and how many, the reason, whether an item you no longer want is still sealed, what you write, our answer and the dates. Please write only what we need to know about the items.",
    "We use them to answer you, collect the items and work out your refund. BeautyBOX staff who handle orders and support can read your request. While it is open, the shop that sold the item sees only an amount that waits for a return request. It does not see who asked, the reason or what you wrote. E-mails about the return do not repeat your words or our answer. When we answer, the e-mail has a link to your order page. Whoever can open that page can read the request, so keep its link private.",
    "Your request stays with the record of your order. We erase what you wrote, and our message to you, 12 months after the request is closed.",
  ],
};

const REVIEW_SECTION: Policy["sections"][number] = {
  heading: "If you write or report a review",
  paragraphs: [
    "With an account, you can review a product or a shop after it is delivered. We publish a review only because you ask us to. Everybody can see its stars, the month you wrote it and the words Verified purchase. Your words, and a name if you choose one, show after our staff have read them. We never show your e-mail address, the name on your account or your order.",
    "Our staff can see which order a review belongs to. We check the words for phone numbers, e-mail addresses, links and order numbers, because they do not belong in a review. To keep reviews honest, we compare the e-mail address and any Google connection of your account, and the e-mail address and phone numbers of the order, with those of the shops on BeautyBOX.",
    "You can change a review for 90 days after delivery, and remove it on your order page also after that. When you remove it, we erase your words and the name, and the stars no longer count. We keep an empty record of it, so that a review our staff took away cannot come back.",
    "If you delete your account, we erase the words and the name of your reviews. The stars stay and still count in the rating of the product or the shop, without your name or your e-mail address.",
    "Anybody can report a review. We keep the reason, the date and a code worked out from your network address, so that one person's reports of a review count once. The code does not show the address. Only our staff see reports. We delete a report 90 days after our staff have dealt with it, or after the review was removed.",
  ],
};

/** The privacy policy, with or without accounts, and what return requests and reviews add to it. */
function privacyWith(policy: Policy, { returnRequests, reviews }: { returnRequests: boolean; reviews: boolean }): Policy {
  const change = (text: string) => {
    const dated = text.replace(/Last updated: \d+ December 2026\./, "Last updated: 25 December 2026.");
    if (!returnRequests) return dated;
    return dated
      .replace("delivery and refund updates and private order links", "delivery, return and refund updates and private order links")
      // The request itself stays; its section says when the words go.
      .replace("Delivery details, support messages and return information are kept", "Delivery details and support messages are kept")
      .replace("then deleted or anonymised.", "then deleted or anonymised. A return request stays with the record of your order.")
      .replace("when your saved orders and any refunds are finished.", "when your saved orders, returns and any refunds are finished.");
  };
  const added = [...(returnRequests ? [RETURN_REQUEST_SECTION] : []), ...(reviews ? [REVIEW_SECTION] : [])];
  // Before what the app keeps on a device, so after the order and, while accounts are on, the account.
  const at = policy.sections.findIndex((section) => section.heading === "Shopping on this device");
  const sections = policy.sections.map((section) => (section.language === "fr" ? section : { ...section, paragraphs: section.paragraphs.map(change) }));
  return { ...policy, sections: [...sections.slice(0, at), ...added, ...sections.slice(at)] };
}
