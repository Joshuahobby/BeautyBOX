import "server-only";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { assertKycKey, type KycStorage } from "./kyc-types";
import { STORAGE_TIMEOUT_MS } from "./supabase";

export class SupabaseKycStorage implements KycStorage {
  readonly provider = "SUPABASE";
  private readonly client: SupabaseClient;

  constructor(
    url: string, secretKey: string,
    private readonly quarantine: string, private readonly reviewed: string,
    fetchImpl: typeof fetch = fetch,
  ) {
    if (quarantine === reviewed) throw new Error("KYC buckets must be separate");
    this.client = createClient(url, secretKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: (target, init) => {
        const timeout = AbortSignal.timeout(STORAGE_TIMEOUT_MS);
        return fetchImpl(target, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
      } },
    });
  }

  private bucket(area: "quarantine" | "reviewed", key: string) {
    assertKycKey(area, key);
    return this.client.storage.from(this[area]);
  }

  async quarantineUploadTarget(key: string) {
    const { data, error } = await this.bucket("quarantine", key).createSignedUploadUrl(key, { upsert: false });
    if (error || !data?.signedUrl) throw new Error("kyc_upload_target_failed");
    return data.signedUrl;
  }

  async putQuarantine(key: string, bytes: Buffer, contentType: string) {
    const { error } = await this.bucket("quarantine", key).upload(key, bytes, { contentType, upsert: true });
    if (error) throw new Error("kyc_upload_failed");
  }

  async putReviewedImmutable(key: string, bytes: Buffer, contentType: string) {
    const { error } = await this.bucket("reviewed", key).upload(key, bytes, { contentType, upsert: false, cacheControl: "0" });
    if (error) throw new Error("kyc_promotion_failed");
  }

  private async read(area: "quarantine" | "reviewed", key: string) {
    const { data, error } = await this.bucket(area, key).download(key);
    if (error) {
      const details = error as { code?: string; status?: number; statusCode?: string };
      // Supabase can return HTTP 400 for a missing object. A missing bucket
      // is a configuration failure and must not look like an absent upload.
      const missingBucket = details.code === "NoSuchBucket" || /^bucket not found$/i.test(error.message);
      const missingObject = details.code === "NoSuchKey" || details.status === 404 ||
        (details.status === 400 && (details.statusCode === "404" || /^object not found$/i.test(error.message)));
      if (missingObject && !missingBucket) return null;
      throw new Error("kyc_read_failed");
    }
    return Buffer.from(await data.arrayBuffer());
  }

  private async remove(area: "quarantine" | "reviewed", key: string) {
    const { error } = await this.bucket(area, key).remove([key]);
    if (error) throw new Error("kyc_delete_failed");
  }

  readQuarantine(key: string) { return this.read("quarantine", key); }
  readReviewed(key: string) { return this.read("reviewed", key); }
  deleteQuarantine(key: string) { return this.remove("quarantine", key); }
  deleteReviewed(key: string) { return this.remove("reviewed", key); }
}
