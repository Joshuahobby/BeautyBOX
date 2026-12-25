import "server-only";
import { cache } from "react";
import type { Db, Tx } from "@/server/db";
import { db } from "@/server/db";
import { serverEnv } from "@/server/env";
import type {
  DispatchLocation,
  SettingsVersion,
  Tariff,
} from "@/generated/prisma/client";
import type { PolicySwitches } from "@/content/policies";
import { DomainError } from "@/modules/shared/errors";

export type OperatingContext = {
  settings: SettingsVersion;
  tariff: Tariff;
  location: DispatchLocation;
};

/** Read once for a whole page, whose layouts and parts share it. Outside of a page, and in a transaction, read every time. */
export async function currentSettings(
  client: Db | Tx = db(),
): Promise<SettingsVersion> {
  return client === db() ? settingsOfPage() : latestSettings(client);
}
const settingsOfPage = cache(() => latestSettings(db()));

async function latestSettings(client: Db | Tx): Promise<SettingsVersion> {
  const settings = await client.settingsVersion.findFirst({
    orderBy: { version: "desc" },
  });
  if (!settings)
    throw new DomainError(
      "PROVIDER_UNAVAILABLE",
      "The shop is not configured yet.",
    );
  return settings;
}

/**
 * What the policies explain now (DR-206): what is on, and whether return requests or reviews were on before. No
 * settings version is ever changed or deleted, so the first one with a switch on answers that.
 */
export async function policySwitches(settings: SettingsVersion | null): Promise<PolicySwitches> {
  const before = async (where: { returnRequestsEnabled: true } | { reviewsEnabled: true }) =>
    (await db().settingsVersion.findFirst({ where, select: { id: true } }).catch(() => null)) !== null;
  const [returnRequests, reviews] = [settings?.returnRequestsEnabled === true, settings?.reviewsEnabled === true];
  const [requestsKept, reviewsKept] = await Promise.all([
    returnRequests || before({ returnRequestsEnabled: true }), reviews || before({ reviewsEnabled: true }),
  ]);
  return { accounts: settings?.shopperAccountsEnabled === true, returnRequests, reviews, requestsKept, reviewsKept };
}

export async function operatingContext(
  client: Db | Tx = db(),
): Promise<OperatingContext> {
  // Sequential on purpose: a transaction client runs one query at a time (pg warns on
  // concurrent queries on one connection).
  const settings = await currentSettings(client);
  const tariff = await client.tariff.findUniqueOrThrow({
    where: { id: settings.activeTariffId },
  });
  const location = await client.dispatchLocation.findUniqueOrThrow({
    where: { id: settings.activeLocationId },
  });
  return { settings, tariff, location };
}

export type PublicationBlock =
  | "CHECKOUT_DISABLED"
  | "TARIFF_NOT_APPROVED"
  | "ORIGIN_NOT_APPROVED"
  | "ORIGIN_INACTIVE"
  | "SETTINGS_NOT_VERIFIED"
  | "POLICIES_NOT_APPROVED"
  | "SUPPORT_CONTACT_MISSING"
  | "DELIVERY_PROMISE_MISSING"
  | "LIVE_PAYMENTS_DISABLED"
  | "PAYMENT_ADAPTER_NOT_LIVE"
  | "ROUTING_ADAPTER_NOT_LIVE"
  | "EMAIL_ADAPTER_NOT_LIVE"
  | "CUSTOMER_MESSAGES_DISABLED";

/**
 * Server-owned list of reasons a public paid checkout must stay closed (G2-G5).
 * Recomputed on every read; a client-supplied list is never evidence.
 */
export function publicationBlocks(ctx: OperatingContext): PublicationBlock[] {
  const env = serverEnv();
  const blocks: PublicationBlock[] = [];
  if (!ctx.settings.checkoutEnabled) blocks.push("CHECKOUT_DISABLED");
  if (
    ctx.tariff.approvalState !== "APPROVED" ||
    ctx.tariff.dataOrigin !== "VERIFIED"
  )
    blocks.push("TARIFF_NOT_APPROVED");
  if (
    ctx.location.approvalState !== "APPROVED" ||
    ctx.location.dataOrigin !== "VERIFIED"
  )
    blocks.push("ORIGIN_NOT_APPROVED");
  if (!ctx.location.isActive) blocks.push("ORIGIN_INACTIVE");
  if (ctx.settings.dataOrigin !== "VERIFIED")
    blocks.push("SETTINGS_NOT_VERIFIED");
  if (!ctx.settings.policiesApproved) blocks.push("POLICIES_NOT_APPROVED");
  if (!ctx.settings.supportContact) blocks.push("SUPPORT_CONTACT_MISSING");
  if (!ctx.settings.deliveryPromise) blocks.push("DELIVERY_PROMISE_MISSING");
  if (!ctx.settings.livePaymentsEnabled) blocks.push("LIVE_PAYMENTS_DISABLED");
  if (env.PAYMENT_PROVIDER !== "pawapay")
    blocks.push("PAYMENT_ADAPTER_NOT_LIVE");
  if (
    env.ROUTING_PROVIDER === "fake" ||
    (env.ROUTING_PROVIDER === "google" && !env.GOOGLE_TWO_WHEELER_COVERAGE_APPROVED)
  )
    blocks.push("ROUTING_ADAPTER_NOT_LIVE");
  // DR-057: e-mail is the launch channel for the order confirmation and private link.
  if (!ctx.settings.notificationsEnabled) blocks.push("CUSTOMER_MESSAGES_DISABLED");
  if (env.EMAIL_PROVIDER !== "resend") blocks.push("EMAIL_ADAPTER_NOT_LIVE");
  return blocks;
}

/**
 * Guard for quoting and payment initiation. In production every publication block
 * closes the sale flow. Elsewhere only the explicit checkout switch applies, so
 * synthetic rehearsals can run against fake adapters.
 */
export function assertSaleFlowOpen(ctx: OperatingContext): void {
  if (!ctx.settings.checkoutEnabled) {
    throw new DomainError(
      "PROVIDER_UNAVAILABLE",
      "Checkout is paused right now. Your basket is saved.",
    );
  }
  if (
    serverEnv().APP_ENV === "production" &&
    publicationBlocks(ctx).length > 0
  ) {
    throw new DomainError(
      "PROVIDER_UNAVAILABLE",
      "Checkout is not open yet. Your basket is saved.",
    );
  }
}

/** Kigali calendar date (YYYY-MM-DD) used for lot expiry comparisons. */
export function kigaliToday(at: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Kigali" }).format(
    at,
  );
}
