"use client";

import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Dialog } from "radix-ui";
import { ArrowUp, CheckCircle2, Clock, Headset, Mail, MessageCircle, Phone, RotateCcw, Sparkles, Sunrise, Tag, Truck, X, Zap } from "lucide-react";
import { BagIcon } from "@/components/cart/BagIcon";
import { useCart } from "@/components/cart/CartProvider";
import { cartChipLabel } from "@/components/cart/cart-surface";
import { useBagArrivalCue } from "@/components/cart/useBagArrivalCue";
import { emitOpenCart, subscribeOpenCart } from "@/lib/bag-drop";
import { QuickAdd } from "@/components/commerce/QuickAdd";
import { api, ApiError, ensureGuestSession } from "@/lib/api-client";
import { toCanonicalRwandaPhone } from "@/lib/phone-input";
import { formatNezaKigaliDateTime, formatNezaRwf, nezaCount, nezaMessages, type NezaLocale, type NezaMessages } from "@/content/neza/messages";
import type { BundleCard, ChatAction, ChatResult, DeliveryEstimateCard, ProductCard, ShopCard } from "@/modules/neza/chat";
import styles from "./NezaChat.module.css";

// Neza, BeautyBOX's support chat (DR-114). A floating button at the bottom right of every
// shop page opens the chat. The conversation lives in this browser tab only (session
// storage): it follows the shopper between pages and is never stored by BeautyBOX.

type Reply = ChatResult["reply"];
type Entry =
  | { id: string; role: "user"; text: string; locale: NezaLocale }
  | { id: string; role: "neza"; reply: Reply; locale: NezaLocale }
  | { id: string; role: "error"; text: string; locale: NezaLocale; retry: string | null };

type Support = { phone: string | null; email: string | null };

const STORAGE_KEY = "bb-neza-chat-v1";
const MAX_MESSAGE = 500;
/** Recent messages sent with each new one, so follow-up questions make sense. */
const HISTORY = 12;
/**
 * Pages where a floating assistant would compete with paying, signing in or a seller's own bottom
 * bar: no launcher there or on any page below them (spec 7.0). The seller pages have their own
 * layout today; they are listed so the rule holds wherever the launcher is mounted.
 */
const HIDDEN_ON = /^\/(checkout|payment|vendor|sell|login)(\/|$)/;
/**
 * Any open dialog, drawer or sheet except Neza's own window. Neza's launcher stays in the page
 * while its window is open, so focus can return to it on close.
 */
const OTHER_DIALOG = '[role="dialog"]:not([data-neza-panel]), [role="alertdialog"]';

const otherDialogOpen = () => document.querySelector(OTHER_DIALOG) !== null;
const noDialogOnServer = () => false;
const noopSubscribe = () => () => undefined;
const neverCovered = () => false;

function watchDialogs(onChange: () => void) {
  // Dialogs are mounted when they open and removed when they close, here and in the libraries
  // used; a role set later is watched too. Skip text/non-element mutations and emit only on flips.
  let last = otherDialogOpen();
  const observer = new MutationObserver((records) => {
    const relevant = records.some(
      (record) =>
        record.type === "attributes" ||
        [...record.addedNodes].some((node) => node.nodeType === Node.ELEMENT_NODE) ||
        [...record.removedNodes].some((node) => node.nodeType === Node.ELEMENT_NODE),
    );
    if (!relevant) return;
    const next = otherDialogOpen();
    if (next !== last) {
      last = next;
      onChange();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["role"] });
  return () => observer.disconnect();
}
/** A time of day as the delivery card carries it: "HH:MM", 00:00 to 23:59 (CC-56). */
const KIGALI_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const REFERENCE_FORMAT = /^BB-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$/;

const newId = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);

function sendEvent(event: "PRODUCT_OPEN" | "ORDER_CHECK" | "PERSON_OPEN", locale: NezaLocale) {
  try {
    void fetch("/api/v1/neza/events", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", "Idempotency-Key": `web-${newId()}` },
      body: JSON.stringify({ event, locale }),
      credentials: "same-origin",
      keepalive: true,
    }).catch(() => undefined);
  } catch {
    // Counting is best-effort.
  }
}

function load(): { locale: NezaLocale; entries: Entry[] } | null {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { locale?: unknown; entries?: unknown };
    if ((parsed.locale !== "en" && parsed.locale !== "fr") || !Array.isArray(parsed.entries)) return null;
    return { locale: parsed.locale, entries: (parsed.entries as Entry[]).filter((e) => e && e.role !== "error").slice(-40) };
  } catch {
    return null;
  }
}

function digits(phone: string) {
  return phone.replace(/[^\d]/g, "");
}

/** Plain text with "- " lines as a list. Never HTML: the reply is text only. */
function ReplyText({ text }: { text: string }) {
  const blocks: { list: boolean; lines: string[] }[] = [];
  for (const line of text.split("\n")) {
    const isItem = /^-\s+/.test(line);
    const last = blocks.at(-1);
    if (!line.trim()) {
      blocks.push({ list: false, lines: [] });
      continue;
    }
    if (last && last.list === isItem && (isItem || last.lines.length)) last.lines.push(isItem ? line.replace(/^-\s+/, "") : line);
    else blocks.push({ list: isItem, lines: [isItem ? line.replace(/^-\s+/, "") : line] });
  }
  return (
    <>
      {blocks
        .filter((b) => b.lines.length)
        .map((b, i) =>
          b.list ? (
            <ul key={i} className={styles.list}>
              {b.lines.map((l, j) => (
                <li key={j}>{l}</li>
              ))}
            </ul>
          ) : (
            <p key={i}>{b.lines.join(" ")}</p>
          ),
        )}
    </>
  );
}

/**
 * A link inside this site, or null. The server only ever sends such links; a card restored from
 * an older or damaged saved conversation is shown without one instead of breaking the chat.
 */
export function internalHref(href: unknown): string | null {
  return typeof href === "string" && href.length <= 200 && /^\/(?!\/)[^\s\\]*$/.test(href) ? href : null;
}

/** A card's name: a link to its page, or plain words when the card carries no usable link. */
function CardName({ href, name, onNavigate }: { href: string | null; name: string; onNavigate: () => void }) {
  return href ? (
    <Link href={href} className={styles.infoTitle} onClick={onNavigate}>
      {name}
    </Link>
  ) : (
    <span className={styles.infoTitle}>{name}</span>
  );
}

export function Products({
  products,
  m,
  locale,
  onOpen,
  onNavigate,
}: {
  products: ProductCard[];
  m: NezaMessages;
  locale: NezaLocale;
  /** A product was opened: counted, then the chat closes. */
  onOpen: () => void;
  /** Another page was opened from the card: the chat closes. */
  onNavigate: () => void;
}) {
  return (
    <ul className={styles.cards}>
      {products.map((p) => (
        <li key={p.productId} className={styles.card}>
          {p.imageUrl ? (
            <img className={styles.cardImage} src={p.imageUrl} alt="" width={64} height={64} loading="lazy" />
          ) : (
            <span className={styles.cardImage} aria-hidden="true" />
          )}
          <div className={styles.cardBody}>
            <span className={styles.brand}>{p.brand}</span>
            <Link href={p.href} className={styles.cardTitle} onClick={onOpen}>
              {p.title}
            </Link>
            <span className={styles.price}>
              {p.priceFrom ? `${m.product.from} ` : ""}
              {formatNezaRwf(p.priceRwf, locale)}
              {p.regularPriceRwf ? (
                <s className={styles.regular}>
                  <span className="visually-hidden">{m.product.regular}: </span>
                  {formatNezaRwf(p.regularPriceRwf, locale)}
                </s>
              ) : null}
            </span>
            {p.seller?.name ? (
              <span className={styles.soldBy}>
                {m.product.soldBy}{" "}
                {p.seller.slug ? (
                  <Link href={`/shops/${encodeURIComponent(p.seller.slug)}`} className={styles.soldByLink} onClick={onNavigate}>
                    {p.seller.name}
                  </Link>
                ) : (
                  <span className={styles.soldByName}>{p.seller.name}</span>
                )}
              </span>
            ) : null}
            {p.variantId ? (
              <div className={styles.cardAdd}>
                <QuickAdd
                  variantId={p.variantId}
                  title={p.title}
                  imageUrl={p.imageUrl ?? null}
                />
              </div>
            ) : (
              <Link href={p.href} className={styles.cardLink} onClick={onOpen}>
                {m.product.view}
              </Link>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}

/** Shops Neza found (CC-56): each links to the shop's page and says whether it is open now. */
export function Shops({ shops, m, locale, onNavigate }: { shops: ShopCard[]; m: NezaMessages; locale: NezaLocale; onNavigate: () => void }) {
  return (
    <ul className={styles.cards} aria-label={m.shop.heading}>
      {shops.map((shop) => (
        <li key={shop.slug} className={styles.infoCard}>
          <div className={styles.infoHead}>
            <CardName href={internalHref(shop.href)} name={shop.name} onNavigate={onNavigate} />
            <span className={`${styles.pill} ${shop.openNow ? styles.pillGood : ""}`}>
              {shop.openNow ? <CheckCircle2 size={14} aria-hidden="true" /> : <Clock size={14} aria-hidden="true" />}
              {shop.openNow ? m.shop.open : m.shop.closed}
            </span>
          </div>
          <p className={styles.infoMeta}>
            {shop.neighborhood ? <span>{shop.neighborhood}</span> : null}
            <span className={styles.numeric}>{nezaCount(shop.productCount, m.shop.products, locale)}</span>
          </p>
          {!shop.openNow && shop.nextOpenLabel ? <p className={styles.infoNote}>{shop.nextOpenLabel}</p> : null}
        </li>
      ))}
    </ul>
  );
}

/** Live bundles (CC-56): what the shopper saves, who sells it and when it ends. */
export function Bundles({ bundles, m, locale, onNavigate }: { bundles: BundleCard[]; m: NezaMessages; locale: NezaLocale; onNavigate: () => void }) {
  return (
    <ul className={styles.cards} aria-label={m.bundle.heading}>
      {bundles.map((bundle) => {
        const ends = bundle.endsAt ? formatNezaKigaliDateTime(bundle.endsAt, locale) : null;
        return (
          <li key={bundle.id} className={styles.infoCard}>
            <div className={styles.infoHead}>
              <CardName href={internalHref(bundle.href)} name={bundle.name} onNavigate={onNavigate} />
              <span className={`${styles.pill} ${styles.pillSaving} ${styles.numeric}`}>
                <Tag size={14} aria-hidden="true" />
                <span className="visually-hidden">{m.bundle.saving} </span>-{bundle.percentOff}%
              </span>
            </div>
            <p className={styles.infoMeta}>
              <span className={styles.numeric}>{nezaCount(bundle.productCount, m.bundle.items, locale)}</span>
              <span>
                {m.product.soldBy} {bundle.shopName ?? "BeautyBOX"}
              </span>
            </p>
            {ends && bundle.endsAt ? (
              <p className={styles.infoNote}>
                {m.bundle.ends}{" "}
                <time dateTime={bundle.endsAt} className={styles.numeric}>
                  {ends}
                </time>{" "}
                ({m.kigaliTime})
              </p>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/** When a bag would arrive in Kigali and what delivery costs (CC-56), from the published rules. */
export function DeliveryEstimate({ estimate, m, locale, onNavigate }: { estimate: DeliveryEstimateCard; m: NezaMessages; locale: NezaLocale; onNavigate: () => void }) {
  const id = useId();
  const href = internalHref(estimate.href);
  const sameDay = estimate.window === "SAME_DAY";
  const knownWindow = sameDay || estimate.window === "NEXT_MORNING";
  const severalShops = estimate.shopCount > 1;
  // A saved card can be damaged: an amount is shown only when it is a real number, and the
  // cut-off only when it is a time of day ("99:99" and "1e999" are neither).
  const fee = typeof estimate.feeRwf === "number" && Number.isFinite(estimate.feeRwf) ? estimate.feeRwf : null;
  const extra = severalShops && typeof estimate.extraStopFeeRwf === "number" && Number.isFinite(estimate.extraStopFeeRwf) ? estimate.extraStopFeeRwf : null;
  const cutoff = typeof estimate.cutoffKigali === "string" && KIGALI_TIME.test(estimate.cutoffKigali) ? estimate.cutoffKigali : null;
  return (
    <section className={styles.estimate} aria-labelledby={`${id}-title`}>
      <div className={styles.infoHead}>
        <p id={`${id}-title`} className={styles.estimateTitle}>
          <Truck size={16} aria-hidden="true" />
          {m.delivery.title}
        </p>
        {knownWindow ? (
          <span className={`${styles.pill} ${sameDay ? styles.pillGood : ""}`}>
            {sameDay ? <Zap size={14} aria-hidden="true" /> : <Sunrise size={14} aria-hidden="true" />}
            {sameDay ? m.delivery.sameDay : m.delivery.nextMorning}
          </span>
        ) : null}
      </div>
      {estimate.label ? <p>{estimate.label}</p> : null}
      <dl className={styles.facts}>
        <div>
          <dt>{m.delivery.fee}</dt>
          <dd>
            {fee === null ? m.delivery.feeUnknown : <span className={styles.numeric}>{formatNezaRwf(fee, locale)}</span>}
            {estimate.bandLabel ? <span className={styles.factNote}> · {estimate.bandLabel}</span> : null}
          </dd>
        </div>
        {cutoff ? (
          <div>
            <dt>{m.delivery.cutoff}</dt>
            <dd>
              <span className={styles.numeric}>{cutoff}</span> ({m.kigaliTime})
            </dd>
          </div>
        ) : null}
        {extra !== null ? (
          <div>
            <dt>{m.delivery.extraShop}</dt>
            <dd className={styles.numeric}>{formatNezaRwf(extra, locale)}</dd>
          </div>
        ) : null}
      </dl>
      {severalShops ? <p className={styles.infoNote}>{m.delivery.sealedBag}</p> : null}
      {href ? (
        <Link href={href} className={styles.cardLink} onClick={onNavigate}>
          {m.delivery.link}
        </Link>
      ) : null}
    </section>
  );
}

/**
 * The cards of one kind in a reply, or none. A conversation restored from this tab's storage can
 * be older than a field or damaged, so anything that is not a list of cards is left out.
 */
function cardList<T>(value: T[] | null | undefined): T[] {
  return Array.isArray(value) ? value.filter((card) => typeof card === "object" && card !== null) : [];
}

/** Everything shown under the words of one of Neza's replies: products, shops, bundles, delivery. */
export function ReplyCards({
  reply,
  m,
  locale,
  onOpen,
  onNavigate,
}: {
  reply: Pick<Reply, "products" | "shops" | "bundles" | "deliveryEstimate">;
  m: NezaMessages;
  locale: NezaLocale;
  /** A product was opened: counted, then the chat closes. */
  onOpen: () => void;
  /** Another page was opened from a card: the chat closes. */
  onNavigate: () => void;
}) {
  const products = cardList(reply.products);
  // CC-56 cards. A conversation saved before them has none of these fields.
  const shops = cardList(reply.shops);
  const bundles = cardList(reply.bundles);
  const estimate = typeof reply.deliveryEstimate === "object" && reply.deliveryEstimate !== null && !Array.isArray(reply.deliveryEstimate) ? reply.deliveryEstimate : null;
  return (
    <>
      {products.length ? <Products products={products} m={m} locale={locale} onOpen={onOpen} onNavigate={onNavigate} /> : null}
      {shops.length ? <Shops shops={shops} m={m} locale={locale} onNavigate={onNavigate} /> : null}
      {bundles.length ? <Bundles bundles={bundles} m={m} locale={locale} onNavigate={onNavigate} /> : null}
      {estimate ? <DeliveryEstimate estimate={estimate} m={m} locale={locale} onNavigate={onNavigate} /> : null}
    </>
  );
}

function PersonCard({ support, m, locale }: { support: Support; m: NezaMessages; locale: NezaLocale }) {
  return (
    <div className={styles.person}>
      <p className={styles.personTitle}>{m.person.title}</p>
      <p className={styles.muted}>{m.person.body}</p>
      <div className={styles.personActions}>
        {support.phone ? (
          <>
            <a className={styles.action} href={`https://wa.me/${digits(support.phone)}`} target="_blank" rel="noopener noreferrer" onClick={() => sendEvent("PERSON_OPEN", locale)}>
              <MessageCircle size={16} aria-hidden="true" />
              {m.person.whatsapp}
            </a>
            <a className={styles.action} href={`tel:${support.phone.replace(/\s+/g, "")}`} onClick={() => sendEvent("PERSON_OPEN", locale)}>
              <Phone size={16} aria-hidden="true" />
              {m.person.call}
            </a>
          </>
        ) : null}
        {support.email ? (
          <a className={styles.action} href={`mailto:${support.email}`} onClick={() => sendEvent("PERSON_OPEN", locale)}>
            <Mail size={16} aria-hidden="true" />
            {m.person.email}
          </a>
        ) : null}
      </div>
      <p className={styles.muted}>{[support.phone, m.person.hours].filter(Boolean).join(" · ")}</p>
    </div>
  );
}

function OrderCheck({ m, locale, onNavigate }: { m: NezaMessages; locale: NezaLocale; onNavigate: () => void }) {
  const id = useId();
  const [reference, setReference] = useState("");
  const [phone, setPhone] = useState("");
  const [state, setState] = useState<{ kind: "idle" | "busy" } | { kind: "ready"; orderId: string } | { kind: "message"; text: string; error: boolean }>({ kind: "idle" });

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (state.kind === "busy") return;
    const compact = reference.trim().toUpperCase().replace(/\s+/g, "");
    const ref = /^BB[A-Z0-9]{8}$/.test(compact) ? `BB-${compact.slice(2, 6)}-${compact.slice(6)}` : compact;
    const canonical = toCanonicalRwandaPhone(phone);
    if (!REFERENCE_FORMAT.test(ref) || !canonical) {
      setState({ kind: "message", text: !REFERENCE_FORMAT.test(ref) ? m.order.invalid : m.order.phoneHint, error: true });
      return;
    }
    setState({ kind: "busy" });
    sendEvent("ORDER_CHECK", locale);
    try {
      const result = await api<{ status: "READY"; orderId: string } | { status: "LINK_SENT_IF_MATCH" }>("/order-access/lookup", {
        method: "POST",
        body: { reference: ref, phone: canonical },
      });
      setState(result.status === "READY" ? { kind: "ready", orderId: result.orderId } : { kind: "message", text: m.order.sent, error: false });
    } catch (error) {
      const invalid = error instanceof ApiError && error.code === "VALIDATION_ERROR";
      setState({ kind: "message", text: invalid ? m.order.invalid : m.order.failed, error: true });
    }
  }

  return (
    <form className={styles.order} onSubmit={submit} aria-labelledby={`${id}-title`} noValidate>
      <p id={`${id}-title`} className={styles.personTitle}>
        {m.order.title}
      </p>
      <p className={styles.muted}>{m.order.body}</p>
      <label className={styles.field} htmlFor={`${id}-ref`}>
        <span>{m.order.reference}</span>
        <input id={`${id}-ref`} value={reference} onChange={(e) => setReference(e.target.value)} autoComplete="off" autoCapitalize="characters" spellCheck={false} maxLength={20} aria-describedby={`${id}-ref-hint`} />
        <span id={`${id}-ref-hint`} className={styles.hint}>
          {m.order.referenceHint}
        </span>
      </label>
      <label className={styles.field} htmlFor={`${id}-phone`}>
        <span>{m.order.phone}</span>
        <input id={`${id}-phone`} value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" autoComplete="tel" maxLength={20} aria-describedby={`${id}-phone-hint`} />
        <span id={`${id}-phone-hint`} className={styles.hint}>
          {m.order.phoneHint}
        </span>
      </label>
      <button type="submit" className={styles.primary} disabled={state.kind === "busy"}>
        {state.kind === "busy" ? m.order.checking : m.order.submit}
      </button>
      <div role="status" aria-live="polite">
        {state.kind === "ready" ? (
          <p className={styles.ok}>
            {m.order.ready}{" "}
            <Link href={`/orders/${state.orderId}`} onClick={onNavigate}>
              {m.order.open}
            </Link>
          </p>
        ) : state.kind === "message" ? (
          <p className={state.error ? styles.error : styles.muted}>{state.text}</p>
        ) : null}
      </div>
    </form>
  );
}

function Actions({ actions, support, m, locale, onNavigate }: { actions: ChatAction[]; support: Support; m: NezaMessages; locale: NezaLocale; onNavigate: () => void }) {
  const links = actions.filter((a): a is Extract<ChatAction, { kind: "link" }> => a.kind === "link");
  return (
    <>
      {actions.some((a) => a.kind === "order-check") ? <OrderCheck m={m} locale={locale} onNavigate={onNavigate} /> : null}
      {actions.some((a) => a.kind === "support") ? <PersonCard support={support} m={m} locale={locale} /> : null}
      {links.length ? (
        <p className={styles.links}>
          {links.map((l) => (
            <Link key={l.href} href={l.href} className={styles.action} onClick={onNavigate}>
              {l.label}
            </Link>
          ))}
        </p>
      ) : null}
    </>
  );
}

function ChatCart({ locale }: { locale: NezaLocale }) {
  const { count } = useCart();
  const cue = useBagArrivalCue();
  return (
    <button
      type="button"
      data-bag-drop-target="cart"
      className={styles.iconButton + " " + styles.cartChip + " " + cue}
      aria-label={cartChipLabel(count, locale)}
      aria-haspopup="dialog"
      onClick={() => emitOpenCart()}
    >
      <BagIcon filled={count > 0} />
      {count > 0 ? <span className={styles.cartChipCount} aria-hidden="true">{count}</span> : null}
    </button>
  );
}

export function NezaChat({ disclosureVersion, support }: { disclosureVersion: string; support: Support }) {
  const pathname = usePathname();
  const router = useRouter();
  const baseId = useId();
  const [open, setOpen] = useState(false);
  const [locale, setLocale] = useState<NezaLocale>("en");
  const [entries, setEntries] = useState<Entry[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [personOpen, setPersonOpen] = useState(false);
  const [restored, setRestored] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const threadRef = useRef<HTMLDivElement>(null);
  const m = nezaMessages[locale];
  // Release the Radix focus trap when either the added-item card or the chip opens Cart.
  useEffect(() => subscribeOpenCart(() => setOpen(false)), []);
  // The floating launcher never sits on top of another dialog, drawer or sheet (spec 7.0).
  const routeHidden = HIDDEN_ON.test(pathname ?? "");
  const coveredByDialog = useSyncExternalStore(
    routeHidden ? noopSubscribe : watchDialogs,
    routeHidden ? neverCovered : otherDialogOpen,
    noDialogOnServer,
  );
  if (coveredByDialog && open) setOpen(false);
  const hidden = routeHidden || coveredByDialog;

  // On first open, restore this tab's conversation, or pick French when the page is in French.
  function onOpenChange(next: boolean) {
    if (next && !restored) {
      const saved = load();
      if (saved) {
        setLocale(saved.locale);
        setEntries(saved.entries);
      } else if (document.documentElement.lang.toLowerCase().startsWith("fr")) {
        setLocale("fr");
      }
      setRestored(true);
    }
    setOpen(next);
  }

  useEffect(() => {
    if (!restored) return;
    try {
      window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ locale, entries: entries.filter((e) => e.role !== "error").slice(-40) }));
    } catch {
      // Storage full or blocked: the chat still works for this page.
    }
  }, [entries, locale, restored]);

  // Keep the newest message in view.
  useEffect(() => {
    const thread = threadRef.current;
    if (thread) thread.scrollTop = thread.scrollHeight;
  }, [entries, busy, personOpen, open]);

  const send = useCallback(
    async (text: string, retryOf?: string) => {
      const message = text.trim();
      if (!message || busy) return;
      if (message.length > MAX_MESSAGE) {
        setEntries((list) => [...list, { id: newId(), role: "error", text: m.errors.tooLong, locale, retry: null }]);
        return;
      }
      const user: Entry = { id: newId(), role: "user", text: message, locale };
      const base = retryOf ? entries.filter((e) => e.id !== retryOf) : entries;
      const next = retryOf ? base : [...base, user];
      setEntries(next);
      setDraft("");
      setBusy(true);
      const history = next
        .filter((e): e is Exclude<Entry, { role: "error" }> => e.role !== "error")
        .slice(-HISTORY)
        .map((e) => (e.role === "user" ? { role: "user" as const, text: e.text } : { role: "assistant" as const, text: e.reply.text }));
      try {
        await ensureGuestSession();
        const result = await api<ChatResult>("/neza/chat", {
          method: "POST",
          body: { locale, turnId: newId(), disclosureVersion, messages: history },
        });
        setEntries((list) => [...list, { id: newId(), role: "neza", reply: result.reply, locale }]);
        // The notice changed since this page loaded: fetch the current one for the next message.
        if (result.code === "NOTICE_CHANGED") router.refresh();
      } catch (error) {
        const text =
          error instanceof ApiError && error.code === "RATE_LIMITED"
            ? m.errors.rateLimited
            : error instanceof ApiError && error.code === "NETWORK"
              ? m.errors.network
              : m.errors.generic;
        const lastUser = [...next].reverse().find((e) => e.role === "user");
        setEntries((list) => [...list, { id: newId(), role: "error", text, locale, retry: lastUser?.role === "user" ? lastUser.text : null }]);
      } finally {
        setBusy(false);
        window.requestAnimationFrame(() => inputRef.current?.focus());
      }
    },
    [busy, disclosureVersion, entries, locale, m, router],
  );

  function submit(event: FormEvent) {
    event.preventDefault();
    void send(draft);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send(draft);
    }
  }

  function newChat() {
    setEntries([]);
    setPersonOpen(false);
    setDraft("");
    window.requestAnimationFrame(() => inputRef.current?.focus());
  }

  const close = () => setOpen(false);
  const hasUser = entries.some((e) => e.role === "user");

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      {hidden ? null : (
        <Dialog.Trigger asChild>
          <button type="button" className={styles.launcher} data-testid="neza-launcher">
            <span className={styles.launcherIcon} aria-hidden="true">
              <MessageCircle size={22} />
            </span>
            <span className={styles.launcherLabel}>{m.launcher}</span>
          </button>
        </Dialog.Trigger>
      )}
      <Dialog.Portal>
        <Dialog.Overlay className={styles.overlay} />
        <Dialog.Content
          className={styles.panel}
          data-neza-panel=""
          lang={locale}
          aria-describedby={`${baseId}-notice`}
          onCloseAutoFocus={(event) => {
            if (document.querySelector('[data-cart-panel]')) event.preventDefault();
          }}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            inputRef.current?.focus();
          }}
        >
          <header className={styles.head}>
            <span className={styles.avatar} aria-hidden="true">
              <Sparkles size={18} />
            </span>
            <div className={styles.who}>
              <Dialog.Title className={styles.title}>{m.title}</Dialog.Title>
              <p className={styles.role}>{m.role}</p>
            </div>
            <fieldset className={styles.language}>
              <legend className="visually-hidden">{m.language}</legend>
              {(["en", "fr"] as const).map((l) => (
                <label key={l} className={styles.languageChoice} lang={l}>
                  <input type="radio" name={`${baseId}-lang`} value={l} checked={locale === l} onChange={() => setLocale(l)} aria-label={m.languageNames[l]} />
                  <span aria-hidden="true">{l.toUpperCase()}</span>
                </label>
              ))}
            </fieldset>
            <ChatCart locale={locale} />
            <Dialog.Close asChild>
              <button type="button" className={styles.iconButton} aria-label={m.close}>
                <X size={20} aria-hidden="true" />
              </button>
            </Dialog.Close>
          </header>

          <div className={styles.toolbar}>
            <button type="button" className={styles.toolbarButton} aria-expanded={personOpen} onClick={() => { setPersonOpen((v) => !v); if (!personOpen) sendEvent("PERSON_OPEN", locale); }}>
              <Headset size={16} aria-hidden="true" />
              {m.person.open}
            </button>
            {hasUser ? (
              <button type="button" className={styles.toolbarButton} onClick={newChat}>
                <RotateCcw size={15} aria-hidden="true" />
                {m.newChat}
              </button>
            ) : null}
          </div>

          <div ref={threadRef} className={styles.thread} role="log" aria-label={m.conversation} aria-live="polite" aria-relevant="additions" data-testid="neza-thread">
            <div className={styles.neza}>
              <div className={styles.bubble}>
                <p>{m.welcome}</p>
              </div>
            </div>
            {personOpen ? (
              <div className={styles.neza}>
                <div className={styles.bubble}>
                  <PersonCard support={support} m={m} locale={locale} />
                </div>
              </div>
            ) : null}
            {!hasUser ? (
              <ul className={styles.starters} aria-label={m.conversation}>
                {m.starters.map((s) => (
                  <li key={s}>
                    <button type="button" className={styles.starter} disabled={busy} onClick={() => void send(s)}>
                      {s}
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}

            {entries.map((entry) =>
              entry.role === "user" ? (
                <div key={entry.id} className={styles.you} lang={entry.locale}>
                  <p className={styles.youBubble}>
                    <span className="visually-hidden">{nezaMessages[entry.locale].you}: </span>
                    {entry.text}
                  </p>
                </div>
              ) : entry.role === "neza" ? (
                <div key={entry.id} className={styles.neza} lang={entry.locale}>
                  <div className={styles.bubble} data-source={entry.reply.source}>
                    <span className="visually-hidden">{nezaMessages[entry.locale].neza}: </span>
                    <ReplyText text={entry.reply.text} />
                    <ReplyCards reply={entry.reply} m={nezaMessages[entry.locale]} locale={entry.locale} onOpen={() => { sendEvent("PRODUCT_OPEN", entry.locale); close(); }} onNavigate={close} />
                    <Actions actions={entry.reply.actions ?? []} support={support} m={nezaMessages[entry.locale]} locale={entry.locale} onNavigate={close} />
                  </div>
                </div>
              ) : (
                <div key={entry.id} className={styles.neza} lang={entry.locale}>
                  <div className={`${styles.bubble} ${styles.errorBubble}`} role="alert">
                    <p>{entry.text}</p>
                    {entry.retry ? (
                      <button type="button" className={styles.textButton} onClick={() => void send(entry.retry!, entry.id)} disabled={busy}>
                        <RotateCcw size={14} aria-hidden="true" />
                        {nezaMessages[entry.locale].send}
                      </button>
                    ) : null}
                  </div>
                </div>
              ),
            )}

            {busy ? (
              <div className={styles.neza}>
                <div className={styles.bubble} aria-label={m.typing} role="status">
                  <span className={styles.typing} aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </span>
                  <span className="visually-hidden">{m.typing}</span>
                </div>
              </div>
            ) : null}
          </div>

          <div className={styles.dock}>
          <form data-sticky-bottom="" className={styles.composer} onSubmit={submit}>
            <label htmlFor={`${baseId}-input`} className="visually-hidden">
              {m.placeholder}
            </label>
            <textarea
              id={`${baseId}-input`}
              ref={inputRef}
              rows={1}
              value={draft}
              maxLength={MAX_MESSAGE}
              placeholder={m.placeholder}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={onKeyDown}
              aria-describedby={`${baseId}-notice`}
              enterKeyHint="send"
            />
            <button type="submit" className={styles.send} disabled={busy || !draft.trim()} aria-label={busy ? m.sending : m.send}>
              <ArrowUp size={20} aria-hidden="true" />
            </button>
          </form>
          <p id={`${baseId}-notice`} className={styles.notice}>
            {m.notice}{" "}
            <Link href="/help/privacy" onClick={close}>
              {m.privacyLabel}
            </Link>
          </p>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
