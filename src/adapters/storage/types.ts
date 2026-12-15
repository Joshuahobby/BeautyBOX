// Media storage contract (DR-041). Keys are server-generated and immutable; the browser
// never chooses a key or a bucket.
//
// - Staging: the raw upload for an intent, overwritable until it is finalized.
// - Private: every finalized derivative (product photo masters and evidence). Never
//   publicly readable; staff previews are served through the app's guarded /media route.
// - Public: copies of APPROVED product photos only, made by publish() and removed by
//   unpublish(). The storefront links straight to them.

export type UploadScope = "staff" | "vendor";

export interface MediaStorage {
  readonly provider: "LOCAL" | "SUPABASE";
  /**
   * Where the browser PUTs the raw upload for an intent (body = file, Content-Type = declared type).
   * Local storage serves the bytes through the app, so the scope picks the staff or vendor route;
   * hosted storage returns a signed URL and ignores it.
   */
  uploadTarget(stagingKey: string, scope?: UploadScope): Promise<string>;
  putStaging(key: string, bytes: Buffer, contentType: string): Promise<void>;
  readStaging(key: string): Promise<Buffer | null>;
  deleteStaging(key: string): Promise<void>;
  /** Deletes several raw uploads in one call (staging keys only). Missing ones are ignored. */
  deleteStagingMany(keys: string[]): Promise<void>;
  /** Stores a finalized derivative privately. Keys are immutable: an existing key is never overwritten. */
  putPrivate(key: string, bytes: Buffer, contentType: string): Promise<void>;
  readPrivate(key: string): Promise<Buffer | null>;
  /** Makes an approved product photo readable at its public URL. Idempotent. */
  publish(key: string): Promise<void>;
  /** Removes the public copy. Idempotent. A CDN may keep serving it until its cache time ends. */
  unpublish(key: string): Promise<void>;
}

/** A signed upload URL stays usable this long after it is issued (Supabase's fixed lifetime). */
export const SIGNED_UPLOAD_URL_SECONDS = 2 * 60 * 60;

/** Product photo derivatives: browser caches and the CDN keep them for this long (also the takedown delay). */
export const PUBLIC_PHOTO_CACHE_SECONDS = 600;

/** Server-generated keys only: products/, evidence/ or branding/<uuid>.webp, staging/<uuid>. */
export const MEDIA_KEY =
  /^(?:products\/[0-9a-f-]{36}\.webp|evidence\/[0-9a-f-]{36}\.webp|branding\/[0-9a-f-]{36}\.webp|staging\/[0-9a-f-]{36})$/;
export const PRODUCT_PHOTO_KEY = /^products\/[0-9a-f-]{36}\.webp$/;
/** Shop logo and banner derivatives (private; never served from the product photo route). */
export const BRANDING_KEY = /^branding\/[0-9a-f-]{36}\.webp$/;

export function assertMediaKey(key: string): void {
  if (!MEDIA_KEY.test(key)) throw new Error("Invalid media key");
}

/** Bulk deletes take raw-upload keys only, so a mistake can never remove a finished photo. */
export function assertStagingKey(key: string): void {
  if (!/^staging\/[0-9a-f-]{36}$/.test(key)) throw new Error("Invalid staging key");
}
