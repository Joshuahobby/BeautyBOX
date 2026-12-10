import "server-only";
import { requireNezaSettings } from "@/modules/neza/access";

/**
 * What a Neza launcher may show. Only the public notice revision crosses to the browser:
 * never a provider key, tariff, model or allowance.
 *
 * Until the founder approves a processor (plan task 7), the only profile the panel can
 * describe is the local simulated assistant. Any other profile gets guided choices only,
 * because the panel cannot name a processor it has no reviewed notice for.
 */
export type NezaSurface = { disclosureVersion: "synthetic-v1" | null };

/**
 * Server gate for both launchers, the same gate as the Neza routes (local or test
 * environment and live settings enable Neza). Returns null (no launcher) otherwise; a
 * failed settings read hides Neza and leaves the rest of the page working.
 */
export async function nezaSurface(): Promise<NezaSurface | null> {
  const settings = await requireNezaSettings().catch(() => null);
  if (!settings) return null;
  return {
    disclosureVersion:
      settings.nezaProfile === "synthetic-v1" ? "synthetic-v1" : null,
  };
}
