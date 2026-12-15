import "server-only";
import { createClient } from "@supabase/supabase-js";
import { DomainError } from "@/modules/shared/errors";

type Signup = { email: string; password: string };

export interface AuthAdminAdapter {
  createVendorUser(input: Signup): Promise<{ authUserId: string }>;
  revokeUserMfaAndSessions(authUserId: string): Promise<void>;
}

const unavailable = () => new DomainError("PROVIDER_UNAVAILABLE", "Account management is unavailable.");
const duplicate = () => new DomainError("ACTION_NOT_ALLOWED", "This account cannot be registered as a vendor.");

export class SupabaseAuthAdminAdapter implements AuthAdminAdapter {
  private readonly admin;

  constructor(url: string, secret: string, transport: typeof fetch = fetch) {
    this.admin = createClient(url, secret, {
      global: { fetch: transport },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    }).auth.admin;
  }

  async createVendorUser({ email, password }: Signup) {
    const { data, error } = await this.admin.createUser({ email, password, email_confirm: false });
    if (error?.code === "email_exists" || error?.code === "user_already_exists") throw duplicate();
    if (error || !data.user) throw unavailable();
    return { authUserId: data.user.id };
  }

  async revokeUserMfaAndSessions(userId: string) {
    // admin.signOut requires the vendor's JWT. Use GoTrue's ban operation by
    // user id to revoke refresh sessions without impersonating the vendor.
    // Never shorten an existing ban. The app blocks even unexpired access JWTs
    // via RECOVERY_PENDING before entering this method.
    const user = await this.admin.getUserById(userId);
    if (user.error || !user.data.user) throw unavailable();
    const until = user.data.user.banned_until;
    if (!until || Date.parse(until) <= Date.now()) {
      const ban = await this.admin.updateUserById(userId, { ban_duration: "1m" });
      if (ban.error) throw unavailable();
    }
    const { data, error } = await this.admin.mfa.listFactors({ userId });
    if (error) throw unavailable();
    for (const factor of data.factors) {
      const result = await this.admin.mfa.deleteFactor({ userId, id: factor.id });
      if (result.error) throw unavailable();
    }
  }
}

export class FakeAuthAdminAdapter implements AuthAdminAdapter {
  private readonly users = new Map<string, string>();
  readonly revoked = new Set<string>();

  async createVendorUser({ email }: Signup) {
    const key = email.trim().toLowerCase();
    if (this.users.has(key)) throw duplicate();
    const authUserId = "00000000-0000-4000-8000-" + String(this.users.size + 1).padStart(12, "0");
    this.users.set(key, authUserId);
    return { authUserId };
  }

  async revokeUserMfaAndSessions(authUserId: string) {
    this.revoked.add(authUserId);
  }
}
