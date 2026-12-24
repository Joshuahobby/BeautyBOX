import type { Metadata } from "next";
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { signInHref } from "@/lib/shopper-account";
import { listAddresses } from "@/modules/customers/addresses";
import { listFavorites } from "@/modules/customers/favorites";
import { shopperGoogleSignInEnabled } from "@/modules/customers/google";
import { ACCOUNT_COOKIE, readProfile, resolveCustomer } from "@/modules/customers/identity";
import { currentSettings } from "@/modules/settings/settings";
import { AccountView } from "./AccountView";

export const metadata: Metadata = {
  title: "Your account",
  robots: { index: false, follow: false },
};
export const dynamic = "force-dynamic";

// The shopper's own account (Phase 2 M4a, DR-199 and DR-201). A guest is sent to sign in; while accounts are
// off the page does not exist (src/proxy.ts answers a page load with the real 404 status).
export default async function AccountPage() {
  if (!(await currentSettings()).shopperAccountsEnabled) notFound();
  const customer = await resolveCustomer((await cookies()).get(ACCOUNT_COOKIE)?.value);
  if (!customer) redirect(signInHref("/account"));
  const [profile, addresses, favorites] = await Promise.all([readProfile(customer), listAddresses(customer), listFavorites(customer)]);
  return (
    <div className="container page u-max-820">
      <AccountView profile={profile} addresses={addresses} favorites={favorites} google={shopperGoogleSignInEnabled()} />
    </div>
  );
}
