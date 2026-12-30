import "server-only";
import type { Seller } from "@/generated/prisma/client";
import type { Tx } from "@/server/db";
import { enqueueVendorNotification, type VENDOR_EMAIL_TEMPLATES } from "./notifications";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Tells a shop about a change to something that moves its money or its goods (a payout account, a
 * pickup address): every active owner's sign-in address and, when it is another address, the shop's
 * contact e-mail, so one stolen sign-in cannot change it quietly. One notice per recipient and
 * `dedupeBase`, so a replay adds none. Returns how many are queued. The e-mail names nothing about the
 * change itself. Call it in the transaction that makes the change.
 */
export async function queueSecurityNotices(
  tx: Tx,
  seller: Pick<Seller, "id" | "contactEmail">,
  eventType: keyof typeof VENDOR_EMAIL_TEMPLATES,
  dedupeBase: string,
): Promise<number> {
  const owners = await tx.sellerMembership.findMany({
    where: { sellerId: seller.id, role: "OWNER", isActive: true }, select: { id: true, email: true }, orderBy: { createdAt: "asc" },
  });
  const recipients = owners.map((owner) => ({ email: owner.email.trim(), dedupeKey: `${dedupeBase}:owner:${owner.id}` }));
  const contact = seller.contactEmail?.trim();
  if (contact && !recipients.some((r) => r.email.toLowerCase() === contact.toLowerCase())) {
    recipients.push({ email: contact, dedupeKey: `${dedupeBase}:contact` });
  }
  const usable = recipients.filter((r) => EMAIL.test(r.email));
  for (const { email, dedupeKey } of usable) {
    await enqueueVendorNotification(tx, { eventType, sellerId: seller.id, recipientEmail: email, dedupeKey });
  }
  return usable.length;
}
