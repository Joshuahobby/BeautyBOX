// Plain-language names for seller screens. Internal codes (field names, enum values) never reach people.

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
