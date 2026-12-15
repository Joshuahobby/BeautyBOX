import "server-only";
import { createServerClient } from "@supabase/ssr";
import type { CookieAccess, StaffIdentityVerifier, VerifiedStaffClaims } from "./types";

// Staff and vendors share a verifier. The JWT in the Supabase SSR cookies is
// verified with getClaims() (signature checked against the project's signing keys),
// never trusted from getSession(). Missing or malformed AMR grants no methods.

function methods(amr: unknown): string[] {
  if (!Array.isArray(amr)) return [];
  return amr.flatMap((entry) =>
    typeof entry?.method === "string" && entry.method.trim() ? [entry.method.trim().toLowerCase()] : [],
  );
}

export class SupabaseStaffVerifier implements StaffIdentityVerifier {
  readonly provider = "SUPABASE" as const;

  constructor(
    private readonly url: string,
    private readonly publishableKey: string,
  ) {}

  async verify(input: { cookies: CookieAccess }): Promise<VerifiedStaffClaims | null> {
    const supabase = createServerClient(this.url, this.publishableKey, {
      cookies: {
        getAll: () => input.cookies.getAll(),
        setAll: (cookies) => {
          // Token refresh writes rotated cookies where the context allows it.
          input.cookies.setAll?.(cookies.map((c) => ({ name: c.name, value: c.value, options: c.options as Record<string, unknown> })));
        },
      },
    });
    const { data, error } = await supabase.auth.getClaims();
    if (error || !data?.claims) return null;
    const claims = data.claims;
    if (claims.is_anonymous || typeof claims.sub !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(claims.sub)) return null;
    return {
      authUserId: claims.sub,
      aal: claims.aal === "aal2" ? "aal2" : "aal1",
      sessionId: typeof claims.session_id === "string" && claims.session_id.trim() ? claims.session_id : null,
      amrMethods: methods(claims.amr),
    };
  }
}
