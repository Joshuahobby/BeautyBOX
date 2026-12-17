"use client";

// Prepares a vendor's photo or document before it is uploaded. Phones take 12 MP photos that
// are far larger than the shop needs, so each picture is scaled down in the browser first.
// Files are always handled ONE AT A TIME: decoding several large pictures together is what runs
// a low-memory phone out of memory and silently drops the page.

export const MAX_EDGE = 1600;
export const JPEG_QUALITY = 0.86;
export const MAX_UPLOAD_BYTES = 10_000_000;
// What the server accepts for a picture it decodes (the same limits as media and KYC uploads).
export const MAX_SOURCE_EDGE = 10_000;
export const MAX_SOURCE_PIXELS = 40_000_000;
// And the smallest edge it accepts: both edges must be at least this long, so a picture that
// would end up thinner than this after scaling is kept as it is when the server takes it, and
// otherwise refused here with the reason.
export const MIN_SOURCE_EDGE = 300;

const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
const TOO_LARGE = "Files must be 10 MB or smaller.";
const TOO_SMALL = `This picture is too small. Each side must be at least ${MIN_SOURCE_EDGE} pixels.`;
const TOO_STRETCHED = `This picture is too long and narrow. Reduced to fit, one side would be under ${MIN_SOURCE_EDGE} pixels, and the original is over the size limits. Choose a picture that is less stretched.`;

/** A problem with the chosen file that the person can fix. The message is safe to show as it is. */
export class UploadFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UploadFileError";
  }
}

export type PrepareOptions = {
  /** Identity and business documents may be PDFs; shop pictures may not. Default true. */
  allowPdf?: boolean;
  maxEdge?: number;
};

const isImageType = (type: string): type is (typeof IMAGE_TYPES)[number] => (IMAGE_TYPES as readonly string[]).includes(type);

function decode(file: File): Promise<{ width: number; height: number; source: HTMLImageElement }> {
  const objectUrl = URL.createObjectURL(file);
  return new Promise<{ width: number; height: number; source: HTMLImageElement }>((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      // A picture that reports no size cannot be prepared safely.
      if (image.naturalWidth <= 0 || image.naturalHeight <= 0) {
        reject(new UploadFileError("This picture could not be read. Choose another file."));
        return;
      }
      resolve({ width: image.naturalWidth, height: image.naturalHeight, source: image });
    };
    image.onerror = () => reject(new UploadFileError("This picture could not be read. Choose another file."));
    image.src = objectUrl;
  }).finally(() => {
    // Always released, including when the picture is broken, so a long batch never piles up memory.
    URL.revokeObjectURL(objectUrl);
  });
}

function encode(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new UploadFileError("This picture could not be prepared. Choose another file."))),
      "image/jpeg",
      JPEG_QUALITY,
    );
  });
}

const withinServerLimits = (width: number, height: number) =>
  width <= MAX_SOURCE_EDGE && height <= MAX_SOURCE_EDGE && width * height <= MAX_SOURCE_PIXELS;

const shortEdgeOk = (width: number, height: number) => Math.min(width, height) >= MIN_SOURCE_EDGE;

const jpegName = (name: string) => `${name.replace(/\.[^./\\]+$/, "") || "photo"}.jpg`;

/**
 * Returns the file to upload: a PDF as it is (PDFs are never decoded here), a picture within
 * maxEdge pixels (default 1600) and 10 MB as it is, and any other picture scaled to fit that many
 * pixels and saved as a JPEG. The original is kept when the new copy would not be smaller, but only
 * if the original is also within the pixel limits the server enforces: a small file that is huge
 * in pixels would be refused there, so the scaled copy is used instead. Every edge must be at least
 * 300 pixels, as on the server: a smaller picture is refused here, and a very long, thin picture is
 * kept as it is when scaling would take its short edge under 300 and the server takes the original.
 */
export async function prepareUploadFile(file: File, options: PrepareOptions = {}): Promise<File> {
  const allowPdf = options.allowPdf !== false;
  if (file.size <= 0) throw new UploadFileError("This file is empty. Choose another file.");

  if (file.type === "application/pdf") {
    if (!allowPdf) throw new UploadFileError("Choose a JPEG, PNG or WebP picture.");
    if (file.size > MAX_UPLOAD_BYTES) throw new UploadFileError(TOO_LARGE);
    return file;
  }
  if (!isImageType(file.type)) {
    throw new UploadFileError(allowPdf ? "Choose a JPEG, PNG, WebP or PDF file." : "Choose a JPEG, PNG or WebP picture.");
  }

  const { width, height, source } = await decode(file);
  if (!shortEdgeOk(width, height)) throw new UploadFileError(TOO_SMALL);
  const longest = Math.max(width, height);
  const maxEdge = options.maxEdge ?? MAX_EDGE;
  if (longest <= maxEdge && file.size <= MAX_UPLOAD_BYTES) return file;

  const scale = longest > maxEdge ? maxEdge / longest : 1;
  const scaledWidth = Math.max(1, Math.round(width * scale));
  const scaledHeight = Math.max(1, Math.round(height * scale));
  if (!shortEdgeOk(scaledWidth, scaledHeight)) {
    // The scaled copy would be refused by the server, so the original is the only upload that can work.
    if (file.size <= MAX_UPLOAD_BYTES && withinServerLimits(width, height)) return file;
    throw new UploadFileError(TOO_STRETCHED);
  }
  const canvas = document.createElement("canvas");
  canvas.width = scaledWidth;
  canvas.height = scaledHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new UploadFileError("This picture could not be prepared. Choose another file.");
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  const blob = await encode(canvas);

  if (options.maxEdge === undefined && blob.size >= file.size && file.size <= MAX_UPLOAD_BYTES && withinServerLimits(width, height)) return file;
  if (blob.size > MAX_UPLOAD_BYTES) throw new UploadFileError(TOO_LARGE);
  return new File([blob], jpegName(file.name), { type: "image/jpeg", lastModified: Date.now() });
}

/**
 * Prepares several files strictly one after another, reporting "N of M" before each starts.
 * Never runs two pictures through the canvas together.
 */
export async function prepareUploadFiles(
  files: readonly File[],
  onProgress?: (position: number, total: number) => void,
  options: PrepareOptions = {},
): Promise<File[]> {
  const prepared: File[] = [];
  for (let index = 0; index < files.length; index++) {
    onProgress?.(index + 1, files.length);
    prepared.push(await prepareUploadFile(files[index]!, options));
  }
  return prepared;
}
