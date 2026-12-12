import { nezaSurface } from "@/modules/neza/surface";
import { NezaPanel } from "./NezaPanel";

/** Server gate: renders nothing unless Neza is enabled for this environment. */
export async function NezaLauncher({ placement }: { placement: "shop" | "help" }) {
  const surface = await nezaSurface();
  if (!surface) return null;
  return (
    <NezaPanel
      disclosureVersion={surface.disclosureVersion}
      placement={placement}
    />
  );
}
