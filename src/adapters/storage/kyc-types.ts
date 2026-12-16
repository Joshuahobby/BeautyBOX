// Private KYC objects never pass through the catalogue media adapter.
export interface KycStorage {
  readonly provider: "LOCAL" | "SUPABASE";
  quarantineUploadTarget(key: string): Promise<string>;
  putQuarantine(key: string, bytes: Buffer, contentType: string): Promise<void>;
  readQuarantine(key: string): Promise<Buffer | null>;
  deleteQuarantine(key: string): Promise<void>;
  putReviewedImmutable(key: string, bytes: Buffer, contentType: string): Promise<void>;
  readReviewed(key: string): Promise<Buffer | null>;
  deleteReviewed(key: string): Promise<void>;
}

const ids = "[0-9a-f-]{36}/[0-9a-f-]{36}";
const quarantine = new RegExp("^quarantine/" + ids + "$");
const reviewed = new RegExp("^reviewed/" + ids + "/p(?:[1-9]|10)\\.png$");

export function assertKycKey(area: "quarantine" | "reviewed", key: string) {
  if (!(area === "quarantine" ? quarantine : reviewed).test(key)) throw new Error("Invalid KYC key");
}
