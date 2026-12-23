import type { NextRequest } from "next/server";
import { jsonResponse, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { getKnowledgeCounters, knowledgeCountersQuery, parseStrictQuery } from "@/modules/neza/knowledge-admin";
import { DomainError } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";

// Contract getNezaKnowledgeCounters (CC-56; ADMIN and OPERATIONS): Neza's aggregate counters over
// a range of UTC days, so staff can see what shoppers ask that Neza cannot answer yet. Codes and
// numbers only: no message, shopper or session is ever counted by name.
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  const staff = await staffFrom(request, "neza.knowledgeWrite", ctx.requestId);
  const query = parseStrictQuery(knowledgeCountersQuery, request.nextUrl.searchParams);
  if (!query) throw new DomainError("VALIDATION_ERROR", "Check the filters.");
  return jsonResponse(await getKnowledgeCounters(staff, query), { requestId: ctx.requestId });
});
