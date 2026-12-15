import "server-only";
import type { TurnstileChallenge, TurnstileVerifier } from "./types";

export class CloudflareTurnstileVerifier implements TurnstileVerifier {
  private readonly hostname: string;

  constructor(private readonly secret: string, appOrigin: string) {
    this.hostname = new URL(appOrigin).hostname;
  }

  async verify({ token, expectedAction, remoteIp }: TurnstileChallenge): Promise<boolean> {
    if (!token.trim() || !expectedAction.trim()) return false;
    const body = new URLSearchParams({ secret: this.secret, response: token });
    if (remoteIp) body.set("remoteip", remoteIp);
    try {
      const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
        method: "POST", body, signal: AbortSignal.timeout(5000), redirect: "error", cache: "no-store",
      });
      if (!response.ok) return false;
      const result = await response.json();
      return result?.success === true && result.hostname === this.hostname && result.action === expectedAction;
    } catch {
      // Do not expose provider details, tokens or keys on transport and parse failures.
      return false;
    }
  }
}
