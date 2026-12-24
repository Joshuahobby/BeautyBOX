"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { stopOrderAlerts } from "@/components/pwa/OrderAlerts";
import { Notice } from "@/components/ui/Notice";
import { api } from "@/lib/api-client";
import styles from "./Account.module.css";

// Who is signed in, for every shop page (Phase 2 M4a, DR-199). A guest causes no request at all: the page
// asks for the session only when the readable cookie bb_account_hint says that it is worth asking. That
// cookie proves nothing; the server decides from bb_account, which no script can read. Nothing about the
// account is kept in browser storage, and signing out reloads the page, so no private data stays in memory.

export type SignedInCustomer = { email: string; displayName: string | null };
/** "unknown": the session could not be read, for example without a connection. */
type Status = "off" | "checking" | "guest" | "signed-in" | "unknown";
type AccountValue = {
  status: Status;
  customer: SignedInCustomer | null;
  /** Ends this browser's sign-in with a full page load. Throws when the server did not confirm it. */
  signOut: (scope?: "everywhere") => Promise<void>;
};

const AccountContext = createContext<AccountValue>({ status: "off", customer: null, signOut: async () => {} });
export const useAccount = () => useContext(AccountContext);

const hinted = () => document.cookie.split("; ").includes("bb_account_hint=1");

/** What the next page says once, after the reload that ends every sign-out. */
const NOTE = "bb_account_note";
const NOTES = {
  "signed-out": {
    title: "You are signed out.",
    body: "Your cart stays on this device. Paid orders in your account no longer open here until you sign in again.",
  },
  everywhere: {
    title: "You are signed out on all devices.",
    body: "Your cart stays on this device. Paid orders in your account no longer open here until you sign in again.",
  },
  again: {
    title: "You were already signed out on this device.",
    body: "To sign out on all devices, sign in again first, then choose it on your account page.",
  },
  deleted: {
    title: "Your account is deleted.",
    body: "You can still shop as a guest. Your cart stays on this device.",
  },
} as const;
export type AccountNote = keyof typeof NOTES;

/** Removes what this tab still holds about the shopper, then leaves the note for the next page. */
export function forgetShopper(note: AccountNote) {
  try {
    for (const key of Object.keys(window.sessionStorage))
      if (/^bb_(checkout_draft_v1:|code_|favorite_)/.test(key)) window.sessionStorage.removeItem(key);
    window.sessionStorage.setItem(NOTE, note);
  } catch {
    // Without storage there is nothing to remove; only the note is missing.
  }
}

export function AccountProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const [state, setState] = useState<{ status: Status; customer: SignedInCustomer | null }>({
    status: enabled ? "checking" : "off",
    customer: null,
  });
  const seen = useRef<{ email: string | null; at: number }>({ email: null, at: 0 });

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    async function ask() {
      await Promise.resolve();
      if (!active) return;
      if (!hinted()) {
        // Signed out in another tab: this page may still show private details.
        if (seen.current.email) window.location.reload();
        else setState({ status: "guest", customer: null });
        return;
      }
      try {
        const { customer } = await api<{ customer: SignedInCustomer | null }>("/account/session");
        if (!active) return;
        if (seen.current.email && seen.current.email !== customer?.email) {
          window.location.reload();
          return;
        }
        seen.current = { email: customer?.email ?? null, at: Date.now() };
        setState({ status: customer ? "signed-in" : "guest", customer });
      } catch {
        if (active) setState((now) => (now.status === "signed-in" ? now : { status: "unknown", customer: null }));
      }
    }
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) void ask();
    };
    const visible = () => {
      if (document.visibilityState !== "visible" || !seen.current.email) return;
      if (!hinted() || Date.now() - seen.current.at > 60_000) void ask();
    };
    void ask();
    window.addEventListener("pageshow", restored);
    document.addEventListener("visibilitychange", visible);
    return () => {
      active = false;
      window.removeEventListener("pageshow", restored);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [enabled]);

  const signOut = useCallback(async (scope?: "everywhere") => {
    await stopOrderAlerts();
    await api(scope ? "/account/session?everywhere=true" : "/account/session", { method: "DELETE" });
    forgetShopper(scope ?? "signed-out");
    // The account page would only send a guest on to sign in, and the note would be lost on the way.
    if (window.location.pathname === "/account") window.location.replace("/login");
    else window.location.reload();
  }, []);

  const value = useMemo(() => ({ ...state, signOut }), [state, signOut]);
  return <AccountContext.Provider value={value}>{children}</AccountContext.Provider>;
}

/** Says once, on the page after a sign-out or a deletion, what happened. */
export function SignedOutNote() {
  const [note, setNote] = useState<AccountNote | null>(null);
  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (!active) return;
      try {
        const saved = window.sessionStorage.getItem(NOTE);
        window.sessionStorage.removeItem(NOTE);
        if (saved && saved in NOTES) setNote(saved as AccountNote);
      } catch {
        // No storage, no note.
      }
    });
    return () => {
      active = false;
    };
  }, []);
  if (!note) return null;
  return (
    <div className={`container ${styles.note}`}>
      <Notice tone={note === "again" ? "warning" : "success"} title={NOTES[note].title} role="status">
        <p>{NOTES[note].body}</p>
      </Notice>
    </div>
  );
}
