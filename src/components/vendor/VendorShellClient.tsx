"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { announceSellerSignOut } from "@/lib/seller-draft";
import { vendorAuthClient } from "@/lib/supabase-browser";

export function VendorSignOutButton() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      variant="quiet"
      busy={busy}
      onClick={async () => {
        setBusy(true);
        // No copy of an unfinished application is left on a device the seller signs out of, and any
        // other open /sell screen stops saving before the session ends.
        announceSellerSignOut();
        try {
          await vendorAuthClient().auth.signOut();
        } catch {
          // Nothing to end if sign-in was never configured here; still leave the workspace.
        } finally {
          announceSellerSignOut("done");
          router.replace("/vendor/sign-in");
          router.refresh();
        }
      }}
    >
      Sign out
    </Button>
  );
}
