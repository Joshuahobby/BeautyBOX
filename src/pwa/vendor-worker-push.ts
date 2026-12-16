/// <reference lib="webworker" />
import { inVendorScope, VENDOR_SCOPE, vendorPath, vendorPushMessage } from "./vendor-policy";

// Seller push (zero-PII): a title, a body and a /vendor path. Anything else in a payload is ignored,
// and a tap opens only a page inside the seller app, which re-checks the seller's access itself.

export async function handleVendorPush(event: PushEvent, worker: ServiceWorkerGlobalScope) {
  if (!event.data) return;
  let payload: unknown;
  try {
    payload = event.data.json();
  } catch {
    return;
  }
  const message = vendorPushMessage(payload);
  if (!message) return;
  await worker.registration.showNotification(message.title, {
    body: message.body,
    icon: "/pwa/icon-192.png",
    lang: "en",
    data: { path: message.path },
  });
}

export async function openVendorPush(event: NotificationEvent, worker: ServiceWorkerGlobalScope) {
  event.notification.close();
  const target = new URL(vendorPath(event.notification.data?.path) ?? VENDOR_SCOPE, worker.location.origin).href;
  const windows = await worker.clients.matchAll({ type: "window", includeUncontrolled: true });
  const open = windows.find((client) => {
    const url = new URL(client.url);
    return url.origin === worker.location.origin && inVendorScope(url.pathname);
  });
  if (open) {
    try {
      // Only a window this worker controls can be moved; otherwise a new one opens below.
      await open.navigate(target);
      await open.focus();
      return;
    } catch {}
  }
  await worker.clients.openWindow(target);
}
