/// <reference lib="webworker" />
import { approvedVendorPush, approvedVendorPushPath } from "./vendor-push-copy";

// Seller push (zero-PII). Only an approved entry's fixed title, body and path are ever shown; any
// other payload shows one fixed generic notice, never its own text. A tap never navigates an open
// window (that could discard a form in progress): it focuses a window already at the path, or
// opens a new one. The seller page re-checks the seller's access itself.

export async function handleVendorPush(event: PushEvent, worker: ServiceWorkerGlobalScope) {
  let payload: unknown = null;
  try {
    payload = event.data?.json() ?? null;
  } catch {
    payload = null;
  }
  // Every push shows a notification (browsers require it); unknown ones get the generic copy.
  const message = approvedVendorPush(payload);
  await worker.registration.showNotification(message.title, {
    body: message.body,
    icon: "/pwa/icon-192.png",
    lang: "en",
    data: { path: message.path },
  });
}

export async function openVendorPush(event: NotificationEvent, worker: ServiceWorkerGlobalScope) {
  event.notification.close();
  const path = approvedVendorPushPath(event.notification.data?.path);
  const target = new URL(path, worker.location.origin);
  const windows = await worker.clients.matchAll({ type: "window", includeUncontrolled: true });
  const same = windows.find((client) => {
    const url = new URL(client.url);
    return url.origin === target.origin && url.pathname === target.pathname;
  });
  if (same) {
    try {
      await same.focus();
      return;
    } catch {}
  }
  // openWindow resolves to null when the browser does not hand back the new window.
  await worker.clients.openWindow(target.href).catch(() => null);
}
