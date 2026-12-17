"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/Button";
import { VENDOR_SHELL_COPY } from "@/components/vendor/labels";
import styles from "@/components/vendor/Vendor.module.css";
import { turnOffVendorAlerts, turnOnVendorAlerts, vendorAlertsState, type VendorAlertsState } from "@/lib/vendor-alerts";

/**
 * Home's "Shop updates" section: its heading, lead and the "Turn on shop updates" control. The whole
 * section renders nothing until it knows this browser's state, nor while seller push is off (pushKey
 * null) or the browser cannot receive alerts, so there is never a heading with nothing under it.
 * Permission is asked only when the seller taps the button.
 */
export function VendorAlertsButton({ pushKey }: { pushKey: string | null }) {
  const [state, setState] = useState<VendorAlertsState | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!pushKey) return;
    let active = true;
    // Not confirmed by the server (or no connection): offer the button; enrolling again is harmless.
    void vendorAlertsState(pushKey)
      .then((next) => active && setState(next))
      .catch(() => active && setState("off"));
    return () => {
      active = false;
    };
  }, [pushKey]);

  if (!pushKey || state === null || state === "unsupported") return null;

  async function change(next: () => Promise<VendorAlertsState>) {
    if (!pushKey) return;
    setBusy(true);
    setFailed(false);
    try {
      setState(await next());
    } catch {
      setFailed(true);
      // Show what is true now, not what was asked for.
      setState(await vendorAlertsState(pushKey).catch(() => "off" as const));
    } finally {
      setBusy(false);
    }
  }

  // After a failed change, only the error and the button for the true state show: no sentence that
  // claims alerts are on or off next to an error saying the change did not happen.
  return (
    <section className={styles.fieldset} aria-labelledby="alerts-title">
      <h2 id="alerts-title" className="section-title">{VENDOR_SHELL_COPY.shopUpdates}</h2>
      <p className={styles.lead}>{VENDOR_SHELL_COPY.shopUpdatesLead}</p>
      {state === "blocked" ? (
        <p>Notifications are blocked for BeautyBOX in this browser&apos;s settings.</p>
      ) : (
        <div>
          {state === "on" ? (
            <>
              {failed ? null : <p>Shop updates are on for this phone.</p>}
              <Button variant="secondary" busy={busy} busyLabel="Turning off" onClick={() => void change(turnOffVendorAlerts)}>
                Turn off shop updates
              </Button>
            </>
          ) : (
            <Button busy={busy} busyLabel="Turning on" onClick={() => void change(() => turnOnVendorAlerts(pushKey))}>
              Turn on shop updates
            </Button>
          )}
          {failed ? <p role="status">Shop updates could not be changed. Check your connection and try again.</p> : null}
        </div>
      )}
    </section>
  );
}
