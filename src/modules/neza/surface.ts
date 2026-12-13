import "server-only";
import { canChat } from "@/adapters/neza/hosted";
import { businessContact } from "@/content/beautybox";
import { requireNezaSettings } from "@/modules/neza/access";
import { nezaProfile } from "@/modules/neza/budget";

/**
 * What Neza's chat launcher may show (DR-114). Only the public notice revision and the
 * shop's public support contact cross to the browser: never a provider key, tariff, model
 * or allowance.
 *
 * The launcher appears only when a message could really be answered: Neza is switched on,
 * the selected profile is approved here and has its key, and a monthly allowance is set in
 * the profile's currency. Otherwise there is no chat button at all, so a shopper never
 * meets a chat that cannot reply (the cause of the "could not process" replies in
 * production on 12-13 December 2026). Staff see why in Settings.
 */
export type NezaDisclosure = "synthetic-v1" | "openrouter-v3";
export type NezaSurface = {
  disclosureVersion: NezaDisclosure;
  support: { phone: string | null; email: string | null };
};

const NOTICES: readonly string[] = ["synthetic-v1", "openrouter-v3"] satisfies NezaDisclosure[];

export type NezaReadiness = "READY" | "OFF" | "NO_PROFILE" | "NO_KEY" | "NO_ALLOWANCE";

/** Why Neza can or cannot chat, from the live settings. Pure, for Settings and the launcher. */
export function nezaReadiness(settings: {
  nezaEnabled: boolean;
  nezaProfile: string | null;
  nezaCurrency: string | null;
  nezaAllowanceMicros: bigint | number | null;
}, hasModel: (profileId: string | null) => boolean = canChat): NezaReadiness {
  if (!settings.nezaEnabled) return "OFF";
  const profile = nezaProfile(settings.nezaProfile);
  if (!profile || !NOTICES.includes(profile.disclosureVersion)) return "NO_PROFILE";
  if (!hasModel(profile.id)) return "NO_KEY";
  const allowance = settings.nezaAllowanceMicros === null ? null : Number(settings.nezaAllowanceMicros);
  if (allowance === null || !(allowance > 0) || settings.nezaCurrency !== profile.currency) return "NO_ALLOWANCE";
  return "READY";
}

/**
 * Server gate for the launcher, the same gate as the Neza routes. Returns null (no
 * launcher) unless Neza is ready; a failed settings read hides Neza and leaves the rest of
 * the page working.
 */
export async function nezaSurface(): Promise<NezaSurface | null> {
  const settings = await requireNezaSettings().catch(() => null);
  if (!settings || nezaReadiness(settings) !== "READY") return null;
  const contact = settings.supportContact;
  const support =
    contact && typeof contact === "object" && !Array.isArray(contact)
      ? (contact as { phone?: unknown; email?: unknown })
      : {};
  const text = (value: unknown, fallback: string) =>
    typeof value === "string" && value.trim() && value.length <= 80 ? value.trim() : fallback;
  return {
    disclosureVersion: nezaProfile(settings.nezaProfile)!.disclosureVersion as NezaDisclosure,
    support: {
      phone: text(support.phone, businessContact.phone),
      email: text(support.email, businessContact.email),
    },
  };
}
