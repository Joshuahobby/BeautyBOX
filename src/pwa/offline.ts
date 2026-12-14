import {
  basket,
  clearDownloads,
  displayedLines,
  listings,
  queueEdit,
  savedImage,
  store,
  type Line,
} from "./storage";
import { amount, savedLanguage, localeKey } from "./locale";
import { registerSync } from "./background";
import { resolveEdit, syncBasket } from "./sync";
import { api } from "@/lib/api-client";
import type { MobileConfig } from "./config";

const root = document.querySelector("main")!;
let lang = savedLanguage();
let confirming = false;
const t = (en: string, fr: string) => (lang === "fr" ? fr : en);
const urls: string[] = [];
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
  parent: HTMLElement = root,
) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  parent.append(node);
  return node;
}
function action(
  text: string,
  run: () => Promise<void>,
  parent: HTMLElement = root,
) {
  const button = el("button", text, parent);
  button.onclick = async () => {
    button.disabled = true;
    try {
      await run();
    } catch {
      status(
        t(
          "Couldn’t save. Check your storage or reconnect.",
          "Enregistrement impossible. Vérifiez le stockage ou reconnectez-vous.",
        ),
      );
    } finally {
      button.disabled = false;
    }
  };
  return button;
}
function status(text: string) {
  const node = document.getElementById("status");
  if (node) node.textContent = text;
}
let reconnecting = false;
async function reconnect() {
  if (reconnecting) return;
  reconnecting = true;
  try {
    const config = await api<MobileConfig>("/mobile-app", {
      signal: AbortSignal.timeout(10000),
    });
    // A cart error must not strand an online shopper in the offline shell.
    // The storefront retries against the live cart and shows pending edits.
    if (config.pwaCart) await syncBasket().catch(() => {});
    location.reload();
  } catch {
    reconnecting = false;
    status(
      t(
        "Still offline. Your saved changes are on this device.",
        "Toujours hors ligne. Vos modifications restent sur cet appareil.",
      ),
    );
  }
}

async function change(line: Line) {
  const result = await queueEdit(line);
  confirming = false;
  void registerSync().catch(() => {});
  await render();
  const focus = document.getElementById("cart-title");
  focus?.focus({ preventScroll: true });
  status(
    t(
      "Saved on this device. Changes waiting to sync: ",
      "Enregistré sur cet appareil. Modifications en attente : ",
    ) + result.edits.length,
  );
}
async function render() {
  const flags = await (await store()).get("policy", "shop");
  const b = flags?.pwaCart ? await basket() : undefined;
  const lines = b ? displayedLines(b) : [];
  const sessionExpired = b?.edits.some(
    (edit) => edit.review?.reason === "session",
  );
  const needsReview = (id: string) =>
    sessionExpired || Boolean(b?.edits.find((edit) => edit.id === id)?.review);
  document.documentElement.lang = lang;
  root.replaceChildren();
  for (const url of urls.splice(0)) URL.revokeObjectURL(url);
  const header = el("header");
  const logo = el("img", undefined, header);
  logo.src = "/pwa/icon-192.png";
  logo.alt = "";
  logo.width = 40;
  logo.height = 40;
  el("strong", "BeautyBOX", header);
  action(
    t("Français", "English"),
    async () => {
      lang = lang === "en" ? "fr" : "en";
      try {
        localStorage.setItem(localeKey, lang);
      } catch {}
      await render();
    },
    header,
  );
  const notice = el("section");
  el("h1", t("You’re offline", "Vous êtes hors ligne"), notice);
  el(
    "p",
    t(
      "Prices and availability may have changed. Reconnect before paying.",
      "Les prix et les stocks peuvent avoir changé. Reconnectez-vous pour payer.",
    ),
    notice,
  );
  action(t("Try again", "Réessayer"), reconnect, notice);
  const message = el("p");
  message.id = "status";
  message.setAttribute("role", "status");
  if (b) {
    const title = el("h2", t("Your cart", "Votre panier"));
    title.id = "cart-title";
    title.tabIndex = -1;
    if (!lines.length)
      el("p", t("Your cart is empty.", "Votre panier est vide."));
    for (const line of lines) {
      const row = el("article");
      const info = el("div", undefined, row);
      el("strong", [line.title, line.label].filter(Boolean).join(" · "), info);
      el("p", line.quantity + " × " + amount(line.price, lang), info);
      const controls = el("div", undefined, row);
      for (const delta of [-1, 1]) {
        const label =
          delta === 1
            ? t("Add one", "Ajouter un article")
            : line.quantity === 1
              ? t("Remove", "Retirer")
              : t("Remove one", "Retirer un article");
        const button = action(
          delta === 1
            ? "+"
            : line.quantity === 1
              ? t("Remove", "Retirer")
              : "−",
          () => change({ ...line, quantity: line.quantity + delta }),
          controls,
        );
        button.setAttribute("aria-label", label + " · " + line.title);
        button.disabled = line.quantity + delta > 99 || needsReview(line.id);
      }
    }
    if (b.edits.length) {
      el(
        "p",
        t("Changes waiting to sync: ", "Modifications en attente : ") +
          b.edits.length,
      );
      if (b.edits.some((edit) => edit.review))
        el(
          "p",
          t(
            "Reconnect to review these changes in App settings.",
            "Reconnectez-vous pour vérifier ces modifications dans les réglages de l’application.",
          ),
        );
      if (!confirming) {
        action(
          t("Discard all changes", "Annuler toutes les modifications"),
          async () => {
            confirming = true;
            await render();
            document.getElementById("discard")?.focus();
          },
        );
      } else {
        const panel = el("section");
        el(
          "p",
          t(
            "Delete all unsynced cart changes from this device?",
            "Supprimer toutes les modifications non synchronisées sur cet appareil ?",
          ),
          panel,
        );
        action(
          t("Keep changes", "Conserver"),
          async () => {
            confirming = false;
            await render();
          },
          panel,
        ).id = "discard";
        action(
          t("Yes, discard", "Oui, supprimer"),
          async () => {
            await resolveEdit("", "discard");
            confirming = false;
            await render();
            status(
              t(
                "Unsynced changes discarded.",
                "Modifications non synchronisées annulées.",
              ),
            );
          },
          panel,
        );
      }
    }
  }
  if (flags?.pwaBrowse) {
    const products = await listings(lang);
    const slug = location.pathname.startsWith("/products/")
      ? location.pathname.slice(10)
      : "";
    const selected = products.find((item) => item.slug === slug);
    el("h2", t("Recently viewed", "Articles consultés"));
    if (!products.length || (slug && !selected))
      el(
        "p",
        t(
          "This selection isn’t saved. Reconnect to see more products.",
          "Cette sélection n’est pas enregistrée. Reconnectez-vous pour voir plus de produits.",
        ),
      );
    const grid = el("div");
    grid.className = "grid";
    for (const product of selected
      ? [selected, ...products.filter((p) => p !== selected)]
      : products) {
      const card = el("section", undefined, grid);
      if (product.image) {
        const url = new URL(product.image, location.origin).href;
        const img = el("img", undefined, card);
        img.alt = "";
        img.hidden = true;
        void savedImage(url)
          .then((blob) => {
            if (!blob || !img.isConnected) return;
            const src = URL.createObjectURL(blob);
            urls.push(src);
            img.src = src;
            img.hidden = false;
          })
          .catch(() => {});
      }
      el("h3", product.title, card);
      el(
        "small",
        t("Updated ", "Mis à jour le ") +
          new Date(product.at).toLocaleString(lang, {
            dateStyle: "medium",
            timeStyle: "short",
          }),
        card,
      );
      const select = el("select", undefined, card);
      select.setAttribute("aria-label", product.title);
      for (const option of product.options) {
        const text = [
          option.label,
          amount(option.price, lang),
          option.available ? "" : t("Sold out", "Épuisé"),
        ]
          .filter(Boolean)
          .join(" · ");
        const node = el("option", text, select);
        node.value = option.id;
        node.disabled = !option.available;
      }
      select.value =
        product.options.find((o) => o.available)?.id ??
        product.options[0]?.id ??
        "";
      if (product.options.length === 1) {
        select.hidden = true;
        el("strong", select.options[0]?.text, card).className = "price";
      }
      if (b) {
        const add = action(
          t("Add to cart", "Ajouter au panier"),
          async () => {
            const option = product.options.find((o) => o.id === select.value);
            if (!option?.available) return;
            await change({
              id: option.id,
              price: option.price,
              label: option.label,
              slug: product.slug,
              title: product.title,
              quantity:
                (lines.find((l) => l.id === option.id)?.quantity ?? 0) + 1,
            });
          },
          card,
        );
        const checkOption = () => {
          const selected = product.options.find(
            (option) => option.id === select.value,
          );
          const quantity =
            lines.find((line) => line.id === select.value)?.quantity ?? 0;
          add.disabled =
            !selected?.available || needsReview(select.value) || quantity >= 99;
        };
        select.addEventListener("change", checkOption);
        checkOption();
      }
    }
    if (products.length)
      action(
        t("Clear downloaded products", "Effacer les articles téléchargés"),
        async () => {
          await clearDownloads();
          await render();
        },
      );
  }
}
window.addEventListener("online", () => void reconnect());
// A suspended phone can miss the online event while switching apps.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && navigator.onLine)
    void reconnect();
});
void render().catch(() => {
  root.replaceChildren();
  el("h1", "BeautyBOX");
  el(
    "p",
    t(
      "Reconnect to open the shop.",
      "Reconnectez-vous pour ouvrir la boutique.",
    ),
  );
  action(t("Try again", "Réessayer"), reconnect);
});
