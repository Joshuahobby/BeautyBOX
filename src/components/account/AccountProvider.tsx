"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { stopOrderAlerts } from "@/components/pwa/OrderAlerts";
import { Notice } from "@/components/ui/Notice";
import { api, isDefiniteRejection } from "@/lib/api-client";
import { signInHref } from "@/lib/shopper-account";
import { clearPrivate, clearPrivateAndLeave } from "@/lib/shopper-device";
import { fingerprint, stopRecovery } from "@/pwa/payment";
import { sessionOver } from "./session-over";
import styles from "./Account.module.css";

// Who is signed in, for every shop page (Phase 2 M4a, DR-199). A guest causes no request at all: the page
// asks for the session only when the readable cookie bb_account_hint says that it is worth asking. That
// cookie proves nothing; the server decides from bb_account, which no script can read. Nothing about the
// account is kept in browser storage. However a shopper leaves (sign-out here or in another tab, deletion,
// a sign-in that ended, another customer signing in), the page removes what it holds and loads again.

export type SignedInCustomer = { email: string; displayName: string | null };
/** "unknown": the session could not be read, for example without a connection. */
type Status = "off" | "checking" | "guest" | "signed-in" | "unknown";
type AccountValue = {
  status: Status;
  customer: SignedInCustomer | null;
  /** Asks again who is signed in, when the page does not know for sure. Never throws. */
  askAgain: () => Promise<void>;
  /** Ends this browser's sign-in with a full page load. Throws SignOutFailed when that did not work. */
  signOut: (scope?: "everywhere") => Promise<void>;
};

const nothing = async () => {};
const AccountContext = createContext<AccountValue>({ status: "off", customer: null, askAgain: nothing, signOut: nothing });
export const useAccount = () => useContext(AccountContext);

export const hinted = () => document.cookie.split("; ").includes("bb_account_hint=1");

/** What the next page says once, after the reload that ends every sign-out. */
const NOTE = "bb_account_note";
const CART_STAYS = "Your cart stays on this device.";
const ORDERS_CLOSED = `${CART_STAYS} Orders in your account no longer open here until you sign in again.`;
const NOTES = {
  "signed-out": { title: "You are signed out.", body: ORDERS_CLOSED },
  everywhere: { title: "You are signed out on all devices.", body: ORDERS_CLOSED },
  already: { title: "You were already signed out on this device.", body: CART_STAYS },
  again: {
    title: "You were already signed out on this device.",
    body: "To sign out on all devices, sign in again first, then choose it on your account page.",
  },
  deleted: { title: "Your account is deleted.", body: `You can still shop as a guest. ${CART_STAYS}` },
} as const;
type AccountNote = keyof typeof NOTES;

/** Tells the other tabs of this browser that the shopper has left, so that they do not wait to be looked at. */
const CHANNEL = "bb-account";
function tellOtherTabs() {
  try {
    const channel = new BroadcastChannel(CHANNEL);
    channel.postMessage("left");
    channel.close();
  } catch {
    // An older browser: the other tabs find out when they are shown again.
  }
}

/** This page is about to be replaced: nothing it hears from now on matters. */
let leaving = false;

/**
 * Removes what this browser's pages still hold about the shopper, also in other tabs. Call it right before
 * a full page load. The payment recovery marker goes too: its order no longer opens here, and the next
 * person could not pay while it is there. The server still refuses a second payment for one order.
 */
export function forgetShopper(note?: AccountNote) {
  leaving = true;
  stopRecovery(fingerprint());
  clearPrivateAndLeave();
  tellOtherTabs();
  if (!note) return;
  try {
    window.sessionStorage.setItem(NOTE, note);
  } catch {
    // Without storage only the note is missing.
  }
}

/** Why a sign-out did not work, and what that means for this device. */
export class SignOutFailed extends Error {
  constructor(readonly reason: unknown, readonly body: string | null) {
    super("Sign-out failed");
    this.name = "SignOutFailed";
  }
}

export function AccountProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const [state, setState] = useState<{ status: Status; customer: SignedInCustomer | null }>({
    status: enabled ? "checking" : "off",
    customer: null,
  });
  const seen = useRef<{ email: string | null; at: number }>({ email: null, at: 0 });
  const asking = useRef<Promise<boolean> | null>(null);

  /** The person this page was made for is no longer the one signed in here. */
  const leave = useCallback(() => {
    leaving = true;
    clearPrivateAndLeave();
    window.location.reload();
    return true;
  }, []);

  /** Resolves to true when the page is loading again. */
  const ask = useCallback((): Promise<boolean> => {
    async function run() {
      await Promise.resolve();
      if (!hinted()) {
        // Signed out in another tab: this page may still show private details.
        if (seen.current.email) return leave();
        setState({ status: "guest", customer: null });
        return false;
      }
      try {
        const { customer } = await api<{ customer: SignedInCustomer | null }>("/account/session", { signal: AbortSignal.timeout(10_000) });
        if (seen.current.email && seen.current.email !== customer?.email) {
          // Somebody else signed in: the server closed the orders of the first one here.
          if (customer) stopRecovery(fingerprint());
          return leave();
        }
        // Nobody is signed in: the cookie that made the page ask has done its work.
        if (!customer) document.cookie = "bb_account_hint=; Max-Age=0; Path=/; SameSite=Lax";
        // The sign-in ended while the shop was closed: a page opened again may hold what they typed.
        if (!customer && clearPrivate()) return leave();
        seen.current = { email: customer?.email ?? null, at: Date.now() };
        setState({ status: customer ? "signed-in" : "guest", customer });
      } catch {
        setState((now) => (now.status === "signed-in" ? now : { status: "unknown", customer: null }));
      }
      return false;
    }
    asking.current ??= run().finally(() => {
      asking.current = null;
    });
    return asking.current;
  }, [leave]);

  /** Worth asking: the cookie and the page disagree, or the answer is not new any more. */
  const askAgain = useCallback(async () => {
    if (!enabled) return;
    const { email, at } = seen.current;
    if (hinted() ? !email || Date.now() - at > 60_000 : email) await ask();
  }, [enabled, ask]);

  useEffect(() => {
    if (!enabled) return;
    const restored = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      leaving = false;
      if (!seen.current.email) return void askAgain();
      // The Back button brought back a page made for a signed-in shopper: show it only if that is still so.
      document.body.hidden = true;
      void ask().then((loadingAgain) => {
        if (!loadingAgain) document.body.hidden = false;
      });
    };
    const again = () => {
      if (document.visibilityState === "visible") void askAgain();
    };
    void ask();
    window.addEventListener("pageshow", restored);
    window.addEventListener("online", again);
    document.addEventListener("visibilitychange", again);
    return () => {
      window.removeEventListener("pageshow", restored);
      window.removeEventListener("online", again);
      document.removeEventListener("visibilitychange", again);
    };
  }, [enabled, ask, askAgain]);

  // Only while there is something to hide: an open channel keeps a page out of the Back button's memory.
  const listening = state.status === "signed-in" || state.status === "unknown";
  useEffect(() => {
    if (!listening) return;
    let channel: BroadcastChannel;
    try {
      channel = new BroadcastChannel(CHANNEL);
    } catch {
      return; // An older browser: see tellOtherTabs.
    }
    channel.onmessage = () => {
      if (!leaving) leave();
    };
    return () => channel.close();
  }, [listening, leave]);

  const signOut = useCallback(
    async (scope?: "everywhere") => {
      /** The account page would only send a guest on to sign in, and the note would be lost on the way. */
      const onward = () => {
        if (window.location.pathname === "/account") window.location.replace("/login");
        else window.location.reload();
      };
      const ended = async () => {
        await stopOrderAlerts();
        forgetShopper(scope ? "again" : "already");
        if (scope) window.location.assign(signInHref("/account"));
        else onward();
      };
      const known = seen.current.email;
      const stillIn = known ? "You are still signed in on this device." : null;
      let sent = false;
      try {
        // Ask first, so that the next page says only what is true.
        const { customer } = await api<{ customer: SignedInCustomer | null }>("/account/session");
        if (!customer) return await ended();
        if (known && customer.email !== known) {
          // Somebody else has signed in since: that sign-in is not this page's to end.
          leave();
          return;
        }
        await stopOrderAlerts();
        sent = true;
        await api(scope ? "/account/session?everywhere=true" : "/account/session", { method: "DELETE" });
      } catch (error) {
        if (sessionOver(error)) return await ended();
        throw new SignOutFailed(error, sent && !isDefiniteRejection(error) ? "You may still be signed in on this device. Try again." : stillIn);
      }
      forgetShopper(scope ?? "signed-out");
      onward();
    },
    [leave],
  );

  const value = useMemo(() => ({ ...state, askAgain, signOut }), [state, askAgain, signOut]);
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
        if (saved && Object.hasOwn(NOTES, saved)) setNote(saved as AccountNote);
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
