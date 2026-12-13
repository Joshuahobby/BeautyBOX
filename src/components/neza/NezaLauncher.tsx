import { nezaSurface } from "@/modules/neza/surface";
import { NezaChat } from "./NezaChat";

/** Server gate: renders nothing unless Neza is ready to answer (switched on, approved
 *  profile, key present, allowance set). Mounted once in the shop layout, so the floating
 *  launcher and the conversation follow the shopper across pages. */
export async function NezaLauncher() {
  const surface = await nezaSurface();
  if (!surface) return null;
  return <NezaChat disclosureVersion={surface.disclosureVersion} support={surface.support} />;
}
