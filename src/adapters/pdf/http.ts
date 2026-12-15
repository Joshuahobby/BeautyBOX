import "server-only";
import { z } from "zod";
import { MAX_PAGE_BYTES, MAX_PDF_PAGES, PNG_MAGIC, type PdfFlattenerAdapter, type PdfInput } from "./types";

const maxEncoded = 4 * Math.ceil(MAX_PAGE_BYTES / 3);
const invalid = () => new Error("INVALID_RESPONSE");

// Limit bytes while streaming too. Content-Length may be absent or describe compressed data.
async function readJson(response: Response, limit: number): Promise<unknown> {
  if (!response.body || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw invalid();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw invalid();
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export class HttpPdfFlattenerAdapter implements PdfFlattenerAdapter {
  constructor(private readonly url: string, private readonly secret: string, private readonly send: typeof fetch = fetch) {
    if (new URL(url).protocol !== "https:" || !secret.trim()) throw new Error("Invalid PDF flattener configuration");
  }

  async flattenPdf({ pdfBytes, maxPages, maxPixelsPerPage, timeoutMs }: PdfInput) {
    const limit = Math.min(maxPages, MAX_PDF_PAGES);
    const signal = AbortSignal.timeout(timeoutMs);
    let body: unknown;
    let ok: boolean;
    try {
      const response = await this.send(this.url, {
        method: "POST", redirect: "error", cache: "no-store", signal,
        headers: { Authorization: "Bearer " + this.secret, "Content-Type": "application/json" },
        body: JSON.stringify({ pdf: pdfBytes.toString("base64"), maxPages: limit, maxPixelsPerPage }),
      });
      ok = response.ok;
      body = await readJson(response, ok ? limit * (maxEncoded + 3) + 1024 : 1024);
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === "TimeoutError")) throw new Error("TIMEOUT");
      throw new Error("INVALID_RESPONSE");
    }
    if (!ok) {
      const failure = z.object({ code: z.enum(["TOO_MANY_PAGES", "ENCRYPTED_PDF", "INVALID_PDF", "TIMEOUT"]) }).safeParse(body);
      throw new Error(failure.success ? failure.data.code : "UNAVAILABLE");
    }
    const result = z.strictObject({ pages: z.array(z.string().max(maxEncoded)).min(1).max(limit) }).safeParse(body);
    if (!result.success) throw invalid();
    return result.data.pages.map(encoded => {
      const page = Buffer.from(encoded, "base64");
      if (page.length > MAX_PAGE_BYTES || !page.subarray(0, 8).equals(PNG_MAGIC) || page.toString("base64") !== encoded) {
        throw invalid();
      }
      return page;
    });
  }
}
