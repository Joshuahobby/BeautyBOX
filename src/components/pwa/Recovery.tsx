"use client";
import { useState, useEffect, useRef } from "react";
import { usePathname, useRouter } from "next/navigation";
import Link from "next/link";
import { fingerprint, recover, stopRecovery } from "@/pwa/payment";
import { useMobile } from "./context";
import styles from "./mobile.module.css";

export function Recovery() {
  const { config, lang, t } = useMobile();
  const router = useRouter();
  const path = usePathname();
  const [unresolved, setUnresolved] = useState(false);
  const [retry, setRetry] = useState(0);
  const manual = useRef(false);
  const [closed, setClosed] = useState(false);
  useEffect(() => {
    if (!config.pwaRecovery) return;
    let active = true;
    let tries = 0;
    let timer: number | undefined;
    let running = false;
    const check = async () => {
      if (!active || running) return;
      const digest = fingerprint();
      if (!digest) {
        setUnresolved(false);
        return;
      }
      running = true;
      try {
        const explicit = manual.current;
        manual.current = false;
        const result = await recover(digest, explicit);
        if (!active || fingerprint() !== digest) return;
        if (result.state === "NOT_STARTED") {
          stopRecovery(digest);
          setUnresolved(false);
          setClosed(true);
          router.replace("/cart");
          return;
        }
        setClosed(false);
        const statusPath = "/payment/" + result.attemptId;
        if (result.state === "SUCCEEDED" || result.state === "FAILED")
          stopRecovery(digest);
        setUnresolved(false);
        if (
          path !== statusPath &&
          !/^\/(orders|order-access|help|app-settings|login|account)(\/|$)/.test(path)
        )
          router.replace(statusPath);
      } catch {
        if (!active) return;
        setUnresolved(true);
        if (++tries < 12) timer = window.setTimeout(check, 5000);
      } finally {
        running = false;
      }
    };
    const resume = () => {
      window.clearTimeout(timer);
      tries = 0;
      void check();
    };
    const visible = () => {
      if (document.visibilityState === "visible") resume();
    };
    void Promise.resolve().then(check);
    window.addEventListener("bb:recovery", resume);
    window.addEventListener("online", resume);
    window.addEventListener("storage", resume);
    document.addEventListener("visibilitychange", visible);
    return () => {
      active = false;
      window.clearTimeout(timer);
      window.removeEventListener("bb:recovery", resume);
      window.removeEventListener("online", resume);
      window.removeEventListener("storage", resume);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [config.pwaRecovery, path, retry, router]);
  if (!config.pwaRecovery) return null;
  if (closed && path === "/cart")
    return (
      <aside className={styles.banner} lang={lang}>
        <p role="status">
          {t(
            "The payment request never started. Review your cart before paying.",
            "La demande de paiement n’a pas abouti. Vérifiez le panier avant de payer.",
          )}
        </p>
        <button onClick={() => setClosed(false)}>
          {t("Dismiss", "Fermer")}
        </button>
      </aside>
    );
  if (!unresolved) return null;
  return (
    <aside className={styles.banner} lang={lang}>
      <p role="status">
        {t(
          "We can’t confirm your payment yet. Please don’t pay again. We’ll check when you reconnect.",
          "Paiement non confirmé. Ne payez pas une deuxième fois. Nous vérifierons dès la reconnexion.",
        )}
      </p>
      <div className={styles.actions}>
        <button
          onClick={() => {
            manual.current = true;
            setRetry((r) => r + 1);
          }}
        >
          {t(
            "Check payment and close any unsent request",
            "Vérifier le paiement et fermer toute demande non envoyée",
          )}
        </button>
        <Link href="/order-access">
          {t("Track order", "Suivre la commande")}
        </Link>
        <Link href="/help">
          {t("Contact support", "Contacter l’assistance")}
        </Link>
      </div>
    </aside>
  );
}
