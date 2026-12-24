import "server-only";
import type { CustomerAddress } from "@/generated/prisma/client";
import { audit } from "@/modules/audit/audit";
import { validateDestination, validateRecipient } from "@/modules/checkout/checkout";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { hashToken } from "@/server/crypto";
import { db, transaction, type Tx } from "@/server/db";
import { lockActiveCustomer, type CustomerContext } from "./identity";

// Saved delivery addresses (Phase 2 M4a, DR-201): at most 5, checked by the same rules as checkout. An
// order keeps its own copy, so changing or removing an address never changes an order. Another
// customer's address answers 404, like one that does not exist.

export const MAX_ADDRESSES = 5;

export type AddressInput = {
  label: string;
  recipient: { name: string; phone: string; landmark?: string; instructions?: string };
  destination: { lat: number; lng: number };
  /** True makes this the default. Leaving it out or false never takes the default away. */
  isDefault?: boolean;
};
export type SavedAddress = {
  id: string;
  label: string;
  recipient: { name: string; phone: string; landmark: string | null; instructions: string | null };
  destination: { lat: number; lng: number };
  isDefault: boolean;
};

const view = (row: CustomerAddress): SavedAddress => ({
  id: row.id, label: row.label,
  recipient: { name: row.recipientName, phone: row.recipientPhone, landmark: row.landmark, instructions: row.instructions },
  destination: { lat: Number(row.lat), lng: Number(row.lng) },
  isDefault: row.isDefault,
});

/** PostgreSQL text cannot hold a NUL character; it would answer 500. */
const text = (value: string) => value.replaceAll("\u0000", "");

function validated(input: AddressInput) {
  const label = input.label.replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim();
  if (label.length < 1 || label.length > 40) {
    throw new DomainError("VALIDATION_ERROR", "Check the highlighted details.", {
      fieldErrors: [{ field: "label", message: "Name this address in 40 characters or fewer." }],
    });
  }
  const { recipient } = input;
  const to = validateRecipient({
    name: text(recipient.name), phone: recipient.phone,
    landmark: recipient.landmark && text(recipient.landmark), instructions: recipient.instructions && text(recipient.instructions),
  });
  const { lat, lng } = validateDestination(input.destination);
  return { label, recipientName: to.name, recipientPhone: to.phone, landmark: to.landmark, instructions: to.instructions, lat, lng };
}

/** The default first, then the newest. */
export async function listAddresses(customer: CustomerContext): Promise<SavedAddress[]> {
  const rows = await db().customerAddress.findMany({
    where: { customerId: customer.customerId }, orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }, { id: "asc" }],
  });
  return rows.map(view);
}

const record = (tx: Tx, customer: CustomerContext, addressId: string, action: string, requestId: string | null) =>
  audit(tx, { actor: { type: "CUSTOMER", id: customer.customerId }, entityType: "customer_address", entityId: addressId, action, requestId });

/**
 * Saves a new address, or replaces the whole of the one named by `addressId`. A repeated request with the
 * same Idempotency-Key answers with the address it saved the first time.
 */
export async function saveAddress(
  customer: CustomerContext, input: AddressInput, meta: { addressId?: string; idempotencyKey?: string; requestId: string | null },
): Promise<SavedAddress> {
  const data = validated(input);
  const { customerId } = customer;
  return transaction(async (tx) => {
    // Keyed: this record outlives the account, and a plain hash of a phone number can be guessed.
    const claim = meta.idempotencyKey
      ? await claimIdempotencyKey(tx, {
        scope: `customer:${customerId}:address:${meta.addressId ?? "new"}`, key: meta.idempotencyKey,
        requestHash: hashToken(requestHash("saveCustomerAddress", input)),
      })
      : null;
    await lockActiveCustomer(tx, customerId);
    if (claim?.kind === "REPLAY") {
      const saved = await tx.customerAddress.findFirst({ where: { id: claim.resourceId, customerId } });
      if (!saved) throw notFound(); // removed since
      return view(saved);
    }

    const existing = await tx.customerAddress.findMany({ where: { customerId }, select: { id: true, isDefault: true } });
    const current = existing.find((address) => address.id === meta.addressId);
    if (meta.addressId && !current) throw notFound();
    if (!current && existing.length >= MAX_ADDRESSES) {
      throw new DomainError("ACTION_NOT_ALLOWED", `You can save up to ${MAX_ADDRESSES} addresses. Remove one to add another.`);
    }
    const isDefault = input.isDefault === true || current?.isDefault === true || existing.length === 0;
    // One default at a time (a unique index), so the old one goes first.
    if (isDefault) await tx.customerAddress.updateMany({ where: { customerId, isDefault: true }, data: { isDefault: false } });
    const at = now();
    const saved = current
      ? await tx.customerAddress.update({ where: { id: current.id }, data: { ...data, isDefault, updatedAt: at } })
      : await tx.customerAddress.create({ data: { ...data, customerId, isDefault, createdAt: at, updatedAt: at } });
    await record(tx, customer, saved.id, "CUSTOMER_ADDRESS_SAVED", meta.requestId);
    if (claim) await completeIdempotencyKey(tx, claim.recordId, { resourceType: "customer_address", resourceId: saved.id, responseStatus: current ? 200 : 201 });
    return view(saved);
  });
}

/** Removes an address. When it was the default, the newest of the others takes its place. */
export async function removeAddress(customer: CustomerContext, addressId: string, requestId: string | null = null): Promise<void> {
  const { customerId } = customer;
  await transaction(async (tx) => {
    await lockActiveCustomer(tx, customerId);
    const address = await tx.customerAddress.findFirst({ where: { id: addressId, customerId }, select: { id: true, isDefault: true } });
    if (!address) throw notFound();
    await tx.customerAddress.delete({ where: { id: address.id } });
    if (address.isDefault) {
      const next = await tx.customerAddress.findFirst({ where: { customerId }, orderBy: [{ createdAt: "desc" }, { id: "asc" }], select: { id: true } });
      if (next) await tx.customerAddress.update({ where: { id: next.id }, data: { isDefault: true, updatedAt: now() } });
    }
    await record(tx, customer, address.id, "CUSTOMER_ADDRESS_REMOVED", requestId);
  });
}
