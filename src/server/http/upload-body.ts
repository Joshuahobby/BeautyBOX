import "server-only";
import type { NextRequest } from "next/server";
import { DomainError } from "@/modules/shared/errors";

/** Reads a raw upload body, refusing anything over the limit without buffering it all. */
export async function boundedBody(request: NextRequest, maxBytes: number, tooLarge: string): Promise<Buffer> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw new DomainError("VALIDATION_ERROR", tooLarge, { httpStatus: 413 });
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new DomainError("VALIDATION_ERROR", tooLarge, { httpStatus: 413 });
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
