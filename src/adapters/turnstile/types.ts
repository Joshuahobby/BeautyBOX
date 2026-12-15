export type TurnstileChallenge = {
  token: string;
  expectedAction: string;
  remoteIp?: string;
};

export interface TurnstileVerifier {
  verify(challenge: TurnstileChallenge): Promise<boolean>;
}
