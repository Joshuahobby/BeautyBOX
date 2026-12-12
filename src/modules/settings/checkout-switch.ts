import "server-only";
import type { SettingsVersion } from "@/generated/prisma/client";
import type { Db } from "@/server/db";
import { now } from "@/modules/shared/clock";

/**
 * Incident fallback behind `npm run ops:checkout` (scripts/ops/checkout-switch.ts). Writes
 * a NEW settings version that copies every other column of the latest version, including
 * the Neza pilot controls (CC-44), and an audit event. Returns null when nothing changes.
 */
export async function switchCheckout(
  client: Db,
  enabled: boolean,
  reason: string,
): Promise<SettingsVersion | null> {
  return client.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('settings_versions'))`;
    const latest = await tx.settingsVersion.findFirstOrThrow({ orderBy: { version: "desc" } });
    if (latest.checkoutEnabled === enabled) return null;
    const { id: _id, version, createdAt: _createdAt, supportContact, ...rest } = latest;
    const next = await tx.settingsVersion.create({
      data: { ...rest, supportContact: supportContact ?? undefined, version: version + 1, checkoutEnabled: enabled, reason, createdByStaffId: null },
    });
    await tx.auditEvent.create({
      data: {
        actorType: "SYSTEM",
        actorId: null,
        entityType: "settings",
        entityId: next.id,
        action: enabled ? "CHECKOUT_RESUMED" : "CHECKOUT_PAUSED",
        beforeSummary: { version, checkoutEnabled: latest.checkoutEnabled },
        afterSummary: { version: next.version, checkoutEnabled: enabled },
        reason: `ops script: ${reason}`,
        occurredAt: now(),
      },
    });
    return next;
  });
}
