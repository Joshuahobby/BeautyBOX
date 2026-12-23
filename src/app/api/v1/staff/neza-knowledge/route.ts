import type { NextRequest } from "next/server";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import {
  createKnowledgeEntry,
  knowledgeCreateInput,
  knowledgeListQuery,
  listKnowledgeEntries,
  parseStrictQuery,
} from "@/modules/neza/knowledge-admin";
import { DomainError } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";

// Contract listNezaKnowledge (CC-56; ADMIN and OPERATIONS): what staff have written for Neza, the
// latest change first. Never cached. An unknown or repeated filter is 422, never ignored.
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  const staff = await staffFrom(request, "neza.knowledgeWrite", ctx.requestId);
  const query = parseStrictQuery(knowledgeListQuery, request.nextUrl.searchParams);
  if (!query) throw new DomainError("VALIDATION_ERROR", "Check the filters.");
  return jsonResponse(await listKnowledgeEntries(staff, query), { requestId: ctx.requestId });
});

// Contract createNezaKnowledge (CC-56; ADMIN and OPERATIONS): a new draft. Neza does not read it
// until it is published.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const staff = await staffFrom(request, "neza.knowledgeWrite", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, knowledgeCreateInput);
  return jsonResponse(await createKnowledgeEntry(staff, body, key, ctx.requestId), { status: 201, requestId: ctx.requestId });
});
