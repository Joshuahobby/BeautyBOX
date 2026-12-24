"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import layout from "@/components/layout/Layout.module.css";
import { signInHref } from "@/lib/shopper-account";
import { useAccount } from "./AccountProvider";

/** The header's account link, shown only while shopper accounts are on. */
export function AccountLink() {
  const { status } = useAccount();
  const pathname = usePathname();
  if (status === "off") return null;
  const signedIn = status === "signed-in" || status === "unknown";
  const props = {
    className: layout.account,
    "aria-label": signedIn ? "Your account" : "Sign in",
    title: signedIn ? "Your account" : "Sign in",
    children: (
      <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="8" r="4" />
        <path d="M4 21a8 8 0 0 1 16 0" />
        {signedIn ? <circle cx="19" cy="5" r="3.5" fill="#1e6b45" stroke="#ffffff" strokeWidth="1.5" /> : null}
      </svg>
    ),
  };
  return signedIn ? (
    <Link href="/account" {...props} aria-current={pathname === "/account" ? "page" : undefined} />
  ) : (
    // A full page load: only the sign-in document may load the security check.
    <a href={signInHref(pathname)} {...props} aria-current={pathname === "/login" ? "page" : undefined} />
  );
}
