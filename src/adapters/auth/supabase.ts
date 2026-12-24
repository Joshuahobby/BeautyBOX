import "server-only";
import { createServerClient } from "@supabase/ssr";
import type { User } from "@supabase/supabase-js";
import type {
  AuthInput, CookieAccess, GoogleIdentity, StaffIdentityVerifier, VendorOAuthExchanger, VendorOAuthSession, VerifiedStaffClaims,
} from "./types";

// Staff and vendors share a verifier. The JWT in the Supabase SSR cookies is
// verified with getClaims() (signature checked against the project's signing keys),
// never trusted from getSession(). Missing or malformed AMR grants no methods.

function authenticationMethods(amr: unknown) {
  const amrMethods: string[] = [];
  let passwordVerifiedAt: Date | null = null;
  let totpVerifiedAt: Date | null = null;
  let oauthVerifiedAt: Date | null = null;
  for (const entry of Array.isArray(amr) ? amr : []) {
    if (typeof entry?.method !== "string") continue;
    const method = entry.method.trim().toLowerCase();
    if (!method) continue;
    amrMethods.push(method);
    if (!Number.isFinite(entry.timestamp)) continue;
    const at = new Date(entry.timestamp * 1000);
    if (!Number.isFinite(at.getTime())) continue;
    if (method === "password" && (!passwordVerifiedAt || at > passwordVerifiedAt)) passwordVerifiedAt = at;
    if (method === "totp" && (!totpVerifiedAt || at > totpVerifiedAt)) totpVerifiedAt = at;
    if (method === "oauth" && (!oauthVerifiedAt || at > oauthVerifiedAt)) oauthVerifiedAt = at;
  }
  return { amrMethods, passwordVerifiedAt, totpVerifiedAt, oauthVerifiedAt };
}

/** The signed app_metadata.providers list (set by the provider, not editable by the user), lower case. */
function linkedProviders(appMetadata: unknown): string[] {
  const list = (appMetadata as { providers?: unknown } | null | undefined)?.providers;
  if (!Array.isArray(list)) return [];
  return list.flatMap((value) => (typeof value === "string" && value.trim() ? [value.trim().toLowerCase()] : []));
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function verifiedClaims(claims: Record<string, unknown> | null | undefined): VerifiedStaffClaims | null {
  if (!claims || claims.is_anonymous || typeof claims.sub !== "string" || !UUID.test(claims.sub)) return null;
  return {
    authUserId: claims.sub,
    aal: claims.aal === "aal2" ? "aal2" : "aal1",
    sessionId: typeof claims.session_id === "string" && claims.session_id.trim() ? claims.session_id : null,
    ...authenticationMethods(claims.amr),
    providers: linkedProviders(claims.app_metadata),
  };
}

function serverClient(url: string, publishableKey: string, cookies: CookieAccess) {
  return createServerClient(url, publishableKey, {
    cookies: {
      getAll: () => cookies.getAll(),
      setAll: (list) => {
        // Token refresh writes rotated cookies where the context allows it.
        cookies.setAll?.(list.map((c) => ({ name: c.name, value: c.value, options: c.options as Record<string, unknown> })));
      },
    },
  });
}

export class SupabaseStaffVerifier implements StaffIdentityVerifier {
  readonly provider = "SUPABASE" as const;

  constructor(
    private readonly url: string,
    private readonly publishableKey: string,
  ) {}

  async verify(input: { cookies: CookieAccess }): Promise<VerifiedStaffClaims | null> {
    const supabase = serverClient(this.url, this.publishableKey, input.cookies);
    const { data, error } = await supabase.auth.getClaims();
    if (error || !data?.claims) return null;
    return verifiedClaims(data.claims as Record<string, unknown>);
  }
}

/**
 * The Google identity on the user the exchange returned. Its e-mail and `email_verified` come from
 * Google through the provider's identity record, never from user_metadata (which the user can edit),
 * and must name the same address as the account.
 */
function googleIdentity(user: User): GoogleIdentity | null {
  const data = user.identities?.find((identity) => identity.provider === "google")?.identity_data;
  if (!data) return null;
  const email = typeof data.email === "string" ? data.email.trim() : "";
  if (!email || !user.email || email.toLowerCase() !== user.email.trim().toLowerCase()) return null;
  const name = [data.full_name, data.name].find((value) => typeof value === "string" && value.trim());
  const subject = typeof data.sub === "string" ? data.sub.trim() : "";
  return { subject, email, emailVerified: data.email_verified === true, name: typeof name === "string" ? name.trim() : null };
}

/** The seller Google callback's server-side PKCE exchange (`exchangeCodeForSession`). */
export class SupabaseVendorOAuthExchanger implements VendorOAuthExchanger {
  constructor(
    private readonly url: string,
    private readonly publishableKey: string,
  ) {}

  async exchange(code: string, input: AuthInput): Promise<VendorOAuthSession | null> {
    const supabase = serverClient(this.url, this.publishableKey, input.cookies);
    let exchanged: Awaited<ReturnType<typeof supabase.auth.exchangeCodeForSession>>;
    try {
      exchanged = await supabase.auth.exchangeCodeForSession(code);
    } catch {
      return null;
    }
    const { data, error } = exchanged;
    if (error || !data.session || !data.user) return null;
    const discard = async () => {
      await supabase.auth.signOut({ scope: "local" }).catch(() => undefined);
    };
    // The new access token is verified like any other, against the project's signing keys.
    const verified = await supabase.auth.getClaims(data.session.access_token).catch(() => null);
    const claims = verified && !verified.error ? verifiedClaims(verified.data?.claims as Record<string, unknown> | undefined) : null;
    if (!claims || claims.authUserId !== data.user.id) {
      await discard();
      return null;
    }
    return { claims, google: googleIdentity(data.user), discard };
  }
}
