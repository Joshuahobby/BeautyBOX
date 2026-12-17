"use client";

import { api, ApiError } from "@/lib/api-client";

// The three-step upload used by the seller application: ask for a place to put the file, send the
// bytes there, then ask the server to check and keep it. Files are sent one at a time by the caller.

export type KycDocType = "RDB_CERTIFICATE" | "TIN_CERTIFICATE" | "NATIONAL_ID" | "PASSPORT";

async function putBytes(uploadUrl: string, file: File, expectedSellerId: string, signal?: AbortSignal): Promise<void> {
  const url = new URL(uploadUrl, window.location.origin);
  const ours = url.origin === window.location.origin;
  if (ours) url.searchParams.set("expectedSellerId", expectedSellerId);
  else {
    // A signed storage URL belongs to the seller who created the intent. Recheck the
    // session immediately before sending bytes, without altering the provider's signature.
    await api("/vendor/onboarding?expectedSellerId=" + encodeURIComponent(expectedSellerId), { signal });
  }
  let response: Response;
  try {
    response = await fetch(ours ? url.href : uploadUrl, {
      method: "PUT",
      body: file,
      headers: { "Content-Type": file.type },
      credentials: "same-origin",
      signal,
    });
  } catch (error) {
    if ((error as Error).name === "AbortError") throw error;
    throw new ApiError(0, "NETWORK", "The file could not be uploaded. Check your connection and try again.");
  }
  if (!response.ok) {
    // Only our own server's wording is shown. A storage provider's error text, from another address,
    // is never put in front of a seller.
    const body = ours ? ((await response.json().catch(() => ({}))) as { code?: string; message?: string }) : {};
    throw new ApiError(response.status, body.code ?? "INTERNAL_ERROR", body.message ?? "The file could not be uploaded. Try again.");
  }
}

export type KycUploadResult = { docId: string; status: string };

/** Identity or business document: upload to quarantine, then have the server check and keep it. */
export async function uploadKycDocument(docType: KycDocType, file: File, expectedSellerId: string): Promise<KycUploadResult> {
  const intent = await api<{ docId: string; uploadUrl: string }>("/vendor/kyc/upload-intents", {
    method: "POST",
    body: { expectedSellerId, docType, mimeType: file.type, sizeBytes: file.size },
  });
  await putBytes(intent.uploadUrl, file, expectedSellerId);
  const done = await api<{ docId?: string; status?: string }>(`/vendor/kyc/${intent.docId}/finalize?expectedSellerId=${encodeURIComponent(expectedSellerId)}`, { method: "POST" });
  return { docId: done.docId ?? intent.docId, status: done.status ?? "REVIEW_READY" };
}

export type BrandingUploadResult = { uploadId: string; rejectReason: string | null };

/** Shop logo: same three steps; the server stores a private WebP copy. */
export async function uploadShopLogo(file: File, alt: string, expectedSellerId: string): Promise<BrandingUploadResult> {
  const intent = await api<{ uploadId: string; uploadUrl: string }>("/vendor/media/upload-intents", {
    method: "POST",
    body: { expectedSellerId, purpose: "SHOP_BRANDING", mimeType: file.type, sizeBytes: file.size },
  });
  await putBytes(intent.uploadUrl, file, expectedSellerId);
  const done = await api<{ uploadId: string; state: "FINALIZED" | "REJECTED"; rejectReason: string | null }>(
    `/vendor/media/${intent.uploadId}/finalize?expectedSellerId=${encodeURIComponent(expectedSellerId)}`,
    { method: "POST", body: { alt } },
  );
  return { uploadId: done.uploadId, rejectReason: done.state === "FINALIZED" ? null : (done.rejectReason ?? "This picture was not accepted.") };
}

export type ProductPhotoUploadResult = { uploadId: string; url: string | null; rejectReason: string | null };

/**
 * One product photo, the same three steps as the logo. The server keeps a private WebP copy of at
 * most 1200 pixels; the seller and BeautyBOX staff can preview it until it is approved. Cancelling
 * stops the steps that have not started; a photo that was already kept is simply not used.
 */
export async function uploadProductPhoto(file: File, expectedSellerId: string, signal?: AbortSignal): Promise<ProductPhotoUploadResult> {
  const seller = encodeURIComponent(expectedSellerId);
  const intent = await api<{ uploadId: string; uploadUrl: string }>("/vendor/media/upload-intents", {
    method: "POST",
    body: { expectedSellerId, purpose: "PRODUCT_PHOTO", mimeType: file.type, sizeBytes: file.size },
    signal,
  });
  await putBytes(intent.uploadUrl, file, expectedSellerId, signal);
  // The seller's product name is used as the photo's description when the product is submitted.
  const done = await api<{ uploadId: string; url?: string | null; state: "FINALIZED" | "REJECTED"; rejectReason: string | null }>(
    `/vendor/media/${intent.uploadId}/finalize?expectedSellerId=${seller}`,
    { method: "POST", body: { alt: "" }, signal },
  );
  return done.state === "FINALIZED"
    ? { uploadId: done.uploadId, url: done.url ?? null, rejectReason: null }
    : { uploadId: done.uploadId, url: null, rejectReason: done.rejectReason ?? "This photo was not accepted." };
}
