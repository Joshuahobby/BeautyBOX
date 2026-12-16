"use client";

import { useEffect } from "react";
import { VENDOR_SCOPE, VENDOR_WORKER_PATH } from "@/pwa/vendor-policy";

/**
 * The one owner of the seller app's service worker: rendered only by the /vendor layout, so /sell
 * and the shop never register it. It also hands the worker the public business phone for the
 * offline screen (or null, so a removed number is forgotten). Nothing else is passed on.
 */
export function VendorAppRegistration({ supportPhone }: { supportPhone: string | null }) {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    let disposed = false;
    const message = { type: "BB_VENDOR_CONTACT", phone: supportPhone };
    void navigator.serviceWorker
      .register(VENDOR_WORKER_PATH, { scope: VENDOR_SCOPE, updateViaCache: "none" })
      .then((registration) => {
        if (disposed) return;
        // Tell every worker version of this registration, so an update keeps the same number.
        for (const worker of [registration.active, registration.waiting, registration.installing])
          worker?.postMessage(message);
        const installing = registration.installing;
        installing?.addEventListener("statechange", () => {
          if (!disposed && installing.state === "activated") installing.postMessage(message);
        });
      })
      .catch(() => {});
    return () => {
      disposed = true;
    };
  }, [supportPhone]);
  return null;
}
