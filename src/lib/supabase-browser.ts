"use client";

import { createBrowserClient } from "@supabase/ssr";

// Browser Supabase clients for STAFF and VENDOR sign-in and two-step verification only. They use
// the publishable key (safe to expose); they never touch commerce data, which is reachable only
// through the application API. A shopper uses it for one step only: opening Google's page (Phase 2
// M4a). The session that comes back is read once on the server and never kept in the browser.
let client: ReturnType<typeof createBrowserClient> | undefined;
let vendorClient: ReturnType<typeof createBrowserClient> | undefined;
let shopperClient: ReturnType<typeof createBrowserClient> | undefined;

export function staffAuthClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) throw new Error("Staff sign-in is not configured in this environment.");
  client ??= createBrowserClient(url, key);
  return client;
}

/** Vendor sign-in, password reset and authenticator enrolment (Phase 2). Same project, own instance. */
export function vendorAuthClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) throw new Error("Vendor sign-in is not configured in this environment.");
  vendorClient ??= createBrowserClient(url, key);
  return vendorClient;
}

/**
 * Shopper Google sign-in, first step only: it builds Google's address and stores the PKCE verifier. It
 * never refreshes a session, because the one in this browser may be a seller's.
 */
export function shopperAuthClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) throw new Error("Google sign-in is not configured in this environment.");
  shopperClient ??= createBrowserClient(url, key, {
    isSingleton: false,
    auth: { autoRefreshToken: false, detectSessionInUrl: false },
  });
  return shopperClient;
}
