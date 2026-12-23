import { Notice } from "@/components/ui/Notice";
import { getKnowledgeCounters, listKnowledgeEntries } from "@/modules/neza/knowledge-admin";
import { staffPageAccess } from "@/server/staff-page";
import { NezaKnowledgeClient } from "./NezaKnowledgeClient";

export const dynamic = "force-dynamic";

// Staff → Neza knowledge (Phase 2 M3c, CC-56): what staff write for Neza to answer from, in English
// and in French, and the counters that show what shoppers ask. ADMIN and OPERATIONS only. The page
// loads the latest entries and the last 30 UTC days; the screen reads the rest from the staff API.
export default async function NezaKnowledgePage() {
  const access = await staffPageAccess("neza.knowledgeWrite");
  if (access.kind === "NONE") return null;
  if (access.kind === "FORBIDDEN") return <Notice tone="warning" title="Your role does not include Neza knowledge." />;
  const [entries, counters] = await Promise.all([
    listKnowledgeEntries(access.staff, {}),
    getKnowledgeCounters(access.staff, {}),
  ]);
  return <NezaKnowledgeClient initialEntries={entries.items} initialCursor={entries.nextCursor} initialCounters={counters} />;
}
