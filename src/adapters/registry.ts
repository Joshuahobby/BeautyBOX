import "server-only";
import { serverEnv } from "@/server/env";
import { FakeAuthAdminAdapter, SupabaseAuthAdminAdapter, type AuthAdminAdapter } from "./auth/admin";
import type { PaymentAdapter } from "./payments/types";
import type { PlacesAdapter, RoutingAdapter } from "./routing/types";
import type { SmsAdapter } from "./sms/types";
import type { EmailAdapter } from "./email/types";
import { DisabledEmailAdapter, FakeEmailAdapter } from "./email/fake";
import { ResendEmailAdapter } from "./email/resend";
import { FakePaymentAdapter } from "./payments/fake";
import { PAWAPAY_BASE_URLS, PawapayPaymentAdapter } from "./payments/pawapay";
import { GooglePlacesAdapter, GoogleRoutingAdapter } from "./routing/google";
import { BandsRoutingAdapter } from "./routing/bands";
import { FakePlacesAdapter, FakeRoutingAdapter } from "./routing/fake";
import { DisabledSmsAdapter, FakeSmsAdapter } from "./sms/fake";
import { AfricasTalkingSmsAdapter } from "./sms/africastalking";
import path from "node:path";
import type { MediaStorage } from "./storage/types";
import { LocalMediaStorage } from "./storage/local";
import { SupabaseMediaStorage } from "./storage/supabase";
import type { KycStorage } from "./storage/kyc-types";
import { LocalKycStorage } from "./storage/local-kyc";
import { SupabaseKycStorage } from "./storage/supabase-kyc";
import type { PdfFlattenerAdapter } from "./pdf/types";
import { FakePdfFlattenerAdapter } from "./pdf/fake";
import { HttpPdfFlattenerAdapter } from "./pdf/http";
import type { TurnstileVerifier } from "./turnstile/types";
import { FakeTurnstileVerifier } from "./turnstile/fake";
import { CloudflareTurnstileVerifier } from "./turnstile/cloudflare";
import { DomainError } from "@/modules/shared/errors";

// Adapter selection is server configuration only; no request can choose a provider.
// Real adapters (pawaPay I07, Google I12, Africa's Talking I11) plug in here behind
// their gates. Selecting one that is not implemented fails closed.

type Overrides = {
  authAdmin?: AuthAdminAdapter;
  payments?: PaymentAdapter;
  routing?: RoutingAdapter;
  places?: PlacesAdapter;
  sms?: SmsAdapter;
  email?: EmailAdapter;
  media?: MediaStorage;
  kyc?: KycStorage;
  pdfFlattener?: PdfFlattenerAdapter;
  turnstile?: TurnstileVerifier;
};
let overrides: Overrides = {};
const cache: Overrides = {};

export function authAdminAdapter(): AuthAdminAdapter {
  if (overrides.authAdmin) return overrides.authAdmin;
  const env = serverEnv();
  if (env.APP_ENV === "test") return (cache.authAdmin ??= new FakeAuthAdminAdapter());
  if (env.STAFF_AUTH_PROVIDER !== "supabase" || !env.NEXT_PUBLIC_SUPABASE_URL || !env.SUPABASE_SECRET_KEY) {
    throw new DomainError("PROVIDER_UNAVAILABLE", "Account management is unavailable.");
  }
  return (cache.authAdmin ??= new SupabaseAuthAdminAdapter(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SECRET_KEY, fetch, env.APP_ORIGIN));
}

function buildPayment(): PaymentAdapter {
  const env = serverEnv();
  return env.PAYMENT_PROVIDER === "fake"
    ? new FakePaymentAdapter()
    : new PawapayPaymentAdapter({
        baseUrl:
          env.PAWAPAY_BASE_URL ??
          PAWAPAY_BASE_URLS[env.PAWAPAY_MODE ?? "sandbox"],
        apiToken: env.PAWAPAY_API_TOKEN!,
        signing:
          env.PAWAPAY_SIGNING_PRIVATE_KEY && env.PAWAPAY_SIGNING_KEY_ID
            ? {
                keyId: env.PAWAPAY_SIGNING_KEY_ID,
                privateKeyPem: env.PAWAPAY_SIGNING_PRIVATE_KEY,
              }
            : undefined,
      });
}

function buildRouting(): RoutingAdapter {
  const env = serverEnv();
  return env.ROUTING_PROVIDER === "fake"
    ? new FakeRoutingAdapter()
    : env.ROUTING_PROVIDER === "bands"
      ? new BandsRoutingAdapter()
      : new GoogleRoutingAdapter(
          env.GOOGLE_ROUTES_API_KEY!,
          env.GOOGLE_TWO_WHEELER_COVERAGE_APPROVED,
        );
}

function buildPlaces(): PlacesAdapter {
  const env = serverEnv();
  return env.ROUTING_PROVIDER === "fake"
    ? new FakePlacesAdapter()
    : new GooglePlacesAdapter(
        env.GOOGLE_PLACES_API_KEY ?? env.GOOGLE_ROUTES_API_KEY!,
      );
}

function buildSms(): SmsAdapter {
  const env = serverEnv();
  return env.SMS_PROVIDER === "fake"
    ? new FakeSmsAdapter()
    : env.SMS_PROVIDER === "disabled" || !env.AFRICASTALKING_SEND_ENABLED
      ? new DisabledSmsAdapter()
      : new AfricasTalkingSmsAdapter({
          sendEnabled: env.AFRICASTALKING_SEND_ENABLED,
          mode: env.AFRICASTALKING_MODE,
          appEnv: env.APP_ENV,
          username: env.AFRICASTALKING_USERNAME,
          apiKey: env.AFRICASTALKING_API_KEY,
          senderId: env.AFRICASTALKING_SENDER_ID,
        });
}

function buildEmail(): EmailAdapter {
  const env = serverEnv();
  return env.EMAIL_PROVIDER === "fake"
    ? new FakeEmailAdapter()
    : env.EMAIL_PROVIDER === "resend"
      ? new ResendEmailAdapter({
          apiKey: env.RESEND_API_KEY!,
          from: env.EMAIL_FROM,
          replyTo: env.EMAIL_REPLY_TO,
        })
      : new DisabledEmailAdapter();
}

function buildMedia(): MediaStorage {
  const env = serverEnv();
  return env.MEDIA_STORAGE === "local"
    ? new LocalMediaStorage(
        path.resolve(process.cwd(), ".local", "media", env.APP_ENV),
        env.APP_ORIGIN,
      )
    : new SupabaseMediaStorage(
        env.NEXT_PUBLIC_SUPABASE_URL!,
        env.SUPABASE_SECRET_KEY!,
        env.SUPABASE_PRIVATE_MEDIA_BUCKET,
        env.SUPABASE_PUBLIC_MEDIA_BUCKET,
      );
}

// Initialize only the requested adapter. A payment configuration failure must not
// prevent an independent distance-band quote, catalogue image or e-mail adapter.
export const paymentAdapter = () =>
  overrides.payments ?? (cache.payments ??= buildPayment());
export const routingAdapter = () =>
  overrides.routing ?? (cache.routing ??= buildRouting());
export const placesAdapter = () =>
  overrides.places ?? (cache.places ??= buildPlaces());
export const smsAdapter = () => overrides.sms ?? (cache.sms ??= buildSms());
export const emailAdapter = () =>
  overrides.email ?? (cache.email ??= buildEmail());
export const mediaStorage = () =>
  overrides.media ?? (cache.media ??= buildMedia());

export function kycStorage(): KycStorage {
  if (overrides.kyc) return overrides.kyc;
  const env = serverEnv();
  return (cache.kyc ??= env.MEDIA_STORAGE === "local"
    ? new LocalKycStorage(path.resolve(process.cwd(), ".local", "media", env.APP_ENV, "kyc"), env.APP_ORIGIN)
    : new SupabaseKycStorage(env.NEXT_PUBLIC_SUPABASE_URL!, env.SUPABASE_SECRET_KEY!,
        env.SUPABASE_KYC_QUARANTINE_BUCKET, env.SUPABASE_KYC_REVIEWED_BUCKET));
}

export function pdfFlattenerAdapter(): PdfFlattenerAdapter {
  if (overrides.pdfFlattener) return overrides.pdfFlattener;
  const env = serverEnv();
  if (env.PDF_FLATTENER_PROVIDER === "http") {
    return new HttpPdfFlattenerAdapter(env.PDF_FLATTENER_URL!, env.PDF_FLATTENER_SECRET!);
  }
  if (env.APP_ENV === "production") {
    throw new DomainError("PROVIDER_UNAVAILABLE", "PDF processing is unavailable.");
  }
  return new FakePdfFlattenerAdapter();
}

export function turnstileAdapter(): TurnstileVerifier {
  if (overrides.turnstile) return overrides.turnstile;
  const env = serverEnv();
  if (env.TURNSTILE_PROVIDER === "cloudflare") {
    return new CloudflareTurnstileVerifier(env.TURNSTILE_SECRET_KEY!, env.APP_ORIGIN);
  }
  // "disabled" (a hosted shop without Turnstile keys) refuses every check; so does production in any case.
  if (env.TURNSTILE_PROVIDER === "disabled" || env.APP_ENV === "production") {
    throw new DomainError("PROVIDER_UNAVAILABLE", "Turnstile verification is unavailable.");
  }
  return new FakeTurnstileVerifier();
}

/** Test hook: replace adapters (e.g. a fault-injecting payment provider). */
export function setAdaptersForTests(next: Overrides) {
  overrides = next;
}
