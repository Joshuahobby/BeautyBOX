import "server-only";
import { currentSettings } from "@/modules/settings/settings";
import { DomainError } from "@/modules/shared/errors";
import { serverEnv } from "@/server/env";

/** Until customer release is approved, the pilot exists only in local and test environments. */
export async function requireNezaSettings() {
  const env = serverEnv().APP_ENV;
  if (env === "local" || env === "test") {
    const settings = await currentSettings().catch(() => null);
    if (settings?.nezaEnabled) return settings;
  }
  throw new DomainError("PROVIDER_UNAVAILABLE", "Neza is unavailable.");
}
