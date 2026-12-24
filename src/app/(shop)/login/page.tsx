import type { Metadata } from "next";
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { afterSignIn } from "@/lib/shopper-account";
import { shopperGoogleSignInEnabled } from "@/modules/customers/google";
import { ACCOUNT_COOKIE, resolveCustomer } from "@/modules/customers/identity";
import { orderAccess, orderSessionTokensFrom } from "@/modules/orders/access";
import { GUEST_COOKIE, resolveGuestSession } from "@/modules/session/guest-session";
import { currentSettings } from "@/modules/settings/settings";
import { LoginForm } from "./LoginForm";

export const metadata: Metadata = {
  title: "Sign in",
  robots: { index: false, follow: false },
};
export const dynamic = "force-dynamic";

type Query = { next?: string | string[]; error?: string | string[]; connect?: string | string[] };
const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) ?? null;

// Shopper sign-in (Phase 2 M4a, DR-199): an e-mailed code, or Google when it is on. While accounts are
// off the page does not exist; src/proxy.ts answers a page load with the real 404 status.
export default async function LoginPage({ searchParams }: { searchParams: Promise<Query> }) {
  if (!(await currentSettings()).shopperAccountsEnabled) notFound();
  const query = await searchParams;
  const next = afterSignIn(one(query.next));
  const jar = await cookies();
  if (await resolveCustomer(jar.get(ACCOUNT_COOKIE)?.value)) redirect(next);
  // "Continue as guest" goes back to the order they came from, when this browser opens it by itself.
  const guestOpensOrder =
    next.startsWith("/orders/") &&
    (await orderAccess(next.slice("/orders/".length), {
      guestSession: await resolveGuestSession(jar.get(GUEST_COOKIE)?.value),
      orderSessionTokens: orderSessionTokensFrom(jar.getAll()),
      customer: null,
    })) !== null;
  const google = shopperGoogleSignInEnabled();
  return (
    <div className="container page u-max-608">
      <LoginForm next={next} google={google} connect={google && one(query.connect) === "google"} returned={one(query.error)} guestOpensOrder={guestOpensOrder} />
    </div>
  );
}
