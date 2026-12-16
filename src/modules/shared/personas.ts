import "server-only";
import type { Tx } from "@/server/db";

export type PersonaIdentity = { authUserId: string; email: string };

// Separate tables have no shared unique index. Take this transaction lock before
// checking either persona and keep it through the membership write. No provider I/O.
export async function lockPersonaGrants(tx: Tx) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('beautybox:persona-grants'))`;
}

export function identityMatch(identity: PersonaIdentity) {
  return {
    OR: [
      { authUserId: identity.authUserId },
      { email: { equals: identity.email.trim().toLowerCase(), mode: "insensitive" as const } },
    ],
  };
}
