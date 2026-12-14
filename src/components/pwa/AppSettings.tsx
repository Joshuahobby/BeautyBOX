"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ShoppingBag, HardDrive, RefreshCw, ShieldCheck } from "lucide-react";
import { amount } from "@/pwa/locale";
import { basket, clearDownloads, usage, type Edit } from "@/pwa/storage";
import { resolveEdit, syncBasket } from "@/pwa/sync";
import { hasMobile } from "@/pwa/config";
import { useCart } from "@/components/cart/CartProvider";
import { useMobile } from "./context";
import { InstallHelp } from "./Mobile";
import { ManageAlerts } from "./OrderAlerts";
import styles from "./mobile.module.css";

function focusConfirmation(button: HTMLButtonElement | null) {
  button?.focus();
}

export function AppSettings() {
  const { lang, t, config, setLanguage, online, update, updateReady } =
    useMobile();
  const { cart, refresh } = useCart();
  const [edits, setEdits] = useState<Edit[]>([]);
  const [size, setSize] = useState<number | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [discard, setDiscard] = useState<"all" | Edit | null>(null);
  const load = useCallback(async () => {
    const [current, bytes] = await Promise.all([basket(), usage()]);
    setEdits(current?.edits ?? []);
    setSize(bytes);
  }, []);
  useEffect(() => {
    void Promise.resolve()
      .then(load)
      .catch(() => setSize(null));
  }, [cart, load]);
  async function run(work: () => Promise<unknown>, done?: string) {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      await work();
      await load();
      setMessage(done ?? "");
    } catch {
      setMessage(
        t(
          "Couldn’t finish. Check your connection and try again.",
          "Opération impossible. Vérifiez votre connexion et réessayez.",
        ),
      );
    } finally {
      setBusy(false);
    }
  }
  async function reconcile(
    edit?: Edit,
    action?: "remote" | "accept" | "restore" | "discard",
  ) {
    await run(async () => {
      if (action) await resolveEdit(edit?.key ?? "", action);
      if (online && config.pwaCart) await syncBasket();
      await refresh();
      setDiscard(null);
    });
  }
  const session = edits.find((e) => e.review?.reason === "session");
  return (
    <div className={styles.page} lang={lang}>
      <header className={styles.heading}>
        <div>
          <p>BeautyBOX</p>
          <h1>{t("App settings", "Réglages de l’application")}</h1>
        </div>
        <label>
          {t("App language", "Langue de l’application")}
          <select
            value={lang}
            onChange={(e) => setLanguage(e.target.value === "fr" ? "fr" : "en")}
          >
            <option value="en">English</option>
            <option value="fr">Français</option>
          </select>
        </label>
      </header>
      <div role="status">{message}</div>
      <section id="changes">
        <h2>
          <ShoppingBag size={21} />
          {t("Cart changes", "Modifications du panier")}
        </h2>
        {!edits.length ? (
          <p>
            {t(
              "No changes waiting to sync.",
              "Aucune modification en attente.",
            )}
          </p>
        ) : (
          <>
            <p>
              {t(
                "Review these changes before checkout. Prices and stock are checked online.",
                "Vérifiez ces modifications avant de payer. Les prix et les stocks sont vérifiés en ligne.",
              )}
            </p>
            {!config.pwaCart ? (
              <p>
                {t(
                  "Synchronization is paused. Your changes are still on this device.",
                  "La synchronisation est suspendue. Vos modifications restent sur cet appareil.",
                )}
              </p>
            ) : null}
            {session ? (
              <div className={styles.review}>
                <p>
                  {t(
                    "Your previous cart is no longer active. Restore these items to the current cart?",
                    "Votre ancien panier n’est plus actif. Rétablir ces articles dans le panier actuel ?",
                  )}
                </p>
                <button
                  className={styles.primary}
                  disabled={busy || !online || !config.pwaCart}
                  onClick={() => void reconcile(session, "restore")}
                >
                  {t("Review and restore", "Vérifier et rétablir")}
                </button>
              </div>
            ) : null}
            {edits.map((edit) => {
              const r = edit.review;
              return (
                <div key={edit.key} className={styles.review}>
                  <strong>
                    {[edit.title, edit.label].filter(Boolean).join(" · ")}
                  </strong>
                  <p>
                    {edit.quantity
                      ? edit.quantity + " × " + amount(edit.price, lang)
                      : t("Remove item", "Retirer l’article")}
                  </p>
                  {r?.reason === "price" ? (
                    <p>
                      {t("New price", "Nouveau prix")} ·{" "}
                      {amount(r.price!, lang)}
                    </p>
                  ) : null}
                  {r?.reason === "stock" ? (
                    <p>
                      {r.available
                        ? t("Available now", "Quantité disponible") +
                          " · " +
                          r.available
                        : t("Sold out", "Épuisé")}
                    </p>
                  ) : null}
                  {r?.reason === "conflict" ? (
                    <p>
                      {t("Online quantity", "Quantité en ligne")} · {r.remote}
                    </p>
                  ) : null}
                  {r && r.reason !== "session" ? (
                    <div className={styles.actions}>
                      {r.available !== 0 ? (
                        <button
                          className={styles.primary}
                          disabled={busy || !online || !config.pwaCart}
                          onClick={() => void reconcile(edit, "accept")}
                        >
                          {r.reason === "price"
                            ? t("Accept new price", "Accepter le nouveau prix")
                            : r.reason === "stock"
                              ? t("Update quantity", "Modifier la quantité")
                              : t("Use my change", "Appliquer ma modification")}
                        </button>
                      ) : null}
                      <button disabled={busy} onClick={() => setDiscard(edit)}>
                        {t("Discard this change", "Annuler cette modification")}
                      </button>
                    </div>
                  ) : null}
                </div>
              );
            })}
            <div className={styles.actions}>
              <button
                disabled={!online || busy || !config.pwaCart}
                onClick={() => void reconcile()}
              >
                {t("Sync now", "Synchroniser")}
              </button>
              <button disabled={busy} onClick={() => setDiscard("all")}>
                {t("Discard all changes", "Annuler toutes les modifications")}
              </button>
            </div>
            {discard ? (
              <div role="group" className={styles.review}>
                <p>
                  {discard === "all"
                    ? t(
                        "Delete all unsynced cart changes from this device?",
                        "Supprimer toutes les modifications non synchronisées sur cet appareil ?",
                      )
                    : t(
                        `Discard the saved change to ${[discard.title, discard.label].filter(Boolean).join(" · ")} and keep the online quantity?`,
                        `Annuler la modification de ${[discard.title, discard.label].filter(Boolean).join(" · ")} et conserver la quantité en ligne ?`,
                      )}
                </p>
                <div className={styles.actions}>
                  <button
                    ref={focusConfirmation}
                    disabled={busy}
                    onClick={() => setDiscard(null)}
                  >
                    {t("Keep changes", "Conserver")}
                  </button>
                  <button
                    disabled={busy}
                    onClick={() => {
                      if (discard === "all")
                        void reconcile(undefined, "discard");
                      else void reconcile(discard, "remote");
                    }}
                  >
                    {t("Yes, discard", "Oui, supprimer")}
                  </button>
                </div>
              </div>
            ) : null}
          </>
        )}
        <Link href="/cart">{t("View cart", "Voir le panier")}</Link>
      </section>
      <InstallHelp />
      <ManageAlerts />
      <section>
        <h2>
          <HardDrive size={21} />
          {t("Downloaded products", "Articles téléchargés")}
        </h2>
        <p>
          {size === null
            ? t("Device storage unavailable", "Stockage indisponible")
            : new Intl.NumberFormat(lang, {
                style: "unit",
                unit: "megabyte",
                maximumFractionDigits: 2,
              }).format(size / 1e6)}
        </p>
        <p>
          {t(
            "Clearing product details and images keeps your cart changes.",
            "Effacer les fiches et les images conserve les modifications du panier.",
          )}
        </p>
        <button
          disabled={!size || busy}
          onClick={() =>
            void run(
              clearDownloads,
              t("Downloads cleared.", "Téléchargements effacés."),
            )
          }
        >
          {t("Clear downloads", "Effacer les téléchargements")}
        </button>
      </section>
      {hasMobile(config) ? (
        <section>
          <h2>
            <RefreshCw size={21} />
            {t("App updates", "Mises à jour")}
          </h2>
          <button
            disabled={!online || !!edits.length || cart?.paymentPending}
            onClick={() => void update()}
          >
            {updateReady
              ? t("Install update", "Installer la mise à jour")
              : t("Check for updates", "Vérifier les mises à jour")}
          </button>
        </section>
      ) : null}
      <section>
        <h2>
          <ShieldCheck size={21} />
          {t("Privacy", "Confidentialité")}
        </h2>
        <Link href={"/help/privacy#mobile-" + lang}>
          {t(
            "How BeautyBOX uses this device",
            "Utilisation de cet appareil par BeautyBOX",
          )}
        </Link>
      </section>
    </div>
  );
}
