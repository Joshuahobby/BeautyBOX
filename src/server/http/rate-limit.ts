import "server-only";
import { db } from "@/server/db";
import { hashToken } from "@/server/crypto";
import { now } from "@/modules/shared/clock";
import { DomainError } from "@/modules/shared/errors";

// Fixed-window counters in PostgreSQL: correct across serverless instances without
// adding Redis (handoff Architecture). Identifiers are stored only as keyed hashes.

export const LIMITS = {
  vendorSignup: { limit: 5, windowSeconds: 1800 },
  vendorOAuth: { limit: 10, windowSeconds: 600 }, // seller Google sign-in intents per address (DR-162)
  vendorStepUpIssue: { limit: 5, windowSeconds: 1800 },
  vendorStepUpVerify: { limit: 15, windowSeconds: 3600 },
  vendorStepUpStatus: { limit: 60, windowSeconds: 600 }, // looking up a code that is already open
  vendorKycUpload: { limit: 20, windowSeconds: 600 },
  vendorMediaUpload: { limit: 30, windowSeconds: 600 },
  vendorOnboarding: { limit: 60, windowSeconds: 600 }, // Save and continue, per seller
  vendorOnboardingAutosave: { limit: 120, windowSeconds: 600 }, // saves while typing, per seller; never uses up Save and continue
  vendorSubmit: { limit: 10, windowSeconds: 3600 },
  vendorPush: { limit: 20, windowSeconds: 600 }, // seller device enrol and revoke, per member
  vendorPushStatus: { limit: 120, windowSeconds: 600 }, // "are alerts on for this browser?" per member
  nezaChat: { limit: 30, windowSeconds: 600 }, // chat messages per guest session (DR-114)
  nezaEvents: { limit: 120, windowSeconds: 600 },
  session: { limit: 30, windowSeconds: 600 },
  cart: { limit: 120, windowSeconds: 600 },
  quote: { limit: 30, windowSeconds: 600 },
  paymentSession: { limit: 10, windowSeconds: 600 },
  paymentAddress: { limit: 40, windowSeconds: 600 },
  orderLinkExchange: { limit: 10, windowSeconds: 600 },
  statusRead: { limit: 600, windowSeconds: 600 },
  callbackUnverified: { limit: 20, windowSeconds: 600 },
  orderAction: { limit: 20, windowSeconds: 600 }, // cancellation and return requests, private-link creation
  returnDecision: { limit: 60, windowSeconds: 600 }, // decisions on return requests, per staff member (DR-203)
  siteAccess: { limit: 8, windowSeconds: 600 }, // access-code attempts per address (DR-044)
  customerCodeEmail: { limit: 3, windowSeconds: 900 }, // shopper codes per e-mail address (DR-199)
  // Shopper codes per network address. Many shoppers of one mobile network can share an address; the security
  // check and the 3 codes per e-mail address stay.
  customerCodeAddress: { limit: 60, windowSeconds: 900 },
  customerCodeVerify: { limit: 15, windowSeconds: 3600 }, // guesses per address being proved, over all its codes
  account: { limit: 120, windowSeconds: 600 }, // other account requests, per shopper session or network address
  accountChange: { limit: 60, windowSeconds: 600 }, // changes to the profile, addresses and favourites, per shopper session
  reviewReport: { limit: 10, windowSeconds: 600 }, // reports of reviews per network address (DR-204)
  reviewDecision: { limit: 120, windowSeconds: 600 }, // staff decisions on reviews, per staff member
  launchList: { limit: 10, windowSeconds: 600 }, // launch-list sign-ups per address (DR-045)
} as const;

/** One counted request, so that it can be given back. */
export type RateLimitHit = { key: string; windowStart: Date };

export async function rateLimit(bucket: keyof typeof LIMITS, identifier: string): Promise<RateLimitHit> {
  const { limit, windowSeconds } = LIMITS[bucket];
  const t = now();
  const windowStart = new Date(Math.floor(t.getTime() / (windowSeconds * 1000)) * windowSeconds * 1000);
  const key = `${bucket}:${hashToken(identifier).slice(0, 32)}`;
  const rows = await db().$queryRaw<{ count: number }[]>`
    INSERT INTO commerce.rate_limit_buckets (key, window_start, count)
    VALUES (${key}, ${windowStart}, 1)
    ON CONFLICT (key) DO UPDATE SET
      count = CASE WHEN commerce.rate_limit_buckets.window_start = EXCLUDED.window_start
                   THEN commerce.rate_limit_buckets.count + 1 ELSE 1 END,
      window_start = EXCLUDED.window_start
    RETURNING count`;
  if ((rows[0]?.count ?? 0) > limit) {
    const retryAfter = Math.max(1, Math.ceil((windowStart.getTime() + windowSeconds * 1000 - t.getTime()) / 1000));
    throw new DomainError("RATE_LIMITED", "Too many attempts. Please wait a moment and try again.", { retryAfterSeconds: retryAfter });
  }
  return { key, windowStart };
}

/** Gives back a request that led to nothing. Only within its own window; a later one started from zero. */
export async function refundRateLimit({ key, windowStart }: RateLimitHit): Promise<void> {
  await db().$executeRaw`
    UPDATE commerce.rate_limit_buckets SET count = count - 1
     WHERE key = ${key} AND window_start = ${windowStart} AND count > 0`;
}
