// Response shapes of the application API used by browser components. They mirror the
// server projections (docs/api/openapi.json plus documented additions).

export type LineIssue = "UNAVAILABLE" | "INSUFFICIENT_STOCK" | "PRICE_CHANGED" | "SPECIAL_PARCEL";

export type CartLine = {
  variantId: string;
  productSlug: string;
  title: string;
  sku: string;
  attributes: Record<string, string>;
  quantity: number;
  unitPriceRwf: number;
  /** The regular price when a live offer lowers this line's price (DR-073), else null. */
  regularUnitPriceRwf: number | null;
  offerPercentOff: number | null;
  previousUnitPriceRwf: number | null;
  /** The bundle saving on this line (DR-075), 0 when none; lineTotalRwf already has it taken off. */
  bundleSavingRwf: number;
  bundleNames: string[];
  lineTotalRwf: number;
  availableQuantity: number;
  issues: LineIssue[];
  /**
   * M3b-2: who sells the line and whether that shop is open now. Null for a line the shopper can no longer see.
   * The server always sends `seller` and `parcelClass`; a bag rebuilt offline (src/pwa/storage.ts) has neither.
   */
  seller?: { name: string; slug: string | null; isFirstParty: boolean; openNow: boolean; nextOpenLabel: string | null } | null;
  parcelClass?: "STANDARD" | "BULKY" | "SPECIAL_HANDLING";
};

/** M3b-2: what the cart page needs to explain a bag from several shops. */
export type CartMarketplace = {
  hasThirdPartyItems: boolean;
  thirdPartyShopCount: number;
  maxVendorsPerOrder: number;
  afterKigaliCutoff: boolean;
  /** The Kigali same-day cutoff as a clock time ("16:30") while it applies to this bag, else null. */
  cutoffLabel: string | null;
  totalUnits: number;
  maxBagTotalUnits: number;
  bulkyUnits: number;
  maxBagBulkyItems: number;
};

export type Cart = {
  id: string;
  version: number;
  lines: CartLine[];
  subtotalRwf: number;
  currency: "RWF";
  expiresAt: string;
  canCheckout: boolean;
  paymentPending: boolean;
  checkoutId: string | null;
  /** DR-099: items Buy Now set aside, or null. */
  savedForLater: { lineCount: number; itemCount: number } | null;
  /** Always sent by the server; absent on a bag rebuilt offline. */
  marketplace?: CartMarketplace;
};

export type Recipient = { name: string; phone: string; email?: string; landmark?: string; instructions?: string };
export type Point = { lat: number; lng: number };

export type Checkout = {
  id: string;
  cartId: string;
  revision: number;
  state: "EDITING" | "REVIEWED" | "PAYMENT_PENDING" | "CONVERTED" | "EXPIRED";
  recipient: Recipient | null;
  destination: Point | null;
  destinationConfirmed: boolean;
  quoteId: string | null;
  productsRwf: number;
  deliveryRwf: number | null;
  totalRwf: number | null;
  expiresAt: string;
  quote: { id: string; amountRwf: number; validUntil: string; tariffVersion: number; serviceDescription: string } | null;
  orderId: string | null;
  orderReference: string | null;
  activeAttemptId: string | null;
  lastAttempt: { id: string; state: string } | null;
  /** M3b-2: marketplace facts about this checkout. */
  hasThirdPartyItems: boolean;
  requiresRecipientEmail: boolean;
  estimatedDeliveryWindow: string | null;
  /** One entry per shop the rider collects from, or null for a single-origin delivery. */
  deliveryLegs: { sellerName: string; distanceBand: string | null; feeRwf: number }[] | null;
  extraStopFeeAbsorbedRwf: number;
};

export type Quote = {
  id: string;
  checkoutId: string;
  checkoutRevision: number;
  amountRwf: number;
  currency: "RWF";
  tariffVersion: number;
  validUntil: string;
  serviceDescription: string;
};

export type PaymentMethodCode = "MTN_MOMO_RWA" | "AIRTEL_RWA";

export type PaymentAttempt = {
  id: string;
  orderId: string;
  state: "CREATED" | "PENDING" | "SUCCEEDED" | "FAILED";
  verificationFlag: "UNKNOWN" | "MISMATCH" | "NEEDS_REVIEW" | null;
  amountRwf: number;
  currency: "RWF";
  method: PaymentMethodCode;
  payerPhoneMasked: string;
  statusUrl: string;
  nextCheckAfterSeconds: number;
  orderReference: string;
  orderState: string;
  createdAt: string;
};

export type PlaceSuggestion = { placeId: string; label: string; secondary: string | null };
