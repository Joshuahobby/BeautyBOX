import "server-only";
import { createClient } from "@supabase/supabase-js";
import { DomainError } from "@/modules/shared/errors";

type Signup = { email: string; password: string };

export interface AuthAdminAdapter {
  createVendorUser(input: Signup): Promise<{ authUserId: string }>;
  revokeUserMfaAndSessions(authUserId: string): Promise<void>;
  /** Asks the provider to e-mail the sign-up confirmation link. Best effort: callers ignore a failure. */
  sendSignupConfirmation(email: string): Promise<void>;
  /**
   * Compensation for a sign-up whose shop could not be saved: removes the provider user.
   * Callers must first prove no vendor membership references it.
   */
  deleteUnregisteredUser(authUserId: string): Promise<void>;
  /**
   * Removes the provider user behind a deleted shopper account (DR-201); one that is already gone counts as
   * done. Callers must hold a PENDING identity deletion reservation, made after no membership was found.
   */
  deleteShopperUser(authUserId: string): Promise<void>;
}

const unavailable = () => new DomainError("PROVIDER_UNAVAILABLE", "Account management is unavailable.");
const duplicate = () => new DomainError("ACTION_NOT_ALLOWED", "This account cannot be registered as a vendor.");

export class SupabaseAuthAdminAdapter implements AuthAdminAdapter {
  private readonly admin;
  private readonly auth;

  private readonly appOrigin: string | undefined;

  /** `appOrigin` is where confirmation links lead back to; without it the provider's default applies. */
  constructor(url: string, secret: string, transport: typeof fetch = fetch, appOrigin?: string) {
    this.appOrigin = appOrigin;
    this.auth = createClient(url, secret, {
      global: { fetch: transport },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    }).auth;
    this.admin = this.auth.admin;
  }

  async createVendorUser({ email, password }: Signup) {
    const { data, error } = await this.admin.createUser({ email, password, email_confirm: false });
    if (error?.code === "email_exists" || error?.code === "user_already_exists") throw duplicate();
    if (error || !data.user) throw unavailable();
    return { authUserId: data.user.id };
  }

  async sendSignupConfirmation(email: string) {
    const { error } = await this.auth.resend({
      type: "signup",
      email,
      ...(this.appOrigin ? { options: { emailRedirectTo: `${this.appOrigin.replace(/\/+$/, "")}/vendor` } } : {}),
    });
    if (error) throw unavailable();
  }

  async deleteShopperUser(authUserId: string) {
    await this.deleteUnregisteredUser(authUserId);
  }

  async deleteUnregisteredUser(authUserId: string) {
    const { error } = await this.admin.deleteUser(authUserId);
    // Only the auth service itself says that the user is gone; a gateway or a wrong address answers 404 too.
    if (error && !(error.status === 404 && error.code === "user_not_found")) throw unavailable();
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
  readonly confirmationsSent: string[] = [];
  readonly deletedShoppers: string[] = [];
  private issued = 0;

  async createVendorUser({ email }: Signup) {
    const key = email.trim().toLowerCase();
    if (this.users.has(key)) throw duplicate();
    const authUserId = "00000000-0000-4000-8000-" + String(++this.issued).padStart(12, "0");
    this.users.set(key, authUserId);
    return { authUserId };
  }

  async revokeUserMfaAndSessions(authUserId: string) {
    this.revoked.add(authUserId);
  }

  async sendSignupConfirmation(email: string) {
    this.confirmationsSent.push(email.trim().toLowerCase());
  }

  async deleteShopperUser(authUserId: string) {
    this.deletedShoppers.push(authUserId);
  }

  async deleteUnregisteredUser(authUserId: string) {
    for (const [email, id] of this.users) if (id === authUserId) this.users.delete(email);
  }
}
