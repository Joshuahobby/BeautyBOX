// Verification proves identity and authentication methods. Persona membership
// and authorization are resolved separately from server-owned records.

export type VerifiedStaffClaims = {
  authUserId: string;
  aal: "aal1" | "aal2";
  sessionId: string | null;
  readonly amrMethods: readonly string[];
  readonly passwordVerifiedAt?: Date | null;
  readonly totpVerifiedAt?: Date | null;
  /** When this session last signed in through an OAuth provider (the signed `oauth` amr entry). */
  readonly oauthVerifiedAt?: Date | null;
  /** The identities linked to the account, from the signed `app_metadata.providers` claim, lower case. */
  readonly providers?: readonly string[];
};

export type AuthInput = { cookies: CookieAccess; headers: Headers };

export type CookieAccess = {
  getAll(): { name: string; value: string }[];
  /** Absent in contexts that cannot write cookies (e.g. server components). */
  setAll?(cookies: { name: string; value: string; options?: Record<string, unknown> }[]): void;
};

export interface StaffIdentityVerifier {
  readonly provider: "SUPABASE" | "TEST";
  verify(input: AuthInput): Promise<VerifiedStaffClaims | null>;
}

/**
 * The Google identity the provider issued, as the server read it right after its own code exchange.
 * Never taken from user_metadata, which the account holder can edit.
 * `subject` is Google's own stable account id (`sub`), empty when the identity record has none.
 */
export type GoogleIdentity = { subject: string; email: string; emailVerified: boolean; name: string | null };

/** A session opened by the server's PKCE code exchange for the seller Google sign-in (DR-162). */
export type VendorOAuthSession = {
  claims: VerifiedStaffClaims;
  google: GoogleIdentity | null;
  /** Ends the session the exchange opened. Best effort: never throws. */
  discard(): Promise<void>;
};

export interface VendorOAuthExchanger {
  /** Exchanges the callback's code for a session, writing the session cookies through `input.cookies`. */
  exchange(code: string, input: AuthInput): Promise<VendorOAuthSession | null>;
}
