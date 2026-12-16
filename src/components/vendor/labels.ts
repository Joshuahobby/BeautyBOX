// Plain-language names for seller screens. Internal codes (field names, enum values) never reach people.

// ---- Seller workspace shell (Phase 2 M2b). Wording for the founder to adjust here. ----

export type VendorTabId = "home" | "orders" | "products" | "money" | "shop";
export type VendorTab = { id: VendorTabId; href: string; label: string };

/** The five tabs at the bottom of the seller workspace, in order. */
export const VENDOR_TABS: VendorTab[] = [
  { id: "home", href: "/vendor", label: "Home" },
  { id: "orders", href: "/vendor/orders", label: "Orders" },
  { id: "products", href: "/vendor/products", label: "Products" },
  { id: "money", href: "/vendor/money", label: "Money" },
  { id: "shop", href: "/vendor/shop", label: "Shop" },
];

/** What an empty tab says: a heading, then one plain sentence. */
export const VENDOR_EMPTY: Record<"orders" | "products" | "money", { title: string; body: string }> = {
  orders: { title: "No orders yet", body: "When a shopper buys from your shop, the order shows here for you to accept." },
  products: { title: "No products yet", body: "The products you add to your shop will show here." },
  money: { title: "No money yet", body: "Your sales and payouts will show here once shoppers buy from your shop." },
};

export const VENDOR_SHELL_COPY = {
  backToShop: "Back to shop",
  documents: "Documents",
  shopSettings: "Shop settings",
  signedInAs: (email: string) => `Signed in as ${email}`,
  orderAlerts: "Order alerts",
  orderAlertsLead: "Get a notification on this phone when an order is waiting for you.",
  /** The Orders tab's name while orders wait ("Orders, 7 waiting"); the badge itself is not read. */
  waiting: (label: string, count: number) => `${label}, ${count} waiting`,
};

export const SELLER_STATUS_LABEL: Record<string, string> = {
  DRAFT: "Application in progress",
  PENDING_APPROVAL: "Waiting for BeautyBOX review",
  APPROVED: "Approved",
  REJECTED: "Changes needed",
  SUSPENDED: "Paused",
  CLOSED: "Closed",
};

export const SELLER_STATUS_TONE: Record<string, "ok" | "warn" | "danger" | "plain"> = {
  DRAFT: "plain",
  PENDING_APPROVAL: "warn",
  APPROVED: "ok",
  REJECTED: "danger",
  SUSPENDED: "danger",
  CLOSED: "plain",
};

export const DOC_TYPE_LABEL: Record<string, string> = {
  RDB_CERTIFICATE: "Business registration certificate",
  TIN_CERTIFICATE: "Tax (TIN) certificate",
  NATIONAL_ID: "National ID",
  PASSPORT: "Passport",
};

export const DOC_STATUS_LABEL: Record<string, string> = {
  QUARANTINED: "Waiting to be checked",
  REVIEW_READY: "Ready for review",
  APPROVED: "Approved",
  REJECTED: "Not accepted",
  SUPERSEDED: "Replaced",
  PURGED: "Removed",
};

export const DOC_STATUS_TONE: Record<string, "ok" | "warn" | "danger" | "plain"> = {
  QUARANTINED: "warn",
  REVIEW_READY: "ok",
  APPROVED: "ok",
  REJECTED: "danger",
};

export const PAYOUT_METHOD_LABEL: Record<string, string> = {
  MTN_MOMO_RWA: "MTN Mobile Money",
  AIRTEL_RWA: "Airtel Money",
  BANK_TRANSFER: "Bank transfer",
};

export const ENTITY_TYPE_LABEL: Record<string, string> = {
  REGISTERED_BUSINESS: "Registered business",
  INDIVIDUAL: "Individual seller",
};

/** What is still missing from an application, in words a seller recognises. */
export const MISSING_LABEL: Record<string, string> = {
  slug: "Shop web link",
  neighborhood: "Area of Kigali",
  entityType: "Type of seller",
  contactPhone: "Contact phone number",
  dispatch: "Dispatch location",
  dispatchHours: "Opening hours",
  payout: "Payout details",
  kycHolderName: "Name on your ID or certificate",
  businessTin: "Business TIN",
  agreement: "Seller agreement",
  "documents.RDB_CERTIFICATE": "Business registration certificate",
  "documents.TIN_CERTIFICATE": "Tax (TIN) certificate",
  "documents.IDENTITY": "National ID or passport",
};

/** Which step of the application fixes each missing item. */
export const MISSING_STEP: Record<string, 1 | 2 | 3 | 4> = {
  slug: 1,
  neighborhood: 1,
  entityType: 1,
  contactPhone: 1,
  businessTin: 1,
  kycHolderName: 2,
  "documents.RDB_CERTIFICATE": 2,
  "documents.TIN_CERTIFICATE": 2,
  "documents.IDENTITY": 2,
  dispatch: 3,
  dispatchHours: 3,
  payout: 3,
  agreement: 4,
};

export const missingLabel = (key: string) => MISSING_LABEL[key] ?? "A required detail";

export const percentFromBasisPoints = (bps: number) => `${Number((bps / 100).toFixed(2))}%`;

export const KIGALI_SECTORS = [
  "Bumbogo", "Gahanga", "Gatenga", "Gatsata", "Gikomero", "Gikondo", "Gisozi", "Gitega", "Jabana", "Jali",
  "Kacyiru", "Kagarama", "Kanombe", "Kanyinya", "Kicukiro", "Kigali", "Kigarama", "Kimihurura", "Kimironko",
  "Kimisagara", "Kinyinya", "Mageragere", "Masaka", "Muhima", "Ndera", "Nduba", "Niboye", "Nyakabanda",
  "Nyamirambo", "Nyarugenge", "Nyarugunga", "Remera", "Rusororo", "Rutunga", "Rwezamenyo",
] as const;
