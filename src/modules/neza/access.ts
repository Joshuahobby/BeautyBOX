import "server-only";
import { currentSettings } from "@/modules/settings/settings";
import { DomainError } from "@/modules/shared/errors";

/**
 * Neza runs only where staff switched it on in the live settings. In staging and production
 * that switch is the customer release (DR-111): it is off by default, and only a profile
 * approved for the environment can answer typed questions (see interpreterFor).
 */
export async function requireNezaSettings() {
  const settings = await currentSettings().catch(() => null);
  if (settings?.nezaEnabled) return settings;
  throw new DomainError("PROVIDER_UNAVAILABLE", "Neza is unavailable.");
}
