// Small rules behind the Staff > Vendors review screen.

type ShownDocument = { docId: string; sha256: string; status: string };

/** The documents an approval covers: the ones on the reviewer's screen, pinned to their digests. */
export function approvalDocuments(shown: readonly ShownDocument[]): { docId: string; sha256: string }[] {
  return shown.filter((doc) => doc.status === "REVIEW_READY" || doc.status === "APPROVED").map(({ docId, sha256 }) => ({ docId, sha256 }));
}

/** "342 KB" or "1.2 MB": told before a document is opened on a metered connection. */
export function formatFileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * The download size shown before a document is opened (N3): "2 pages, about 1.4 MB" from the page sizes
 * recorded when the pages were written, else the uploaded file's size with "pages may be larger".
 */
export function kycSizeLabel(doc: { artifactPages: number; pageBytes: number | null; sizeBytes: number }): string {
  const pages = `${doc.artifactPages} ${doc.artifactPages === 1 ? "page" : "pages"}`;
  if (doc.pageBytes !== null) return `${pages}, about ${Math.max(0.1, doc.pageBytes / (1024 * 1024)).toFixed(1)} MB`;
  return `Uploaded file: ${formatFileSize(doc.sizeBytes)}, pages may be larger`;
}
