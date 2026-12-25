"use client";

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { stopOrderAlerts } from "@/components/pwa/OrderAlerts";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { api, ApiError, isDefiniteRejection } from "@/lib/api-client";
import { signInHref } from "@/lib/shopper-account";
import { clearPrivateAndLeave, forgetHere, forgetSignIn, holdsPrivate, markFits, markSignedIn, signedInHere } from "@/lib/shopper-device";
import type { Cart } from "@/lib/types";
import { fingerprint, stopRecovery } from "@/pwa/payment";
import { Outcome } from "./Outcome";
import { sessionOver } from "./session-over";
import styles from "./Account.module.css";

// Who is signed in, for every shop page (Phase 2 M4a, DR-199). A guest causes no request at all: the page
// asks for the session only when the readable cookie bb_account_hint says that it is worth asking. That
// cookie proves nothing; the server decides from bb_account, which no script can read. Nothing about the
// account is kept in browser storage. However a shopper leaves (sign-out here or in another tab, deletion,
// a sign-in that ended, another customer signing in), the page removes what it holds and loads again.

/** While it stands on <html>, only the gate below is visible (src/app/globals.css). */
const GATE = "data-account-check";
type Gate = "checking" | "slow" | "failed" | "leaving";
/** "off": shopper accounts were switched off since this page was made. */
type Answer = "answered" | "failed" | "off" | "loading again";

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
  /** The server has ended the sign-in: shows nothing more of this page. Call forgetShopper and load a page next. */
  hideToLeave: () => void;
};

const nothing = async () => {};
const AccountContext = createContext<AccountValue>({
  status: "off", customer: null, askAgain: nothing, signOut: nothing, hideToLeave: () => {},
});
export const useAccount = () => useContext(AccountContext);

export const hinted = () => document.cookie.split("; ").includes("bb_account_hint=1");

/** What the next page says once, after the reload that ends every sign-in. */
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
  // Ran out, or ended elsewhere without a word from the server about the open checkout.
  ended: { title: "You are signed out.", body: "Your sign-in on this device ended. Your cart is still here." },
  "ended-cleared": {
    title: "You are signed out.",
    body: "Your sign-in on this device ended. Delivery details typed at checkout were cleared. Your cart is still here.",
  },
} as const;
const TONES: Partial<Record<AccountNote, "info" | "warning">> = { again: "warning", ended: "info", "ended-cleared": "info" };
type AccountNote = keyof typeof NOTES;
/** Added to a sign-out's note when the server emptied an open checkout. */
const CHECKOUT = "+checkout";
const CHECKOUT_CLEARED = "Delivery details at checkout were cleared.";

function keepNote(note: string) {
  try {
    window.sessionStorage.setItem(NOTE, note);
  } catch {
    // Without storage only the note is missing.
  }
}

/**
 * Tells the other tabs of this browser that the shopper has left, so that they do not wait to be looked at.
 * "cleared": and the server emptied the open checkout. "replaced": by another customer, so those tabs have
 * no sign-in that ended to tell of.
 */
const CHANNEL = "bb-account";
function tellOtherTabs(how: "left" | "cleared" | "replaced") {
  try {
    const channel = new BroadcastChannel(CHANNEL);
    channel.postMessage(how);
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
export function forgetShopper(note?: AccountNote, checkoutCleared = false) {
  leaving = true;
  stopRecovery(fingerprint());
  clearPrivateAndLeave();
  forgetSignIn();
  tellOtherTabs(!note ? "replaced" : checkoutCleared ? "cleared" : "left");
  if (note) keepNote(checkoutCleared ? note + CHECKOUT : note);
}

/**
 * Does this browser have a checkout open? The server empties it when a sign-in ends, and it stays open. Only
 * for the words after that, so it never holds anything up, and without an answer they do not mention it.
 */
const checkoutOpen = () =>
  api<Cart>("/cart", { signal: AbortSignal.timeout(CHECK_MS) }).then(
    (cart) => cart.checkoutId !== null && !cart.paymentPending,
    () => false,
  );
/** How long a sign-out waits for what it asks first. */
const CHECK_MS = 4_000;

/** The page's question who is signed in, while it is on its way. */
let question: AbortController | null = null;
/** A sign-in is under way: the page does not ask. */
let onHold = false;
/**
 * Call it before a sign-in. An answer to a question asked before it can come after it, and would take the new
 * cookies away with the old sign-in. Returns what to call when the sign-in did not work.
 */
export function holdQuestions(): () => void {
  onHold = true;
  question?.abort();
  return () => {
    onHold = false;
  };
}
async function whoIsSignedIn(): Promise<SignedInCustomer | null> {
  const mine = new AbortController();
  question = mine;
  const timer = window.setTimeout(() => mine.abort(), 10_000);
  try {
    return (await api<{ customer: SignedInCustomer | null }>("/account/session", { signal: mine.signal })).customer;
  } finally {
    window.clearTimeout(timer);
    if (question === mine) question = null;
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
  /** `doubt`: the page was made for somebody, and has not learned who that is. */
  const seen = useRef<{ email: string | null; at: number; doubt: boolean }>({ email: null, at: 0, doubt: false });
  const asking = useRef<Promise<Answer> | null>(null);
  const [gate, setGate] = useState<Gate | null>(null);
  /** Turning order alerts off can take seconds: the page shows nothing of the one who left meanwhile. */
  const hide = useCallback((why: "checking" | "leaving" = "checking") => {
    document.documentElement.setAttribute(GATE, "");
    setGate(why);
  }, []);
  const hideToLeave = useCallback(() => {
    // Nothing else may show the page again, or load another one with its own note.
    leaving = true;
    hide("leaving");
  }, [hide]);

  /** The person this page was made for is no longer the one signed in here. */
  const leave = useCallback((note?: "ended" | "ended-cleared"): Answer => {
    if (leaving) return "loading again"; // Already on its way, with its own note.
    leaving = true;
    clearPrivateAndLeave();
    if (note) keepNote(note);
    // The account page only sends a guest on to sign in, and the note would be lost on the way.
    if (note && window.location.pathname === "/account") window.location.replace(signInHref("/account"));
    else window.location.reload();
    return "loading again";
  }, []);

  const ask = useCallback((): Promise<Answer> => {
    async function run(): Promise<Answer> {
      await Promise.resolve();
      if (leaving) return "loading again";
      if (onHold) return "failed";
      if (!hinted()) {
        forgetSignIn();
        const fits = markFits(false);
        // Signed out in another tab: this page may still show private details. Or the cookies ran out while
        // the tab stayed: what it keeps is not a guest's.
        const going = seen.current.email !== null || seen.current.doubt || (!fits && holdsPrivate());
        if (going) hide();
        if (!fits) await stopOrderAlerts();
        if (going) return leave("ended");
        forgetHere();
        setState({ status: "guest", customer: null });
        return "answered";
      }
      if (!seen.current.email) seen.current.doubt = true;
      try {
        const customer = await whoIsSignedIn();
        if (leaving) return "loading again"; // A sign-out went ahead of this answer.
        const known = seen.current.email;
        if (!customer) {
          // The sign-in ended elsewhere. The server closed it for this browser too and took both cookies away,
          // unless it was too busy: then they stay, nothing was cleared, and the next request tries again.
          const cleared = !hinted();
          forgetSignIn();
          // This page, or a tab opened again, may hold what they typed; the checkout shows what was cleared.
          const going = known !== null || holdsPrivate() || (cleared && window.location.pathname === "/checkout");
          if (going) hide();
          const [emptied] = await Promise.all([going && cleared ? checkoutOpen() : false, stopOrderAlerts()]);
          if (going) return leave(emptied ? "ended-cleared" : "ended");
          forgetHere();
        } else {
          // Another customer: the server closed the orders of the first one here. The page was made for them, or
          // the tab slept through the sign-in and keeps what they typed.
          const other = known ? known !== customer.email : !markFits(true);
          if (other) {
            const going = known !== null || holdsPrivate();
            if (going) hide();
            await stopOrderAlerts();
            if (known) stopRecovery(fingerprint());
            if (going) return leave();
          }
          markSignedIn();
        }
        seen.current = { email: customer?.email ?? null, at: Date.now(), doubt: false };
        setState({ status: customer ? "signed-in" : "guest", customer });
        return "answered";
      } catch (error) {
        setState((now) => (now.status === "signed-in" ? now : { status: "unknown", customer: null }));
        return error instanceof ApiError && error.status === 404 ? "off" : "failed";
      }
    }
    asking.current ??= run().finally(() => {
      asking.current = null;
    });
    return asking.current;
  }, [hide, leave]);

  /** Worth asking: the cookie and the page disagree, or the answer is not new any more. */
  const askAgain = useCallback(async () => {
    if (!enabled) return;
    const { email, at, doubt } = seen.current;
    if (hinted() ? !email || Date.now() - at > 60_000 : email || doubt || signedInHere()) await ask();
  }, [enabled, ask]);

  // The Back button brought back a page made for a signed-in shopper: show it only if that is still so.
  const checking = useRef(false);
  const focused = useRef<HTMLElement | null>(null);
  const check = useCallback(async () => {
    if (checking.current || leaving) return;
    checking.current = true;
    const { doubt } = seen.current;
    setGate("checking");
    // An answer from before the page went away says nothing about now.
    const answer = asking.current && (await asking.current) === "loading again" ? "loading again" : await ask();
    checking.current = false;
    if (answer === "loading again") return;
    if (answer === "failed") return setGate("failed");
    if (doubt || answer === "off") {
      // Somebody is signed in, but perhaps not the one this page was made for. Or there are no accounts any more.
      leaving = true;
      return window.location.reload();
    }
    setGate(null);
  }, [ask]);
  const hidden = gate !== null;
  useLayoutEffect(() => {
    if (!hidden) return;
    return () => document.documentElement.removeAttribute(GATE);
  }, [hidden]);
  useEffect(() => {
    if (!hidden) return;
    return () => {
      // The page kept its place, and the focus goes back to where it was.
      if (focused.current?.isConnected) focused.current.focus({ preventScroll: true });
      focused.current = null;
    };
  }, [hidden]);
  useEffect(() => {
    if (gate !== "checking") return;
    const timer = window.setTimeout(() => setGate((now) => (now === "checking" ? "slow" : now)), 3_000);
    return () => window.clearTimeout(timer);
  }, [gate]);

  useEffect(() => {
    if (!enabled) return;
    const restored = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      leaving = false;
      onHold = false;
      const page = document.documentElement;
      // A page that was hidden as the shopper left has to ask, whatever it knows.
      if (!seen.current.email && !seen.current.doubt && !page.hasAttribute(GATE)) return void askAgain();
      if (!page.hasAttribute(GATE)) focused.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      // Before the first paint, so that nothing private flashes up.
      page.setAttribute(GATE, "");
      void check();
    };
    const again = () => {
      if (document.visibilityState === "visible") void (document.documentElement.hasAttribute(GATE) ? check() : askAgain());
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
  }, [enabled, ask, askAgain, check]);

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
    channel.onmessage = ({ data }) => {
      leave(data === "replaced" ? undefined : data === "cleared" ? "ended-cleared" : "ended");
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
      const open = checkoutOpen();
      const asked = hinted();
      /** Known only when the server took the cookies away: it empties the checkout first, and keeps them if it could not. */
      const cleared = async () => (await open) && asked && !hinted();
      const ended = async () => {
        hideToLeave();
        await stopOrderAlerts();
        forgetShopper(scope ? "again" : "already", await cleared());
        if (scope) window.location.assign(signInHref("/account"));
        else onward();
      };
      const known = seen.current.email;
      const stillIn = known ? "You are still signed in on this device." : null;
      try {
        // Ask first, so that the next page says only what is true. Without an answer the sign-out goes on.
        const customer = await api<{ customer: SignedInCustomer | null }>("/account/session", { signal: AbortSignal.timeout(CHECK_MS) }).then(
          (answer) => answer.customer,
          () => undefined,
        );
        if (customer === null) return await ended();
        if (known && customer && customer.email !== known) {
          // Somebody else has signed in since: that sign-in is not this page's to end.
          leave();
          return;
        }
        // The server clears the open checkout with the sign-in, so this is asked before.
        await open;
        await api(scope ? "/account/session?everywhere=true" : "/account/session", { method: "DELETE", signal: AbortSignal.timeout(15_000) });
        // Only now: without a connection, or while an order is busy, they are still signed in and keep their page
        // and their alerts.
        hideToLeave();
        await stopOrderAlerts();
      } catch (error) {
        if (sessionOver(error)) return await ended();
        throw new SignOutFailed(error, isDefiniteRejection(error) ? stillIn : "You may still be signed in on this device. Try again.");
      }
      forgetShopper(scope ?? "signed-out", await cleared());
      onward();
    },
    [leave, hideToLeave],
  );

  const value = useMemo(() => ({ ...state, askAgain, signOut, hideToLeave }), [state, askAgain, signOut, hideToLeave]);
  return (
    <AccountContext.Provider value={value}>
      {children}
      {gate ? <CheckingGate gate={gate} onRetry={() => void check()} /> : null}
    </AccountContext.Provider>
  );
}

/** All that shows of a restored page until its sign-in is confirmed. */
function CheckingGate({ gate, onRetry }: { gate: Gate; onRetry: () => void }) {
  return (
    <div className={styles.gate}>
      {gate === "failed" ? (
        <Outcome key="failed">
          <Notice
            tone="warning"
            title="We could not check whether you are signed in."
            role="alert"
            actions={
              <Button variant="secondary" onClick={onRetry}>
                Try again
              </Button>
            }
          >
            <p>Check your connection, then try again. Your page is still here.</p>
          </Notice>
        </Outcome>
      ) : (
        <Outcome key="checking">
          <div role="status" className="stack-3">
            <p>{gate === "leaving" ? "Signing you out" : "Checking that you are still signed in"}</p>
            {gate === "slow" ? <p>This takes longer than usual. Check your connection.</p> : null}
          </div>
        </Outcome>
      )}
    </div>
  );
}

/** Says once, on the page after a sign-out, a deletion or a sign-in that ended, what happened. */
export function SignedOutNote() {
  const [note, setNote] = useState<{ kind: AccountNote; checkout: boolean } | null>(null);
  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (!active) return;
      try {
        const saved = window.sessionStorage.getItem(NOTE);
        window.sessionStorage.removeItem(NOTE);
        const kind = saved?.replace(CHECKOUT, "");
        if (kind && Object.hasOwn(NOTES, kind)) setNote({ kind: kind as AccountNote, checkout: kind !== saved });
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
      <Notice tone={TONES[note.kind] ?? "success"} title={NOTES[note.kind].title} role="status">
        <p>{note.checkout ? `${NOTES[note.kind].body} ${CHECKOUT_CLEARED}` : NOTES[note.kind].body}</p>
      </Notice>
    </div>
  );
}
