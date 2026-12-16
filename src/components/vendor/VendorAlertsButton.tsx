"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/Button";
import { turnOffVendorAlerts, turnOnVendorAlerts, vendorAlertsState, type VendorAlertsState } from "@/lib/vendor-alerts";

/**
 * The seller's "Turn on order alerts" control (placed on Home in Task 4). Renders nothing until it
 * knows this browser's state, nor while seller push is off (pushKey null) or the browser cannot
 * receive alerts. Permission is asked only when the seller taps the button.
 */
export function VendorAlertsButton({ pushKey }: { pushKey: string | null }) {
  const [state, setState] = useState<VendorAlertsState | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    void vendorAlertsState()
      .then((next) => active && setState(next))
      .catch(() => active && setState("off"));
    return () => {
      active = false;
    };
  }, []);

  if (!pushKey || state === null || state === "unsupported") return null;

  async function change(next: () => Promise<VendorAlertsState>) {
    setBusy(true);
    setFailed(false);
    try {
      setState(await next());
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  if (state === "blocked") return <p>Notifications are blocked for BeautyBOX in this browser&apos;s settings.</p>;
  return (
    <div>
      {state === "on" ? (
        <>
          <p>Order alerts are on for this phone.</p>
          <Button variant="secondary" busy={busy} busyLabel="Turning off" onClick={() => void change(turnOffVendorAlerts)}>
            Turn off order alerts
          </Button>
        </>
      ) : (
        <Button busy={busy} busyLabel="Turning on" onClick={() => void change(() => turnOnVendorAlerts(pushKey))}>
          Turn on order alerts
        </Button>
      )}
      {failed ? <p role="status">Order alerts could not be changed. Check your connection and try again.</p> : null}
    </div>
  );
}
