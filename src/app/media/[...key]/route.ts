import { NextResponse, type NextRequest } from "next/server";
import { withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { readProductMedia } from "@/modules/media/uploads";
import { PUBLIC_PHOTO_CACHE_SECONDS } from "@/adapters/storage/types";
import { notFound } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";

// Product photos through the app: the storefront's images with local storage, and staff
// previews with any storage (DR-041; the storefront links to the public bucket when
// hosted). Approved product photos are served publicly (public, max-age=...) only when
// the photo is approved, the product is not archived, passes moderation (NOT_REQUIRED or
// APPROVED), and belongs to a sellable seller (isSellerSellable). Otherwise only
// signed-in staff with catalog.read see them (private, no-store); rejected photos are
// shown to nobody.
export const GET = withApi<{ key: string[] }>(async (request: NextRequest, { key }, ctx) => {
  const found = await readProductMedia(key.join("/"));
  if (!found) throw notFound();
  if (!found.approved) await staffFrom(request, "catalog.read", ctx.requestId);
  return new NextResponse(new Uint8Array(found.bytes), {
    status: 200,
    headers: {
      "Content-Type": "image/webp",
      "Content-Length": String(found.bytes.length),
      "X-Content-Type-Options": "nosniff",
      // Same lifetime as the public bucket, so removing a photo takes effect equally fast.
      "Cache-Control": found.approved ? `public, max-age=${PUBLIC_PHOTO_CACHE_SECONDS}` : "private, no-store",
    },
  });
});
