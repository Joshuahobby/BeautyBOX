import "server-only";
import sharp from "sharp";
import type { PdfFlattenerAdapter, PdfInput } from "./types";

// Synthetic raster only. No PDF bytes enter an image decoder.
export class FakePdfFlattenerAdapter implements PdfFlattenerAdapter {
  async flattenPdf(input: PdfInput) {
    if (input.maxPages < 1 || input.maxPixelsPerPage < 300 * 400) throw new Error("INVALID_PDF");
    return [await sharp({ create: { width: 300, height: 400, channels: 3, background: "white" } }).png().toBuffer()];
  }
}
