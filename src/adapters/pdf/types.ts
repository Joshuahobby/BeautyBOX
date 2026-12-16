export type PdfInput = { pdfBytes: Buffer; maxPages: number; maxPixelsPerPage: number; timeoutMs: number };

export interface PdfFlattenerAdapter {
  flattenPdf(input: PdfInput): Promise<Buffer[]>;
}

export const MAX_PDF_PAGES = 10;
export const MAX_PAGE_BYTES = 10_000_000;
export const PNG_MAGIC = Buffer.from("89504e470d0a1a0a", "hex");
