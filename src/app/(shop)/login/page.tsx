import type { Metadata } from "next";
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { afterSignIn } from "@/lib/shopper-account";
import { shopperGoogleSignInEnabled } from "@/modules/customers/google";
import { ACCOUNT_COOKIE, resolveCustomer } from "@/modules/customers/identity";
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
  if (await resolveCustomer((await cookies()).get(ACCOUNT_COOKIE)?.value)) redirect(next);
  const google = shopperGoogleSignInEnabled();
  return (
    <div className="container page u-max-608">
      <LoginForm next={next} google={google} connect={google && one(query.connect) === "google"} returned={one(query.error)} />
    </div>
  );
}
