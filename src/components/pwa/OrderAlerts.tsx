"use client";
import { useState, useEffect } from "react";
import { Bell } from "lucide-react";
import Link from "next/link";
import { api } from "@/lib/api-client";
import { useMobile } from "./context";
import styles from "./mobile.module.css";

const endpoint = "/mobile-app/alerts";
const withdrawal = "bb_push_withdraw";
function supportsPush() {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}
function serialize(subscription: PushSubscription) {
  const { endpoint, keys } = subscription.toJSON();
  return { endpoint, keys };
}
async function current() {
  if (!supportsPush()) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return (await reg?.pushManager.getSubscription()) ?? null;
}
async function withdraw(signal?: AbortSignal) {
  const sub = await current();
  if (sub) {
    await api(endpoint, { method: "DELETE", body: serialize(sub), signal });
    await sub.unsubscribe();
  }
  localStorage.removeItem(withdrawal);
  window.dispatchEvent(new Event("bb:unsubscribed"));
}

/**
 * Shopper sign-out also turns off order alerts in this browser. Best effort: two seconds for the server
 * and three in all, so it never holds up the sign-out. What did not finish is retried by WithdrawalRetry.
 */
export async function stopOrderAlerts(): Promise<void> {
  const controller = new AbortController();
  const abort = setTimeout(() => controller.abort(), 2000);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const stop = async () => {
      if (!(await current())) return;
      localStorage.setItem(withdrawal, "1");
      await withdraw(controller.signal);
    };
    await Promise.race([
      stop(),
      new Promise<void>((resolve) => {
        deadline = setTimeout(resolve, 3000);
      }),
    ]);
  } catch {
    // The note left in this browser makes the next page try again.
  } finally {
    clearTimeout(abort);
    clearTimeout(deadline);
  }
}

export function WithdrawalRetry() {
  useEffect(() => {
    let retrying = false;
    async function retry() {
      if (
        retrying ||
        !navigator.onLine ||
        document.hidden ||
        !localStorage.getItem(withdrawal)
      )
        return;
      retrying = true;
      try {
        await withdraw();
      } finally {
        retrying = false;
      }
    }
    const resume = () => void retry().catch(() => {});
    resume();
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, []);
  return null;
}

export function OrderAlerts({ orderId }: { orderId: string }) {
  const { config, lang, t, online } = useMobile();
  const [state, setState] = useState<
    | "waiting"
    | "ready"
    | "saving"
    | "enabled"
    | "denied"
    | "error"
    | "unsupported"
  >("waiting");
  useEffect(() => {
    if (!config.pwaPush) return;
    let active = true;
    async function check() {
      if (!supportsPush()) return "unsupported" as const;
      if (Notification.permission === "denied") return "denied" as const;
      const sub = await current();
      if (sub) {
        const result = await api<{ enabled: boolean }>(endpoint, {
          method: "PUT",
          body: { subscription: serialize(sub), orderId, locale: lang },
        });
        if (result.enabled) return "enabled" as const;
      }
      return "ready" as const;
    }
    void check()
      .then((next) => {
        if (active) setState(next);
      })
      .catch(() => {
        if (active) setState("error");
      });
    return () => {
      active = false;
    };
  }, [config.pwaPush, orderId, lang]);
  if (!config.pwaPush || !config.pushKey || state === "waiting") return null;
  async function enable() {
    if (!config.pushKey || !online || state === "saving") return;
    setState("saving");
    try {
      // iOS requires the permission request directly inside an explicit user gesture.
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setState(permission === "denied" ? "denied" : "ready");
        return;
      }
      if (localStorage.getItem(withdrawal)) await withdraw();
      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg?.active) throw Error();
      const key = Uint8Array.from(
        atob(config.pushKey.replace(/-/g, "+").replace(/_/g, "/")),
        (c) => c.charCodeAt(0),
      );
      const sub =
        (await reg.pushManager.getSubscription()) ??
        (await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: key,
        }));
      await api(endpoint, {
        method: "POST",
        body: { subscription: serialize(sub), orderId, locale: lang },
      });
      setState("enabled");
    } catch {
      setState("error");
    }
  }
  return (
    <section className={styles.alerts} lang={lang}>
      <h2>
        <Bell size={20} />
        {t("Order alerts", "Alertes de commande")}
      </h2>
      {state === "unsupported" ? (
        <Link href="/app-settings">
          {t(
            "See how to install the app for alerts",
            "Installer l’application pour recevoir les alertes",
          )}
        </Link>
      ) : state === "enabled" ? (
        <Link href="/app-settings">
          {t(
            "Alerts on for this order · Manage",
            "Alertes activées pour cette commande · Gérer",
          )}
        </Link>
      ) : state === "denied" ? (
        <p>
          {t(
            "Notifications are blocked in your browser settings.",
            "Les notifications sont bloquées dans les réglages du navigateur.",
          )}
        </p>
      ) : (
        <>
          <p>
            {t(
              "Get updates for this order on this device. You can turn them off at any time.",
              "Recevez les nouvelles de cette commande sur cet appareil. Vous pouvez les désactiver à tout moment.",
            )}
          </p>
          <button
            className={styles.primary}
            onClick={() => void enable()}
            disabled={!online || state === "saving"}
          >
            {t("Enable order alerts", "Activer les alertes de commande")}
          </button>
          {state === "error" ? (
            <p role="status">
              {t(
                "Alerts are unavailable. You can still track your order here.",
                "Alertes indisponibles. Vous pouvez toujours suivre votre commande ici.",
              )}
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}

export function ManageAlerts() {
  const { config, t, lang } = useMobile();
  const [subscribed, setSubscribed] = useState(false);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    const off = () => {
      setSubscribed(false);
      setPending(false);
    };
    window.addEventListener("bb:unsubscribed", off);
    void current()
      .then((sub) => {
        setSubscribed(Boolean(sub));
        setPending(Boolean(localStorage.getItem(withdrawal)));
      })
      .catch(() => {});
    return () => window.removeEventListener("bb:unsubscribed", off);
  }, []);
  if (!config.pwaPush && !subscribed && !pending) return null;
  async function stop() {
    setPending(true);
    try {
      localStorage.setItem(withdrawal, "1");
    } catch {}
    try {
      await withdraw();
    } catch {
      setPending(true);
    }
  }
  return (
    <section className={styles.alerts} lang={lang}>
      <h2>
        <Bell size={20} />
        {t("Order alerts", "Alertes de commande")}
      </h2>
      <p>
        {t(
          "Choose alerts on each order. They end after delivery or cancellation.",
          "Activez les alertes pour chaque commande. Elles cessent après la livraison ou l’annulation.",
        )}
      </p>
      {pending ? (
        <p role="status">
          {t(
            "Waiting for confirmation. Reconnect to finish unsubscribing.",
            "En attente de confirmation. Reconnectez-vous pour terminer la désinscription.",
          )}
        </p>
      ) : null}
      {subscribed ? (
        <button onClick={() => void stop()}>
          {t(
            "Turn off alerts on this device",
            "Désactiver les alertes sur cet appareil",
          )}
        </button>
      ) : null}
    </section>
  );
}
