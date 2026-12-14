/// <reference lib="webworker" />
import { alertText, isEvent } from "./alerts";

// Ignore arbitrary text or URLs in a payload. A click opens the protected order
// route, which still checks the current browser's order access.
function target(value: unknown) {
  return typeof value === "string" &&
    /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value)
    ? "/orders/" + value
    : "/order-access";
}
export async function handlePush(
  event: PushEvent,
  worker: ServiceWorkerGlobalScope,
) {
  if (!event.data) return;
  let payload: unknown;
  try {
    payload = event.data.json();
  } catch {
    return;
  }
  if (!payload || typeof payload !== "object" || !("kind" in payload)) return;
  const { kind } = payload;
  const lang = "lang" in payload ? payload.lang : "en";
  const orderId =
    "orderId" in payload &&
    typeof payload.orderId === "string" &&
    target(payload.orderId) !== "/order-access"
      ? payload.orderId
      : null;
  if (!isEvent(kind)) return;
  await worker.registration.showNotification("BeautyBOX", {
    body: alertText[kind][lang === "fr" ? 1 : 0],
    icon: "/pwa/icon-192.png",
    lang: lang === "fr" ? "fr" : "en",
    data: { orderId },
  });
}
export async function openAlert(
  event: NotificationEvent,
  worker: ServiceWorkerGlobalScope,
) {
  event.notification.close();
  await worker.clients.openWindow(
    new URL(target(event.notification.data?.orderId), worker.location.origin)
      .href,
  );
}
