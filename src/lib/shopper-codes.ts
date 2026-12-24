import { ApiError } from "@/lib/api-client";

// What this tab keeps about an e-mailed code, so that a reload does not lose the step: the code's id, when
// it ends, when another may be asked for and whether a try with it got no answer. Never the address or the code itself. The names start with
// bb_code_, which src/lib/shopper-device.ts removes when a shopper leaves.

export type CodeUse = "login" | "connect" | "claim" | "deletion";

const CODE_MINUTES = 10;
export const CODE_EXPIRED = "Your code has expired. Ask for a new one.";

const codeKey = (use: CodeUse) => `bb_code_${use}`;
const waitKey = (use: CodeUse) => `bb_code_wait_${use}`;

function read(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, value: string | null) {
  try {
    if (value === null) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, value);
  } catch {
    // Everything still works; it only does not survive a reload.
  }
}

/** The end is this device's own time, so that a phone with a wrong clock can still use its code. */
export function keepCode(use: CodeUse, codeId: string) {
  write(codeKey(use), JSON.stringify({ codeId, expiresAt: new Date(Date.now() + CODE_MINUTES * 60_000).toISOString() }));
}
export const forgetCode = (use: CodeUse) => write(codeKey(use), null);

type Kept = { codeId: string; expiresAt?: unknown; tried?: unknown };
function kept(use: CodeUse): Kept | null {
  try {
    const saved = JSON.parse(read(codeKey(use)) ?? "null") as { codeId?: unknown } | null;
    return saved && typeof saved.codeId === "string" ? (saved as Kept) : null;
  } catch {
    return null;
  }
}

/** `tried`: the code was sent once and no answer came, so it may have worked. */
export function savedCode(use: CodeUse): { codeId: string; expired: boolean; tried: boolean } | null {
  const saved = kept(use);
  return saved && { codeId: saved.codeId, expired: !(Date.parse(String(saved.expiresAt)) > Date.now()), tried: saved.tried === true };
}
/** Set it before a try, and take it back when a clear answer has come. */
export function markTried(use: CodeUse, tried: boolean) {
  const saved = kept(use);
  if (saved) write(codeKey(use), JSON.stringify({ ...saved, tried }));
}

/** What to say under the code field when the server refused the code; null when it refused something else. */
export function codeProblem(use: CodeUse, error: unknown): string | null {
  if (!(error instanceof ApiError) || error.reason !== "PROOF_REJECTED") return null;
  return savedCode(use)?.expired ? CODE_EXPIRED : error.message;
}

export function keepWait(use: CodeUse, seconds: number) {
  write(waitKey(use), seconds > 0 ? String(Date.now() + seconds * 1000) : null);
}
/** Seconds left before another code may be asked for. */
export const waitLeft = (use: CodeUse) => Math.max(0, Math.ceil((Number(read(waitKey(use)) ?? 0) - Date.now()) / 1000));
