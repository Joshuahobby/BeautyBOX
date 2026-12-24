import "server-only";
import { hashToken } from "@/server/crypto";
import type { Tx } from "@/server/db";

export type PersonaIdentity = { authUserId: string; email: string };

// Separate tables have no shared unique index. Take this transaction lock before
// checking either persona and keep it through the membership write. No provider I/O.
export async function lockPersonaGrants(tx: Tx) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('beautybox:persona-grants'))`;
}

/**
 * The same address in any case. Prisma compares with ILIKE here, where `_` and `%` are wildcards: they are
 * escaped, so a_b@… never matches acb@…. Stored addresses may have capitals (Google sends them as they are).
 */
export const sameEmail = (email: string) => ({ equals: email.trim().toLowerCase().replace(/[\\%_]/g, "\\$&"), mode: "insensitive" as const });

export function identityMatch(identity: PersonaIdentity) {
  return {
    OR: [
      { authUserId: identity.authUserId },
      { email: sameEmail(identity.email) },
    ],
  };
}

/** The keyed hash an identity deletion reservation keeps instead of the address (Phase 2 M4a, DR-201). */
export const identityEmailHash = (email: string) => hashToken(`bb-identity-email|v1|${email.trim().toLowerCase()}`);

/**
 * A shopper deleted their account and the Supabase user behind it is about to be deleted, so no seller or
 * staff membership may be granted to it now. Call after lockPersonaGrants, which the deletion also takes.
 */
export async function hasPendingIdentityDeletion(tx: Tx, identity: PersonaIdentity): Promise<boolean> {
  const pending = await tx.identityDeletionReservation.findFirst({
    where: { state: "PENDING", OR: [{ supabaseUserId: identity.authUserId }, { emailHash: identityEmailHash(identity.email) }] },
    select: { id: true },
  });
  return pending !== null;
}

/**
 * Whether the provider user behind this address was deleted at or after `provenAt`, so a sign-in proven
 * before then names a user that no longer exists. Call after lockPersonaGrants.
 */
export async function identityDeletedSince(tx: Tx, email: string, provenAt: Date): Promise<boolean> {
  const done = await tx.identityDeletionReservation.findFirst({
    where: { state: "DONE", emailHash: identityEmailHash(email), updatedAt: { gte: provenAt } }, select: { id: true },
  });
  return done !== null;
}
