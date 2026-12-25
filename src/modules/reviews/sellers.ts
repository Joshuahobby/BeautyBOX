import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { maskPhone, normalizeRwandaMobile } from "@/modules/shared/phone";
import { decryptField } from "@/server/crypto";
import type { Db, Tx } from "@/server/db";

// Which shops a shopper belongs to (Phase 2 M4b, DR-204). Nobody reviews their own shop, and a review by
// any other seller waits for staff. Every member counts, also one who has left. This decides only about a
// review: it is no proof of identity and is never shown to anyone.

/** One mailbox however it is written: any case, without a +tag and, at Gmail, without dots. */
const mailbox = (address: Prisma.Sql) => {
  const local = Prisma.sql`split_part(split_part(lower(btrim(${address})), '@', 1), '+', 1)`;
  const domain = Prisma.sql`split_part(lower(btrim(${address})), '@', 2)`;
  return Prisma.sql`CASE WHEN ${domain} IN ('gmail.com', 'googlemail.com') THEN replace(${local}, '.', '') || '@gmail.com' ELSE ${local} || '@' || ${domain} END`;
};

function phoneIn(encrypted: string): string | null {
  try {
    const phone = normalizeRwandaMobile(decryptField(encrypted));
    return phone.ok ? phone.e164 : null;
  } catch {
    return null; // sealed with a key that is gone: it matches nobody
  }
}

/** The ids of the shops this shopper, or the people on this order, belong to. */
export async function shopsOf(
  client: Db | Tx, shopper: { email: string; supabaseUserId: string | null }, orderId: string,
): Promise<Set<string>> {
  const order = await client.order.findUniqueOrThrow({
    where: { id: orderId }, select: { recipientEmail: true, recipientPhone: true, attempts: { select: { payerPhoneEncrypted: true } } },
  });
  const addresses = Prisma.join([shopper.email, order.recipientEmail].filter((a): a is string => !!a).map((a) => mailbox(Prisma.sql`${a}::text`)));
  const recipient = normalizeRwandaMobile(order.recipientPhone);
  const phones = new Set([recipient.ok ? recipient.e164 : null, ...order.attempts.map((a) => phoneIn(a.payerPhoneEncrypted))].filter((p) => p !== null));
  const [byIdentity, byPhone] = [
    await client.$queryRaw<{ id: string }[]>`
      SELECT m.seller_id AS id FROM commerce.seller_memberships m
       WHERE ${mailbox(Prisma.sql`m.email`)} IN (${addresses}) OR m.auth_user_id = ${shopper.supabaseUserId}::uuid
      UNION SELECT s.id FROM commerce.sellers s WHERE s.contact_email IS NOT NULL AND ${mailbox(Prisma.sql`s.contact_email`)} IN (${addresses})`,
    // The number is sealed, so the masked copy finds the few that can match.
    await client.seller.findMany({
      where: { contactPhoneEncrypted: { not: null }, OR: [{ contactPhoneMasked: { in: [...phones].map(maskPhone) } }, { contactPhoneMasked: null }] },
      select: { id: true, contactPhoneEncrypted: true },
    }),
  ];
  const known = byPhone.filter((seller) => { const phone = phoneIn(seller.contactPhoneEncrypted!); return phone !== null && phones.has(phone); });
  return new Set([...byIdentity, ...known].map((seller) => seller.id));
}
