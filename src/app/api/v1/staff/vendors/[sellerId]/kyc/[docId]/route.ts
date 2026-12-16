import { NextResponse, type NextRequest } from "next/server";
import { jsonResponse, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { staffVendorKycQuery } from "@/server/http/staff-schemas";
import { DomainError } from "@/modules/shared/errors";
import { getStaffVendorKycMeta, readStaffVendorKycPage } from "@/modules/staff/vendors";

export const dynamic = "force-dynamic";

// Contract getStaffVendorKycDocument (CC-49; ADMIN, OPERATIONS). `?meta=1` describes the document as
// JSON; otherwise the response is one verified page image (`?page=1..10`, default 1). Every page read
// is audited, integrity-checked and never cached. Quarantined and purged documents are not found.
export const GET = withApi<{ sellerId: string; docId: string }>(async (request: NextRequest, { sellerId, docId }, ctx) => {
  const staff = await staffFrom(request, "vendors.readKyc", ctx.requestId);
  const parsed = staffVendorKycQuery.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!parsed.success) {
    const fieldErrors = parsed.error.issues.map((issue) => {
      const field = issue.code === "unrecognized_keys" ? issue.keys.join(",") : issue.path[0] ? String(issue.path[0]) : "query";
      return { field, message: field === "page" ? "Use a page number from 1 to 10." : field === "meta" ? "Use meta=1." : "Not accepted." };
    });
    throw new DomainError("VALIDATION_ERROR", "Check the document request.", { fieldErrors });
  }
  if (parsed.data.meta) return jsonResponse(await getStaffVendorKycMeta(staff, sellerId, docId), { requestId: ctx.requestId });
  const { bytes, headers } = await readStaffVendorKycPage(staff, sellerId, docId, Number(parsed.data.page ?? "1"));
  return new NextResponse(new Uint8Array(bytes), { status: 200, headers: { ...headers, "X-Request-Id": ctx.requestId } });
});
