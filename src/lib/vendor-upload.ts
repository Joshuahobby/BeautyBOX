"use client";

import { api, ApiError } from "@/lib/api-client";

// The three-step upload used by the seller application: ask for a place to put the file, send the
// bytes there, then ask the server to check and keep it. Files are sent one at a time by the caller.

export type KycDocType = "RDB_CERTIFICATE" | "TIN_CERTIFICATE" | "NATIONAL_ID" | "PASSPORT";

async function putBytes(uploadUrl: string, file: File): Promise<void> {
  let response: Response;
  try {
    response = await fetch(uploadUrl, {
      method: "PUT",
      body: file,
      headers: { "Content-Type": file.type },
      credentials: "same-origin",
    });
  } catch {
    throw new ApiError(0, "NETWORK", "The file could not be uploaded. Check your connection and try again.");
  }
  if (!response.ok) {
    // Only our own server's wording is shown. A storage provider's error text, from another address,
    // is never put in front of a seller.
    const ours = new URL(uploadUrl, window.location.origin).origin === window.location.origin;
    const body = ours ? ((await response.json().catch(() => ({}))) as { code?: string; message?: string }) : {};
    throw new ApiError(response.status, body.code ?? "INTERNAL_ERROR", body.message ?? "The file could not be uploaded. Try again.");
  }
}

export type KycUploadResult = { docId: string; status: string };

/** Identity or business document: upload to quarantine, then have the server check and keep it. */
export async function uploadKycDocument(docType: KycDocType, file: File): Promise<KycUploadResult> {
  const intent = await api<{ docId: string; uploadUrl: string }>("/vendor/kyc/upload-intents", {
    method: "POST",
    body: { docType, mimeType: file.type, sizeBytes: file.size },
  });
  await putBytes(intent.uploadUrl, file);
  const done = await api<{ docId?: string; status?: string }>(`/vendor/kyc/${intent.docId}/finalize`, { method: "POST" });
  return { docId: done.docId ?? intent.docId, status: done.status ?? "REVIEW_READY" };
}

export type BrandingUploadResult = { uploadId: string; rejectReason: string | null };

/** Shop logo: same three steps; the server stores a private WebP copy. */
export async function uploadShopLogo(file: File, alt: string): Promise<BrandingUploadResult> {
  const intent = await api<{ uploadId: string; uploadUrl: string }>("/vendor/media/upload-intents", {
    method: "POST",
    body: { purpose: "SHOP_BRANDING", mimeType: file.type, sizeBytes: file.size },
  });
  await putBytes(intent.uploadUrl, file);
  const done = await api<{ uploadId: string; state: "FINALIZED" | "REJECTED"; rejectReason: string | null }>(
    `/vendor/media/${intent.uploadId}/finalize`,
    { method: "POST", body: { alt } },
  );
  return { uploadId: done.uploadId, rejectReason: done.state === "FINALIZED" ? null : (done.rejectReason ?? "This picture was not accepted.") };
}
