import { promiseSentence } from "@/lib/delivery-promise";

// The Help page's frequently asked questions. Shared by the Help page and by Neza's shop
// knowledge (DR-113), so Neza answers from exactly what the page shows.

export type FaqCategory = "ordering" | "delivery" | "tracking";

export type FaqItem = {
  id: string;
  category: FaqCategory;
  question: string;
  answer: string;
  ctaHref?: string;
  ctaLabel?: string;
};

// The delivery time comes only from Staff → Settings (`deliveryPromise`, DR-058);
// without it the answer makes no speed promise.
function deliveryTimeAnswer(promise: string | null) {
  return (
    "Orders are packed and dispatched from our shop at Silverback Mall, Kicukiro, once payment is confirmed." +
    (promise ? ` ${promise}` : "") +
    " Your order page updates from Paid and Preparing to Dispatched and Delivered."
  );
}

export const FAQS: readonly FaqItem[] = [
  {
    id: "place-order",
    category: "ordering",
    question: "How do I place an order?",
    answer:
      "Browse the catalogue, pick your shade or option when a product offers choices, add items to your cart, confirm your Kigali delivery pin to see the exact fee, and approve payment on your phone with MTN MoMo or Airtel Money. No account is needed.",
    ctaHref: "/shop",
    ctaLabel: "Browse products",
  },
  {
    id: "delivery-time",
    category: "delivery",
    question: "How long does delivery take in Kigali?",
    answer: deliveryTimeAnswer(null),
  },
  {
    id: "delivery-fees",
    category: "delivery",
    question: "What are the delivery fees?",
    answer:
      "Straight-line distance bands from Silverback Mall start at RWF 1,500 (0–2 km), RWF 2,000 (2–4 km), RWF 2,500 (4–6 km), RWF 3,000 (6–8 km), RWF 3,500 (8–12 km), and RWF 4,500 (12–20 km) within Kigali. Your exact fee and total are always shown at checkout before you pay.",
    ctaHref: "/help/delivery-returns",
    ctaLabel: "Delivery & returns policy",
  },
  {
    id: "track-order",
    category: "tracking",
    question: "How do I track my order?",
    answer:
      "After payment is verified, your order page opens right away. If you gave an e-mail address at checkout, a private tracking link is also sent there. You can open Track order with your BB-XXXX-XXXX order number and phone number to view live status on this browser, or get a fresh private link by e-mail if an address is on file. Without an e-mail address, keep your order number and use the browser you ordered from, or contact us and our team will help.",
    ctaHref: "/order-access",
    ctaLabel: "Track an order",
  },
  {
    id: "payment-security",
    category: "ordering",
    question: "Is Mobile Money payment secure?",
    answer:
      "Yes. You approve the MTN MoMo or Airtel Money payment prompt directly on your handset, and BeautyBOX confirms payment only from the provider’s verified status. BeautyBOX staff and riders will never ask for your Mobile Money PIN.",
  },
  {
    id: "returns-cancellations",
    category: "tracking",
    question: "Can I cancel an order or return a product?",
    answer:
      "Before handover to a rider, you can submit a cancellation request from your private order page. Unused, unopened products in original sealed packaging can be returned within 7 days of delivery (excluding unsealed hygiene items); defective goods keep full remedies.",
    ctaHref: "/help/delivery-returns",
    ctaLabel: "Read returns details",
  },
  {
    id: "outside-kigali",
    category: "delivery",
    question: "Do you deliver outside Kigali?",
    answer:
      "Not yet. Phase 1 delivery covers the City of Kigali only. Nationwide courier delivery outside Kigali is planned for a later phase.",
  },
  {
    id: "authentic-stock",
    category: "ordering",
    question: "Are products in stock and authentic?",
    answer:
      "Yes. Published items represent counted stock held at our Kigali shop or under verified supplier arrangements, checked before packing so your basket arrives in one delivery.",
  },
];

/** Shown only while shopper accounts are on (DR-199). In the words of the sign-in and account pages. */
const ACCOUNT_FAQ: FaqItem = {
  id: "account",
  category: "ordering",
  question: "Do I need an account?",
  answer:
    "No, you never need an account to buy. With one you keep your orders, delivery addresses and favourites in one place. There is no password: we e-mail you a 6-digit code. You can delete your account from your account page when your saved orders, returns and refunds are finished.",
  ctaHref: "/login",
  ctaLabel: "Sign in or create an account",
};

/** The FAQs with the live delivery promise (Staff → Settings) in the delivery-time answer, and accounts while they are on. */
export function currentFaqs(deliveryPromise: string | null, accounts = false): readonly FaqItem[] {
  const promise = promiseSentence(deliveryPromise);
  const faqs = promise
    ? FAQS.map((item) =>
        item.id === "delivery-time" ? { ...item, answer: deliveryTimeAnswer(promise) } : item,
      )
    : FAQS;
  return accounts ? faqs.flatMap((item) => (item.id === "place-order" ? [item, ACCOUNT_FAQ] : [item])) : faqs;
}
