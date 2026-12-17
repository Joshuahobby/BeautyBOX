"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { signOutSeller } from "@/lib/vendor-alerts";
import { vendorAuthClient } from "@/lib/supabase-browser";

export function VendorSignOutButton() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <>
      <Button
        variant="quiet"
        busy={busy}
        onClick={async () => {
          setBusy(true);
          setFailed(false);
          if (await signOutSeller(() => vendorAuthClient().auth, "global")) {
            router.replace("/vendor/sign-in");
            router.refresh();
          } else {
            setBusy(false);
            setFailed(true);
          }
        }}
      >
        {failed ? "Try signing out again" : "Sign out"}
      </Button>
      {failed ? <p role="alert">We could not sign you out. Check your connection and try again.</p> : null}
    </>
  );
}
