// The seller app's offline screen script. The screen itself is static HTML from /vendor/sw.js; this
// only wires "Try again": it reloads the page once the network answers, and says so when it does not.

const retry = document.getElementById("retry") as HTMLButtonElement | null;
const statusLine = document.getElementById("status");
let checking = false;

async function tryAgain() {
  if (checking) return;
  checking = true;
  if (retry) retry.disabled = true;
  if (statusLine) statusLine.textContent = "";
  try {
    // Any answer at all means the phone is back online; the worker never answers this from storage.
    await fetch("/pwa/icon-192.png", {
      method: "HEAD",
      cache: "no-store",
      credentials: "omit",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    location.reload();
  } catch {
    if (statusLine) statusLine.textContent = "Still no connection. Check mobile data and try again.";
    if (retry) retry.disabled = false;
    checking = false;
  }
}

retry?.addEventListener("click", () => void tryAgain());
window.addEventListener("online", () => void tryAgain());
// A suspended phone can miss the online event while switching apps.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && navigator.onLine) void tryAgain();
});

export {};
