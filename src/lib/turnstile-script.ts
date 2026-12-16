"use client";

// Loads Cloudflare's Turnstile script once per page.
//
// The page's Content-Security-Policy uses 'strict-dynamic': browsers ignore the host allow-list and
// run an injected script only when it carries the nonce of the document that is on screen. The
// server renders every request with a new nonce, so a nonce handed down from the server can belong
// to a newer render than the page the person is looking at (after a soft navigation or a refresh)
// and would make the browser block the script. The nonce is therefore read from a script the
// framework already placed on the live page, the same way CspNonce does, and is never passed down.

export type TurnstileApi = {
  render: (container: HTMLElement, options: Record<string, unknown>) => string;
  reset: (widgetId?: string) => void;
  remove: (widgetId?: string) => void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

let scriptPromise: Promise<TurnstileApi> | null = null;

/** Clears the shared promise so each test starts from a page that has not loaded the script. */
export function resetTurnstileScriptForTests() {
  scriptPromise = null;
}

export function loadTurnstileScript(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  scriptPromise ??= new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT_URL;
    script.async = true;
    script.defer = true;
    const nonce = document.querySelector<HTMLScriptElement>("script[nonce]")?.nonce || "";
    if (nonce) script.nonce = nonce;
    script.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error("turnstile missing")));
    script.onerror = () => {
      // A failed element must not stay in <head>: the next attempt injects a fresh one.
      script.remove();
      reject(new Error("turnstile blocked"));
    };
    document.head.appendChild(script);
  }).catch((error) => {
    scriptPromise = null;
    throw error;
  });
  return scriptPromise;
}
