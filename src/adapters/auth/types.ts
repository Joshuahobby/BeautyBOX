// Verification proves identity and authentication methods. Persona membership
// and authorization are resolved separately from server-owned records.

export type VerifiedStaffClaims = {
  authUserId: string;
  aal: "aal1" | "aal2";
  sessionId: string | null;
  readonly amrMethods: readonly string[];
  readonly passwordVerifiedAt?: Date | null;
  readonly totpVerifiedAt?: Date | null;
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
