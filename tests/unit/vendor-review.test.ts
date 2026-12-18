import { describe, expect, it } from "vitest";
import { approvalDocuments, formatFileSize, kycSizeLabel } from "@/lib/vendor-review";

describe("what a reviewer sends with an approval", () => {
  it("names the documents on the screen with their digests, leaving out refused ones", () => {
    const shown = [
      { docId: "a", sha256: "1".repeat(64), status: "REVIEW_READY" },
      { docId: "b", sha256: "2".repeat(64), status: "REJECTED" },
      { docId: "c", sha256: "3".repeat(64), status: "APPROVED" },
    ];
    expect(approvalDocuments(shown)).toEqual([
      { docId: "a", sha256: "1".repeat(64) },
      { docId: "c", sha256: "3".repeat(64) },
    ]);
  });
});

describe("the size of an uploaded file", () => {
  it("is written in KB or MB", () => {
    expect(formatFileSize(512)).toBe("1 KB");
    expect(formatFileSize(350_000)).toBe("342 KB");
    expect(formatFileSize(1_258_291)).toBe("1.2 MB");
    expect(formatFileSize(10 * 1024 * 1024)).toBe("10.0 MB");
  });
});

describe("the download size shown before a document is opened (N3)", () => {
  it("uses the reviewed pages' recorded size, and says pages may be larger when none was recorded", () => {
    expect(kycSizeLabel({ artifactPages: 2, pageBytes: 1_468_006, sizeBytes: 350_000 })).toBe("2 pages, about 1.4 MB");
    expect(kycSizeLabel({ artifactPages: 1, pageBytes: 20_000, sizeBytes: 350_000 })).toBe("1 page, about 0.1 MB");
    expect(kycSizeLabel({ artifactPages: 1, pageBytes: null, sizeBytes: 350_000 })).toBe("Uploaded file: 342 KB, pages may be larger");
  });
});
