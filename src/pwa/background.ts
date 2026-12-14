export async function registerSync() {
  if (!("serviceWorker" in navigator)) return;
  const registration = (await navigator.serviceWorker.getRegistration()) as
    | (ServiceWorkerRegistration & {
        sync?: { register: (tag: string) => Promise<void> };
      })
    | undefined;
  await registration?.sync?.register("bb-cart");
}
