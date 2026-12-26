"use client";

import Link from "next/link";
import { AppSettingsLink } from "@/components/pwa/Mobile";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { usePathname, useRouter } from "next/navigation";
import { useCart } from "@/components/cart/CartProvider";
import { CartPanel } from "@/components/cart/CartPanel";
import { subscribeBagArrived } from "@/lib/bag-drop";
import { prefersReducedMotion } from "@/lib/view-transition";
import { formatRwf } from "@/modules/shared/money";
import type { MarketNav, NavEntry, NavRow } from "@/lib/market-nav";
import theme from "@/components/market/theme.module.css";
import styles from "./Layout.module.css";

/** Closes an overlay when the route changes. */
export function useCloseOnNavigation(close: () => void) {
  const pathname = usePathname();
  const [last, setLast] = useState(pathname);
  if (pathname !== last) {
    setLast(pathname);
    close();
  }
}

/** Keeps Tab inside a modal panel and closes it with Escape. */
export function trapFocus(
  event: React.KeyboardEvent,
  root: HTMLElement | null,
  close: () => void,
) {
  if (event.key === "Escape") {
    event.preventDefault();
    close();
    return;
  }
  if (event.key !== "Tab" || !root) return;
  const items = [
    ...root.querySelectorAll<HTMLElement>(
      "a[href], button:not([disabled]), input:not([disabled]), select:not([disabled])",
    ),
  ].filter((el) => el.offsetParent !== null);
  if (!items.length) return;
  const first = items[0]!;
  const last = items[items.length - 1]!;
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

/** The sticky header, with the design's shadow once the page has scrolled. */
export function StickyHeader({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const unstuck =
    pathname?.startsWith("/checkout") || pathname?.startsWith("/payment");
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    if (unstuck) return;
    const onScroll = () => setStuck(window.scrollY > 20);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [unstuck]);
  return (
    <header
      className={
        styles.header +
        (unstuck
          ? " " + styles.headerUnstuck
          : stuck
            ? " " + styles.stuck
            : "")
      }
    >
      {children}
    </header>
  );
}

/** EN | FR. French copy is not written yet, so FR says so instead of switching. */
export function LanguageSwitch() {
  const [note, setNote] = useState(false);
  return (
    <>
      <div role="group" aria-label="Language" className={styles.lang}>
        <button type="button" aria-pressed="true" aria-label="EN, English" lang="en">
          EN
        </button>
        <button
          type="button"
          aria-pressed="false"
          aria-label="FR, Français"
          lang="fr"
          onClick={() => setNote(true)}
        >
          FR
        </button>
      </div>
      <span role="status" className={styles.langNote}>
        {note ? "Français : bientôt disponible" : ""}
      </span>
    </>
  );
}

/** Header cart: opens the cart panel (DR-067). Count and total appear after the first item. */
export function CartButton() {
  const { cart, count, status } = useCart();
  const [open, setOpen] = useState(false);
  const [pulsing, setPulsing] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const ready = status === "ready";
  const has = ready && count > 0 && Boolean(cart);
  const total = cart ? formatRwf(cart.subtotalRwf) : "";
  const items = count === 1 ? "1 item" : `${count} items`;
  // The spoken name starts with the visible text (WCAG 2.5.3).
  const label = has ? `Cart ${total}, ${items}` : "Cart, empty";

  useEffect(() => {
    let timer: number | undefined;
    const unsubscribe = subscribeBagArrived(() => {
      if (prefersReducedMotion()) return;
      setPulsing(false);
      window.clearTimeout(timer);
      window.requestAnimationFrame(() => {
        setPulsing(true);
        timer = window.setTimeout(() => setPulsing(false), 240);
      });
    });
    return () => {
      window.clearTimeout(timer);
      unsubscribe();
    };
  }, []);

  return (
    <>
      <button
        ref={button}
        type="button"
        className={styles.cart + (pulsing ? " " + styles.cartPulse : "")}
        data-bag-drop-target="cart"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={label}
        onClick={() => setOpen(true)}
      >
        <span className={styles.cartIcon} aria-hidden="true">
          <svg
            width="22"
            height="22"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M5 8h14l-1 12H6L5 8z" />
            <path d="M9 8V6a3 3 0 0 1 6 0v2" />
          </svg>
          {has ? <span className={styles.cartBadge} data-count={count} /> : null}
        </span>
        <span className={styles.cartText} aria-hidden="true">
          {has ? (
            <span className={styles.cartTxtFull}>
              <span>Cart</span> <span className="tabular">{total}</span>
            </span>
          ) : (
            <span className={styles.cartTxt}>Cart</span>
          )}
        </span>
      </button>
      {open ? (
        <CartPanel
          onClose={() => {
            setOpen(false);
            window.setTimeout(() => button.current?.focus(), 0);
          }}
        />
      ) : null}
    </>
  );
}

/** Below 1,024 px: the "Categories" button and its drawer (the design's left panel). */
export function CategoriesMenu({ nav }: { nav: MarketNav }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const close = () => {
    setOpen(false);
    window.setTimeout(() => button.current?.focus(), 0);
  };
  useCloseOnNavigation(() => setOpen(false));

  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLElement>("button")?.focus();
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        window.setTimeout(() => button.current?.focus(), 0);
      }
    };
    const onSubmit = () => setOpen(false);
    document.addEventListener("keydown", onKey);
    document.addEventListener("submit", onSubmit, true);
    return () => {
      document.body.style.overflow = previous;
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("submit", onSubmit, true);
    };
  }, [open]);

  return (
    <>
      <button
        ref={button}
        type="button"
        className={styles.menuButton}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="Shop categories"
        onClick={() => setOpen(true)}
      >
        <svg
          aria-hidden="true"
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        >
          <path d="M4 7h16M4 12h16M4 17h16" />
        </svg>
        <span className={styles.hideXs} aria-hidden="true">
          Categories
        </span>
      </button>
      {open
        ? createPortal(
            <div className={styles.drawerRoot}>
              <div className={styles.scrim} aria-hidden="true" onClick={close} />
              <div
                ref={panel}
                className={styles.drawer}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            onKeyDown={(event) => {
              if (event.key !== "Escape") trapFocus(event, panel.current, close);
            }}
          >
            <div className={styles.drawerHead}>
              <h2 id={titleId}>Shop by category</h2>
              <button
                type="button"
                className={styles.close}
                onClick={close}
                aria-label="Close categories"
              >
                ✕
              </button>
            </div>
            <nav aria-label="Categories">
              <ul className={styles.drawerList}>
                {nav.entries.map((n) => (
                  <li key={n.id}>
                    <Link
                      href={n.href}
                      onClick={() => setOpen(false)}
                      className={
                        (n.red ? styles.red : "") + (n.bold ? " " + styles.bold : "")
                      }
                    >
                      <span>{n.label}</span>
                      <span aria-hidden="true">›</span>
                    </Link>
                  </li>
                ))}
                <AppSettingsLink menu onClick={close} />
              </ul>
            </nav>
          </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

/** 1,024 px and wider: the category row. Hover opens a panel after a short pause; a mouse
 * click goes to the entry's page; Enter/Space toggles the panel; Escape closes it and
 * returns focus; tabbing out closes it. */
export function CategoryRow({ nav }: { nav: MarketNav }) {
  const [active, setActive] = useState<string | null>(null);
  const root = useRef<HTMLElement>(null);
  const triggers = useRef(new Map<string, HTMLButtonElement>());
  const timer = useRef<number | undefined>(undefined);
  const router = useRouter();
  const prefix = useId();
  useCloseOnNavigation(() => setActive(null));

  useEffect(() => {
    if (!active) return;
    function outside(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) setActive(null);
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [active]);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const hoverOpen = (id: string) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setActive(id), active ? 0 : 140);
  };
  const hoverClose = () => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setActive(null), 200);
  };
  const go = (href: string) => {
    setActive(null);
    router.push(href);
  };

  return (
    <nav
      ref={root}
      className={styles.nav}
      aria-label="Shop departments"
      onKeyDown={(event) => {
        if (event.key === "Escape" && active) {
          event.preventDefault();
          const id = active;
          setActive(null);
          triggers.current.get(id)?.focus();
        }
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setActive(null);
      }}
    >
      <ul className={styles.navInner}>
        {nav.entries.map((n) => {
          const cls =
            (n.red ? styles.red + " " : "") + (n.bold ? styles.bold + " " : "");
          if (!n.cols && !n.all) {
            return (
              <li key={n.id}>
                <Link href={n.href} className={styles.navLink + " " + cls}>
                  {n.label}
                </Link>
              </li>
            );
          }
          const open = active === n.id;
          return (
            <li
              key={n.id}
              className={n.hideMid ? styles.hideMid : undefined}
              onMouseEnter={() => hoverOpen(n.id)}
              onMouseLeave={hoverClose}
            >
              <button
                type="button"
                ref={(node) => {
                  if (node) triggers.current.set(n.id, node);
                }}
                className={styles.navBtn + " " + cls}
                aria-expanded={open}
                aria-controls={prefix + "-" + n.id}
                onClick={(event) => {
                  // A pointer click goes to the page; keyboard activation (detail 0)
                  // opens or closes the panel.
                  if (event.detail > 0) {
                    go(n.href);
                    return;
                  }
                  window.clearTimeout(timer.current);
                  setActive(open ? null : n.id);
                }}
              >
                {n.short ? (
                  <>
                    <span className={styles.long}>{n.label}</span>
                    <span className={styles.short}>{n.short}</span>
                  </>
                ) : (
                  n.label
                )}
              </button>
              <MegaPanel
                id={prefix + "-" + n.id}
                entry={n}
                open={open}
                onNavigate={() => setActive(null)}
              />
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

function Rows({ rows, onNavigate }: { rows: NavRow[]; onNavigate: () => void }) {
  return rows.map((t) => (
    <Link
      key={t.label}
      href={t.href}
      onClick={onNavigate}
      className={styles.megaLink + (t.strong ? " " + styles.strong : "")}
    >
      <span>{t.label}</span>
      {t.note ? <span className={styles.megaNote}>{t.note}</span> : null}
    </Link>
  ));
}

function MegaPanel({
  id,
  entry,
  open,
  onNavigate,
}: {
  id: string;
  entry: NavEntry;
  open: boolean;
  onNavigate: () => void;
}) {
  const cols = entry.cols;
  const all = entry.all;
  return (
    <div id={id} hidden={!open} className={styles.mega}>
      <div className={styles.megaInner}>
        {cols ? (
          <div className={styles.megaCols}>
            <div className={styles.megaCol}>
              <p className={styles.megaH}>{cols.h1}</p>
              <Rows rows={cols.col1} onNavigate={onNavigate} />
            </div>
            <div className={styles.megaCol}>
              <p className={styles.megaH}>{cols.h2}</p>
              <Rows rows={cols.col2} onNavigate={onNavigate} />
            </div>
            <div className={styles.megaCol}>
              <p className={styles.megaH}>{cols.h3}</p>
              <Rows rows={cols.col3} onNavigate={onNavigate} />
            </div>
            <Link
              href={cols.feat.href}
              onClick={onNavigate}
              className={
                styles.megaFeat +
                " " +
                (cols.feat.bg === "theme"
                  ? styles.featTheme
                  : cols.feat.bg === "deep"
                    ? styles.featDeep
                    : theme[cols.feat.bg])
              }
            >
              {cols.feat.img ? (
                <img src={cols.feat.img} alt="" loading="lazy" width={150} height={168} />
              ) : null}
              <span className={styles.megaFeatText}>
                <span>{cols.feat.kicker}</span>
                <span>{cols.feat.name}</span>
                <span className="tabular">{cols.feat.priceText}</span>
                <span>{cols.feat.cta}</span>
              </span>
            </Link>
          </div>
        ) : null}
        {all ? (
          <div className={styles.megaAll}>
            <div>
              <p className={styles.megaH}>All categories</p>
              <div className={styles.megaCats}>
                {all.cats.map((c) => (
                  <Link key={c.label} href={c.href} onClick={onNavigate} className={styles.megaCat}>
                    <img src={c.img} alt="" loading="lazy" width={56} height={56} className={theme[c.tint]} />
                    <span>{c.label}</span>
                  </Link>
                ))}
              </div>
            </div>
            <div className={styles.megaCol}>
              <p className={styles.megaH}>Quick picks</p>
              <Rows rows={all.picks} onNavigate={onNavigate} />
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
