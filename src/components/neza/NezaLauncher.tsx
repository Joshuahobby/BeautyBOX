import { nezaSurface } from "@/modules/neza/surface";
import { NezaPanel } from "./NezaPanel";

/** Server gate: renders nothing unless Neza is switched on. Mounted once in the shop
 *  layout, so the floating launcher and the conversation follow the shopper across pages. */
export async function NezaLauncher() {
  const surface = await nezaSurface();
  if (!surface) return null;
  return <NezaPanel disclosureVersion={surface.disclosureVersion} />;
}
