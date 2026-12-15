import "server-only";
import type { TurnstileChallenge, TurnstileVerifier } from "./types";

export class FakeTurnstileVerifier implements TurnstileVerifier {
  async verify({ token }: TurnstileChallenge): Promise<boolean> {
    return token === "test-pass";
  }
}
