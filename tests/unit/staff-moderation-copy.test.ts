import { expect, it } from "vitest";
import { moderationDoneMessage } from "@/components/staff/labels";

// D4: Staff → Moderation says the seller was told only when an e-mail was queued.
it("says the seller was told only when an e-mail was queued", () => {
  expect(moderationDoneMessage("APPROVE", true)).toBe("Product approved. The seller has been told.");
  expect(moderationDoneMessage("REJECT", true)).toBe("Product sent back. The seller has been told and can see your note.");
  expect(moderationDoneMessage("SUSPEND", true)).toBe("Product paused. The seller has been told and can see your note.");
  expect(moderationDoneMessage("APPROVE", false)).toBe("Product approved. No e-mail was sent: the shop has no address to send it to.");
  expect(moderationDoneMessage("REJECT", false)).toBe("Product sent back. The seller can see your note in the seller app. No e-mail was sent: the shop has no address to send it to.");
  expect(moderationDoneMessage("SUSPEND", false)).toBe("Product paused. The seller can see your note in the seller app. No e-mail was sent: the shop has no address to send it to.");
});
