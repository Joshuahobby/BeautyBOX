// Plain-language names for seller screens. Internal codes (field names, enum values) never reach people.

// ---- Offers and bundles (Phase 2 M2c). The server's own refusals are in src/modules/vendors/promotions.ts. ----

export const PROMOTION_COPY = {
  title: "Offers and bundles",
  code: "Confirm this discount with your 6-digit code.",
  offer: "Offer",
  bundle: "Bundle",
  name: "Bundle name",
  chooseOne: "Choose one approved product",
  chooseMany: "Choose 2 to 6 approved products",
  /** The radio pair's group name (offer or bundle). */
  kind: "Type of promotion",
  discountRange: "Enter a discount from 1% to 90%.",
  nameBundle: "Enter a name for the bundle.",
  chooseStart: "Choose when it starts.",
  chooseEnd: "Choose when the offer ends.",
  needsApproval: "Your shop needs approval to run offers.",
  /** Before a bundle's products in the current list. */
  bundleProducts: "Products:",
  empty: "You can create an offer once a product is approved.",
  percent: "Discount (%)",
  start: "Starts (Kigali time)",
  end: "Ends (Kigali time)",
  before: "Before",
  after: "After",
  range: "to",
  warning: "This discount is above 20%.",
  steep: "This discount is 50% or more. We’ll email you a code to confirm.",
  confirm: "I confirm this price",
  createOffer: "Create offer",
  createBundle: "Create bundle",
  verify: "Confirm discount",
  saving: "Saving discount",
  createdOffer: "Offer created.",
  createdBundle: "Bundle created.",
  current: "Current and scheduled",
  endOffer: "End offer",
  endBundle: "End bundle",
  endedOffer: "Offer ended.",
  endedBundle: "Bundle ended.",
  failed: "We could not save this change. Try again.",
} as const;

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
  backToProducts: "Back to products",
  documents: "Documents",
  shopSettings: "Shop settings",
  signedInAs: (email: string) => `Signed in as ${email}`,
  shopUpdates: "Shop updates",
  shopUpdatesLead: "Get an alert when your application or shop status changes.",
  /** The Orders tab's name while orders wait ("Orders, 7 waiting"); the badge itself is not read. */
  waiting: (label: string, count: number) => `${label}, ${count} waiting`,
};

const kigaliDay = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Kigali", dateStyle: "long" });

/**
 * A seller whose shop is closed applies for a new shop with the same account, and goes on reading the closed shop's
 * money and statements (DR-223). One word for the action throughout: apply. Wording for the founder to adjust here.
 */
export const NEW_SHOP_COPY = {
  title: "New shop",
  lead: "This shop stays closed. To sell on BeautyBOX again, apply for a new shop with this account. You fill in the application again (your shop, your documents, where we collect orders and how we pay you) and accept the Seller Agreement. BeautyBOX reviews it like any other application.",
  keeps: "You keep reading this shop's money and statements. After you apply, nothing of this shop can be changed, its payout account included.",
  apply: "Apply for a new shop",
  confirmTitle: "Apply for a new shop?",
  confirmBody: "From now on this account opens your new application, and nothing of this shop can be changed. You keep reading its money and statements. This cannot be undone.",
  confirm: "Yes, apply for a new shop",
  confirming: "Starting your application",
  cancel: "Not now",
  blockedTitle: "You cannot apply for a new shop yet",
  blockedBody: "You can apply once nothing here stands in the way:",
  failed: "Something went wrong. Please try again.",
  earlierOne: "Your earlier shop",
  earlierMany: "Your earlier shops",
  earlierLink: (name: string) => `Money and statements of ${name}`,
  earlierUntil: (iso: string) => `You applied again on ${kigaliDay.format(new Date(iso))}.`,
  earlierTitle: (name: string) => `${name} (closed)`,
  earlierNoteTitle: "This shop is closed",
  earlierNoteBody: "You can read its money and statements here. Nothing of it can be changed.",
  backToEarlier: "Back to your earlier shop",
  backToApplication: "Back to your application",
  closedOnSell: "Your shop is closed",
  closedOnSellBody: "Open your closed shop to read its money and statements, or to apply for a new shop.",
  openClosed: "Open your closed shop",
} as const;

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
  slug: "Shop name",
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

// ---- Seller products (Phase 2 M2c). Wording for the founder to adjust here. ----

/** Where a seller's product is in BeautyBOX review. Always shown with an icon (ProductStatePill). */
export const MODERATION_LABEL: Record<string, string> = {
  NOT_REQUIRED: "Review not needed",
  PENDING_REVIEW: "Waiting for review",
  APPROVED: "Approved",
  REJECTED: "Changes needed",
  SUSPENDED: "Paused by BeautyBOX",
};

export const MODERATION_TONE: Record<string, "ok" | "warn" | "danger" | "plain"> = {
  NOT_REQUIRED: "plain",
  PENDING_REVIEW: "warn",
  APPROVED: "ok",
  REJECTED: "danger",
  SUSPENDED: "danger",
};

/**
 * An approved product that is not in the shop yet (R16): the pill, then why. It goes in the shop on its
 * own once the reason clears; the seller is never told a product is live when it is not.
 */
export const WAITING_LABEL = "Approved · not in the shop yet";
export const WAITING_REASON: Record<string, string> = {
  STOCK: "Add stock to put it in the shop.",
  PHOTOS: "Its photos are being prepared for the shop.",
  OTHER: "BeautyBOX has one more step to finish before it goes in the shop.",
};

export const PRODUCT_COPY = {
  add: "Add a product",
  newTitle: "Add a product",
  /** The founder-owned review wait (MODERATION_TYPICAL_WAIT) completes these sentences. */
  reviewLead: (wait: string) => `BeautyBOX reviews each new product before shoppers can see it. Review usually takes place ${wait}.`,
  reReviewNotice: (wait: string) =>
    `Changing the name, description, brand or category sends this product back for review. Review usually takes place ${wait}.`,
  photoReviewNotice: (wait: string) =>
    `Adding or removing a photo sends this product back for review. Review usually takes place ${wait}.`,
  trustedPhotoNotice: "Your shop is a Trusted shop, so photo changes are approved as soon as you save.",
  /** For a Trusted shop (an ADMIN decision, read on the server): no review wait. */
  trustedLead: "Your shop is a Trusted shop, so each new product is approved as soon as you submit it.",
  /** Every shop resubmits a product BeautyBOX sent back. */
  resubmitNotice: (wait: string) => `Make the changes BeautyBOX asked for, then save. Saving sends this product back for review. Review usually takes place ${wait}.`,
  changesAsked: "BeautyBOX asked for changes",
  pausedNote: "Why BeautyBOX paused this product",
  noteFromBeautybox: (note: string) => `Note from BeautyBOX: ${note}`,
  sendingForReview: "Sending for review",
  sending: "Sending",
  needsApproval: "Your shop needs approval before you can add products.",
  keepHint: "Enter a price to see what you keep.",
  shopLink: "Shop web link",
  productCode: "Product code (automatic)",
  madeOnSubmit: "Made for you when you submit.",
  olderProducts: "Show older products",
  newestProducts: "Back to the newest products",
  inStock: (count: number) => `${count.toLocaleString("en-US")} in stock`,
};

export const STOCK_COPY = {
  quantity: "Quantity in stock",
  /** The stepper buttons name the option they change, when there is more than one. */
  increase: (option: string | null) => option ? `Increase stock for ${option}` : "Increase stock",
  decrease: (option: string | null) => option ? `Decrease stock for ${option}` : "Decrease stock",
  restock: "Quantity to add",
  add: "Add stock",
  saving: "Saving stock…",
  reserved: (count: number) => `${count.toLocaleString("en-US")} reserved for active orders`,
  saved: (count: number) => `Stock saved. ${PRODUCT_COPY.inStock(count)}.`,
  invalid: "Enter a valid stock change.",
  uncertain: "We could not confirm the stock change. Reload the page to check before trying again.",
};

/**
 * The composer's photos. Each photo's own status says only how its upload is going, never its
 * position, so reordering does not make every status speak again. What a reorder or a removal did
 * is said once, in the photo list's single announcement.
 */
export const PHOTO_COPY = {
  keepOne: "Keep at least one photo. To replace the last photo, add another one first.",
  waitingToSave: "Saving is available when your photos finish uploading.",
  failedToSave: "Retry or remove the photos that failed, then save.",
  notSent: (count: number) =>
    count === 1 ? "1 photo was not sent. Retry or remove it, then submit." : `${count} photos were not sent. Retry or remove them, then submit.`,
  waiting: "Waiting to upload",
  preparing: "Preparing the photo",
  uploading: "Uploading",
  uploaded: "Uploaded",
  failed: (reason: string) => `Not uploaded. ${reason}`,
  moved: (position: number, total: number) => `Photo moved to position ${position} of ${total}.`,
  cover: (total: number) => `This photo is now the cover, photo 1 of ${total}.`,
  removed: (left: number, max: number) => `Photo removed. ${left} of ${max} photos.`,
  cancelled: (left: number, max: number) => `Upload cancelled. ${left} of ${max} photos.`,
  tooMany: (max: number, skipped: number) => `You can add up to ${max} photos. ${skipped} not added.`,
};

export const KIGALI_SECTORS = [
  "Bumbogo", "Gahanga", "Gatenga", "Gatsata", "Gikomero", "Gikondo", "Gisozi", "Gitega", "Jabana", "Jali",
  "Kacyiru", "Kagarama", "Kanombe", "Kanyinya", "Kicukiro", "Kigali", "Kigarama", "Kimihurura", "Kimironko",
  "Kimisagara", "Kinyinya", "Mageragere", "Masaka", "Muhima", "Ndera", "Nduba", "Niboye", "Nyakabanda",
  "Nyamirambo", "Nyarugenge", "Nyarugunga", "Remera", "Rusororo", "Rutunga", "Rwezamenyo",
] as const;
