import "server-only";
import { canInterpret } from "@/adapters/neza/hosted";
import { requireNezaSettings } from "@/modules/neza/access";
import { nezaProfile } from "@/modules/neza/budget";

/**
 * What a Neza launcher may show. Only the public notice revision crosses to the browser:
 * never a provider key, tariff, model or allowance.
 *
 * The panel has a reviewed notice for the local simulated assistant and for the hosted
 * OpenRouter profile (DR-111; notice v2 for written answers, DR-113). Any other profile, or a hosted profile without its key,
 * gets guided choices only, so no question box appears that could not be answered.
 */
export type NezaDisclosure = "synthetic-v1" | "openrouter-v2";
export type NezaSurface = { disclosureVersion: NezaDisclosure | null };

const NOTICES: readonly string[] = ["synthetic-v1", "openrouter-v2"] satisfies NezaDisclosure[];

/**
 * Server gate for both launchers, the same gate as the Neza routes (local or test
 * environment and live settings enable Neza). Returns null (no launcher) otherwise; a
 * failed settings read hides Neza and leaves the rest of the page working.
 */
export async function nezaSurface(): Promise<NezaSurface | null> {
  const settings = await requireNezaSettings().catch(() => null);
  if (!settings) return null;
  const version = nezaProfile(settings.nezaProfile)?.disclosureVersion ?? null;
  const ready = version !== null && NOTICES.includes(version) && canInterpret(settings.nezaProfile);
  return { disclosureVersion: ready ? (version as NezaDisclosure) : null };
}
