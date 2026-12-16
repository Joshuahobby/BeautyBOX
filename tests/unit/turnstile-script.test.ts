import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadTurnstileScript, resetTurnstileScriptForTests } from "@/lib/turnstile-script";

// Under the page's 'strict-dynamic' policy a script runs only if it carries the nonce of the document
// that is on screen. After a soft navigation the server renders with a newer nonce, so the nonce must
// come from the live page and never from something the server passed down.

type FakeScript = {
  src: string;
  async: boolean;
  defer: boolean;
  nonce: string;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  remove: ReturnType<typeof vi.fn>;
};

let appended: FakeScript[];
let documentNonce: string | null;
let fakeWindow: { turnstile?: { render: () => string; reset: () => void; remove: () => void } };

beforeEach(() => {
  resetTurnstileScriptForTests();
  appended = [];
  documentNonce = "live-nonce";
  fakeWindow = {};
  vi.stubGlobal("window", fakeWindow);
  vi.stubGlobal("document", {
    querySelector: (selector: string) => (selector === "script[nonce]" && documentNonce !== null ? { nonce: documentNonce } : null),
    createElement: (): FakeScript => ({ src: "", async: false, defer: false, nonce: "", onload: null, onerror: null, remove: vi.fn() }),
    head: { appendChild: (script: FakeScript) => void appended.push(script) },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const api = () => ({ render: () => "id", reset: () => undefined, remove: () => undefined });

describe("loadTurnstileScript", () => {
  it("takes the nonce from the script on the live page", async () => {
    const pending = loadTurnstileScript();
    expect(appended).toHaveLength(1);
    expect(appended[0]!.nonce).toBe("live-nonce");
    expect(appended[0]!.src).toContain("https://challenges.cloudflare.com/turnstile/v0/api.js");
    expect(appended[0]!.src).toContain("render=explicit");
    fakeWindow.turnstile = api();
    appended[0]!.onload?.();
    await expect(pending).resolves.toBe(fakeWindow.turnstile);
  });

  it("sets no nonce when the page has none", () => {
    documentNonce = null;
    void loadTurnstileScript().catch(() => undefined);
    expect(appended[0]!.nonce).toBe("");
  });

  it("does not inject a script when Cloudflare's is already loaded", async () => {
    fakeWindow.turnstile = api();
    await expect(loadTurnstileScript()).resolves.toBe(fakeWindow.turnstile);
    expect(appended).toEqual([]);
  });

  it("shares one script between callers", () => {
    void loadTurnstileScript().catch(() => undefined);
    void loadTurnstileScript().catch(() => undefined);
    expect(appended).toHaveLength(1);
  });

  it("removes a script that failed to load and lets the next attempt inject a clean one", async () => {
    const first = loadTurnstileScript();
    appended[0]!.onerror?.();
    await expect(first).rejects.toThrow();
    expect(appended[0]!.remove).toHaveBeenCalledTimes(1);

    documentNonce = "newer-live-nonce";
    const second = loadTurnstileScript();
    expect(appended).toHaveLength(2);
    expect(appended[1]!.nonce).toBe("newer-live-nonce");
    fakeWindow.turnstile = api();
    appended[1]!.onload?.();
    await expect(second).resolves.toBe(fakeWindow.turnstile);
  });
});
