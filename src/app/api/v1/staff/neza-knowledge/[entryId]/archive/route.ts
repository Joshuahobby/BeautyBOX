import type { NextRequest } from "next/server";
import { z } from "@/lib/validation";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { archiveKnowledgeEntry, knowledgeTransitionInput } from "@/modules/neza/knowledge-admin";
import { notFound } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";

// Contract archiveNezaKnowledge (CC-56; ADMIN and OPERATIONS): Neza stops answering from the entry
// at once. Nothing is deleted; publishing brings it back.
export const POST = withApi<{ entryId: string }>(async (request: NextRequest, { entryId }, ctx) => {
  assertSameOrigin(request);
  const staff = await staffFrom(request, "neza.knowledgeWrite", ctx.requestId);
  if (!z.uuid().safeParse(entryId).success) throw notFound();
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, knowledgeTransitionInput);
  return jsonResponse(await archiveKnowledgeEntry(staff, entryId, body, key, ctx.requestId), { requestId: ctx.requestId });
});
