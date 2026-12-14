"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Download, WifiOff, X, RefreshCw } from "lucide-react";
import {
  canInvite,
  hasMobile,
  invitationDelay,
  mobileFlags,
  mobileOff,
  type MobileConfig,
} from "@/pwa/config";
import { localeKey, savedLanguage, type Language } from "@/pwa/locale";
import { clearDownloads, store } from "@/pwa/storage";
import { storefront } from "@/pwa/policy";
import { fingerprint } from "@/pwa/payment";
import { WithdrawalRetry } from "./OrderAlerts";
import { MobileContext, useMobile } from "./context";
import { useCart } from "@/components/cart/CartProvider";
import styles from "./mobile.module.css";

interface InstallEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}
const lastDismiss = "bb_invite_dismissed";
const visitsKey = "bb_app_visits";
const installedKey = "bb_app_installed";
const visitKey = "bb_shop_visit";

export function MobileProvider({
  config: initialConfig,
  children,
}: {
  config: MobileConfig;
  children: ReactNode;
}) {
  const [config, setConfig] = useState(initialConfig);
  const active = hasMobile(config);
  const [lang, setLang] = useState<Language>("en");
  const [online, setOnline] = useState(true);
  const [invitation, setInvitation] = useState(false);
  const [installed, setInstalled] = useState(false);
  const [canPrompt, setCanPrompt] = useState(false);
  const [updateReady, setUpdateReady] = useState(false);
  const [note, setNote] = useState("");
  const event = useRef<InstallEvent | null>(null);
  const worker = useRef<ServiceWorkerRegistration | null>(null);
  const t = (en: string, fr: string) => (lang === "fr" ? fr : en);
  const setLanguage = (next: Language) => {
    setLang(next);
    try {
      localStorage.setItem(localeKey, next);
    } catch {}
  };

  // A restored tab can outlive a settings change. Recheck on reconnect and
  // foreground without navigating the shopper away from a payment or cart.
  useEffect(() => {
    if (!active) return;
    let request: AbortController | undefined;
    async function recheck() {
      if (!navigator.onLine || document.visibilityState === "hidden") return;
      request?.abort();
      const controller = new AbortController();
      request = controller;
      try {
        const response = await fetch("/api/v1/mobile-app", {
          cache: "no-store",
          redirect: "error",
          signal: controller.signal,
        });
        let next: MobileConfig;
        if (response.ok) next = (await response.json()) as MobileConfig;
        else if ([401, 403].includes(response.status))
          next = { ...mobileOff, mediaBase: "", pushKey: null };
        else return;
        if (!controller.signal.aborted)
          setConfig((current) =>
            JSON.stringify(current) === JSON.stringify(next) ? current : next,
          );
      } catch {
        /* Continue with the last policy while offline. */
      }
    }
    const resume = () => void recheck();
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      request?.abort();
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [active]);

  useEffect(() => {
    const onlineChange = () => setOnline(navigator.onLine);
    void Promise.resolve().then(() => {
      onlineChange();
      setLang(savedLanguage());
    });
    window.addEventListener("online", onlineChange);
    window.addEventListener("offline", onlineChange);
    // App Router prefetches are private. Offline document navigations use the public shell.
    function offlineLink(e: MouseEvent) {
      if (
        navigator.onLine ||
        (!config.pwaBrowse && !config.pwaCart) ||
        e.button !== 0 ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        e.shiftKey
      )
        return;
      const link = e.target instanceof Element ? e.target.closest("a") : null;
      if (
        !link ||
        link.target ||
        link.origin !== location.origin ||
        !storefront(link.pathname) ||
        link.hash
      )
        return;
      e.preventDefault();
      e.stopPropagation();
      location.assign(link.href);
    }
    document.addEventListener("click", offlineLink, true);
    return () => {
      window.removeEventListener("online", onlineChange);
      window.removeEventListener("offline", onlineChange);
      document.removeEventListener("click", offlineLink, true);
    };
  }, [config.pwaBrowse, config.pwaCart]);

  useEffect(() => {
    if (!active) return;
    void (async () => {
      const db = await store();
      const last = await db.get("policy", "shop");
      await db.put(
        "policy",
        { ...mobileFlags(config), lang, mediaBase: config.mediaBase },
        "shop",
      );
      if (last?.pwaBrowse && !config.pwaBrowse) await clearDownloads();
    })().catch(() => {});
  }, [active, config, lang]);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    if (!active) {
      const current = navigator.serviceWorker.controller;
      if (current && new URL(current.scriptURL).pathname === "/shop-worker.js")
        current.postMessage({ type: "BB_DISABLE" });
      return;
    }
    let disposed = false;
    const changed = () => setUpdateReady(Boolean(worker.current?.waiting));
    const found = () =>
      worker.current?.installing?.addEventListener("statechange", changed);
    void navigator.serviceWorker
      .register("/shop-worker.js", { scope: "/", updateViaCache: "none" })
      .then((reg) => {
        if (disposed) return;
        worker.current = reg;
        changed();
        found();
        reg.addEventListener("updatefound", found);
      })
      .catch(() =>
        setNote(
          lang === "fr"
            ? "Le mode hors ligne est indisponible."
            : "Offline mode isn’t available on this device.",
        ),
      );
    return () => {
      disposed = true;
      worker.current?.removeEventListener("updatefound", found);
    };
  }, [active, lang]);

  useEffect(() => {
    if (!active) return;
    const standalone = window.matchMedia("(display-mode: standalone)");
    let timer: number | undefined;
    let added = false;
    function evaluate() {
      try {
        const isInstalled =
          standalone.matches ||
          ("standalone" in navigator && navigator.standalone === true) ||
          localStorage.getItem(installedKey) === "yes";
        setInstalled(isInstalled);
        const dismissed = Number(localStorage.getItem(lastDismiss)) || 0;
        const visits = Number(localStorage.getItem(visitsKey)) || 0;
        setInvitation(
          config.pwaInstall &&
            canInvite(visits, added, isInstalled, dismissed, Date.now()),
        );
        window.clearTimeout(timer);
        const remaining = dismissed + invitationDelay - Date.now();
        if (remaining > 0 && remaining <= invitationDelay)
          timer = window.setTimeout(evaluate, remaining + 10);
      } catch {
        setInvitation(false);
      }
    }
    try {
      added = sessionStorage.getItem("bb_added_item") === "yes";
      if (!sessionStorage.getItem(visitKey)) {
        const count = Number(localStorage.getItem(visitsKey)) || 0;
        localStorage.setItem(visitsKey, String(count + 1));
        sessionStorage.setItem(visitKey, "1");
      }
    } catch {}
    const onAdded = () => {
      added = true;
      try {
        sessionStorage.setItem("bb_added_item", "yes");
      } catch {}
      evaluate();
    };
    function ready(e: Event) {
      if (!config.pwaInstall) return;
      e.preventDefault();
      event.current = e as InstallEvent;
      setCanPrompt(true);
      try {
        localStorage.removeItem(installedKey);
      } catch {}
      evaluate();
    }
    const done = () => {
      try {
        localStorage.setItem(installedKey, "yes");
      } catch {}
      event.current = null;
      setCanPrompt(false);
      setInstalled(true);
      setInvitation(false);
    };
    void Promise.resolve().then(evaluate);
    standalone.addEventListener("change", evaluate);
    window.addEventListener("appinstalled", done);
    window.addEventListener("beforeinstallprompt", ready);
    window.addEventListener("bb:added", onAdded);
    window.addEventListener("bb:dismiss", evaluate);
    window.addEventListener("storage", evaluate);
    return () => {
      window.clearTimeout(timer);
      standalone.removeEventListener("change", evaluate);
      window.removeEventListener("appinstalled", done);
      window.removeEventListener("beforeinstallprompt", ready);
      window.removeEventListener("bb:added", onAdded);
      window.removeEventListener("bb:dismiss", evaluate);
      window.removeEventListener("storage", evaluate);
    };
  }, [active, config.pwaInstall]);

  const dismiss = useCallback(() => {
    setInvitation(false);
    try {
      localStorage.setItem(lastDismiss, String(Date.now()));
      window.dispatchEvent(new Event("bb:dismiss"));
    } catch {}
  }, []);
  async function install() {
    const prompt = event.current;
    if (!prompt) return;
    event.current = null;
    setCanPrompt(false);
    try {
      await prompt.prompt();
      if ((await prompt.userChoice).outcome === "dismissed") dismiss();
      else setInvitation(false);
    } catch {
      dismiss();
    }
  }
  async function update() {
    const reg = worker.current;
    if (!reg) return;
    try {
      if (!reg.waiting) await reg.update();
      if (!reg.waiting) {
        setNote(t("No update is ready yet.", "Aucune mise à jour disponible."));
        return;
      }
      const channel = new MessageChannel();
      channel.port1.onmessage = ({ data }) => {
        channel.port1.close();
        setNote(
          data.blocked
            ? t(
                "Close other BeautyBOX tabs and finish syncing first.",
                "Fermez les autres onglets BeautyBOX et terminez la synchronisation.",
              )
            : t(
                "Update installed. Reopen BeautyBOX when ready.",
                "Mise à jour installée. Rouvrez BeautyBOX à votre convenance.",
              ),
        );
        if (!data.blocked) setUpdateReady(false);
      };
      reg.waiting.postMessage({ type: "BB_UPDATE" }, [channel.port2]);
    } catch {
      setNote(
        t(
          "Reconnect to check for updates.",
          "Reconnectez-vous pour vérifier les mises à jour.",
        ),
      );
    }
  }
  return (
    <MobileContext.Provider
      value={{
        config,
        lang,
        t,
        setLanguage,
        online,
        installed,
        invitation: config.pwaInstall && invitation,
        canPrompt: config.pwaInstall && canPrompt,
        install,
        dismiss,
        updateReady,
        update,
        note,
      }}
    >
      <WithdrawalRetry />
      {children}
    </MobileContext.Provider>
  );
}

export function AppSettingsLink({
  menu,
  onClick,
}: {
  menu?: boolean;
  onClick?: () => void;
}) {
  const { config, t, lang } = useMobile();
  const { pending } = useCart();
  if (!hasMobile(config) && !pending) return null;
  const link = (
    <Link href="/app-settings" lang={lang} onClick={onClick}>
      {t("App settings", "Réglages de l’application")}
    </Link>
  );
  return menu ? <li>{link}</li> : link;
}

export function InstallHelp() {
  const { config, lang, t, installed, canPrompt, install } = useMobile();
  if (!hasMobile(config)) return null;
  return (
    <section id="install" className={styles.install} lang={lang}>
      <h2>{t("Install BeautyBOX", "Installer BeautyBOX")}</h2>
      {installed ? (
        <p>{t("BeautyBOX is installed.", "BeautyBOX est installée.")}</p>
      ) : (
        <>
          {canPrompt ? (
            <button type="button" onClick={() => void install()}>
              <Download size={18} />
              {t("Install app", "Installer l’application")}
            </button>
          ) : null}
          <p>
            {t(
              "iPhone or iPad · In Safari, tap Share, then Add to Home Screen. Open BeautyBOX from its icon.",
              "iPhone ou iPad · Dans Safari, touchez Partager, puis Sur l’écran d’accueil. Ouvrez BeautyBOX depuis son icône.",
            )}
          </p>
          {config.pwaPush ? (
            <p>
              {t(
                "On iPhone, open the installed app to enable order alerts.",
                "Sur iPhone, ouvrez l’application installée pour activer les alertes de commande.",
              )}
            </p>
          ) : null}
          <p>
            {t(
              "Android · Open the browser menu and choose Install app or Add to Home screen.",
              "Android · Dans le menu du navigateur, choisissez Installer l’application ou Ajouter à l’écran d’accueil.",
            )}
          </p>
        </>
      )}
    </section>
  );
}

export function MobileBanner() {
  const {
    config,
    online,
    lang,
    t,
    invitation,
    install,
    canPrompt,
    dismiss,
    updateReady,
    update,
    note,
  } = useMobile();
  const pathname = usePathname();
  const { cart, pending } = useCart();
  useEffect(() => {
    function check(event: MessageEvent) {
      if (event.data?.type !== "BB_UPDATE_CHECK") return;
      const unsafe = /^\/(checkout|payment|order-access|orders)(\/|$)/.test(
        location.pathname,
      );
      event.ports[0]?.postMessage({
        safe:
          !unsafe &&
          Boolean(cart) &&
          !pending &&
          !cart?.paymentPending &&
          !fingerprint(),
      });
    }
    navigator.serviceWorker?.addEventListener("message", check);
    return () => navigator.serviceWorker?.removeEventListener("message", check);
  }, [cart, pending]);
  const sensitive = /^\/(checkout|payment|order-access|orders)(\/|$)/.test(
    pathname,
  );
  if (!hasMobile(config) && !pending) return null;
  const offline = !online && (hasMobile(config) || pending);
  const invite =
    invitation &&
    !sensitive &&
    !pending &&
    !cart?.paymentPending &&
    pathname !== "/app-settings" &&
    pathname !== "/help";
  const safe = !sensitive && !pending && !cart?.paymentPending;
  if (!offline && !invite && !(safe && updateReady) && !pending && !note)
    return null;
  return (
    <aside className={styles.banner} lang={lang}>
      {offline ? (
        <p role="status">
          <WifiOff size={17} />
          {t(
            "You’re offline. Reconnect to complete payment.",
            "Vous êtes hors ligne. Reconnectez-vous pour payer.",
          )}
        </p>
      ) : null}
      {pending && pathname !== "/app-settings" ? (
        <Link href="/app-settings#changes">
          {t(
            "Review pending cart changes",
            "Vérifier les modifications du panier",
          )}
        </Link>
      ) : null}
      {!offline && safe && updateReady ? (
        <button onClick={() => void update()}>
          <RefreshCw size={16} />
          {t("Update available", "Mise à jour disponible")}
        </button>
      ) : null}
      {note ? <span role="status">{note}</span> : null}
      {!offline && invite ? (
        <div className={styles.invite}>
          <img width="34" height="34" src="/pwa/icon-192.png" alt="" />
          {canPrompt ? (
            <button className={styles.getApp} onClick={() => void install()}>
              {t("Install BeautyBOX", "Installer BeautyBOX")}
              <Download size={17} />
            </button>
          ) : (
            <Link className={styles.getApp} href="/app-settings#install">
              {t("How to install BeautyBOX", "Comment installer BeautyBOX")}
            </Link>
          )}
          <button
            className={styles.close}
            aria-label={t(
              "Dismiss installation invitation",
              "Fermer l’invitation à installer",
            )}
            onClick={dismiss}
          >
            <X size={18} />
          </button>
        </div>
      ) : null}
    </aside>
  );
}
