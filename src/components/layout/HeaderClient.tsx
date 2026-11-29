"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { ArrowUpRight, ChevronRight, Menu, ShoppingBag, X } from "lucide-react";
import { useCart } from "@/components/cart/CartProvider";
import { CartPanel } from "@/components/cart/CartPanel";
import { formatRwf } from "@/modules/shared/money";
import { format, messages } from "@/messages";
import type {
  MenuDepartment,
  StorefrontMenu,
} from "@/modules/catalog/storefront";
import styles from "./Layout.module.css";

/** Closes an overlay when the route changes. (Query-only changes are covered by the
 * links' own click handlers and by closing on form submits; reading the query here
 * would make the whole shop chrome suspend on every query change.) */
function useCloseOnNavigation(close: () => void) {
  const pathname = usePathname();
  const [last, setLast] = useState(pathname);
  if (pathname !== last) {
    setLast(pathname);
    close();
  }
}

/** Header cart: opens the cart panel (DR-067). Count and total appear after the first item. */
export function CartButton() {
  const { cart, count, status } = useCart();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const ready = status === "ready";
  // The spoken name starts with the visible text ("Cart" and, at 1024 px and wider,
  // the subtotal) so voice users can say what they see (WCAG 2.5.3).
  const items = count === 1 ? "1 item" : `${count} items`;
  const label =
    !ready || count === 0 || !cart
      ? "Cart, empty"
      : `Cart ${formatRwf(cart.subtotalRwf)}, ${items}`;
  return (
    <>
      <button
        ref={button}
        type="button"
        className={styles.cartButton}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={label}
        onClick={() => setOpen(true)}
      >
        <span className={styles.cartIcon}>
          <ShoppingBag size={20} strokeWidth={1.75} aria-hidden="true" />
          {ready && count > 0 ? (
            <span className={styles.cartBadge} aria-hidden="true">
              {count}
            </span>
          ) : null}
        </span>
        <span className={styles.cartText} aria-hidden="true">
          {ready && count > 0 && cart ? (
            <>
              <span className={styles.cartSmall}>{messages.nav.cart}</span>{" "}
              <span className="tabular">{formatRwf(cart.subtotalRwf)}</span>
            </>
          ) : (
            messages.nav.cart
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

/** Below 1024 px: a "Categories" button that opens a side panel listing every stocked
 * department. Focus moves into the panel, stays there, and returns on close. */
export function CategoriesMenu({ menu }: { menu: StorefrontMenu }) {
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
    panel.current?.querySelector<HTMLElement>("button, a[href]")?.focus();
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        window.setTimeout(() => button.current?.focus(), 0);
      }
    };
    // A search submitted from the header leaves the panel behind: close it.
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
        aria-label={messages.nav.menu}
        onClick={() => setOpen(true)}
      >
        <Menu size={20} aria-hidden="true" />
        <span className={styles.menuButtonText} aria-hidden="true">
          Categories
        </span>
      </button>
      {open ? (
        <div className={styles.drawerRoot}>
          <div
            className={styles.scrim}
            aria-hidden="true"
            onClick={close}
          />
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
              <h2 id={titleId}>{messages.store.categoriesHeading}</h2>
              <button
                type="button"
                className={styles.closeButton}
                onClick={close}
                aria-label={messages.nav.closeMenu}
              >
                <X size={22} aria-hidden="true" />
              </button>
            </div>
            <nav aria-label="Categories">
              <ul className={styles.drawerList}>
                <li>
                  <Link href="/shop" onClick={() => setOpen(false)}>
                    <strong>{messages.nav.shopAll}</strong>
                    <ChevronRight size={20} aria-hidden="true" />
                  </Link>
                </li>
                {menu.departments.map((d) => (
                  <li key={d.id}>
                    <Link href={d.href} onClick={() => setOpen(false)}>
                      {d.title}
                      <ChevronRight size={20} aria-hidden="true" />
                    </Link>
                  </li>
                ))}
                <li>
                  <Link
                    href="/shop?maxPriceRwf=10000&sort=PRICE_ASC"
                    onClick={() => setOpen(false)}
                  >
                    {messages.store.under10k}
                    <ChevronRight size={20} aria-hidden="true" />
                  </Link>
                </li>
              </ul>
            </nav>
          </div>
        </div>
      ) : null}
    </>
  );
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

/** 1024 px and wider: the department row with mega menus. Hover opens a panel after a
 * short pause; a mouse click on a name goes straight to the department; Enter/Space
 * toggles the panel; Escape closes it and returns focus; tabbing out closes it. It does
 * not use ARIA menu roles, which would impose application-style arrow keys. */
export function DesktopNavigation({ menu }: { menu: StorefrontMenu }) {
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
    timer.current = window.setTimeout(
      () => setActive(id),
      active ? 0 : 140,
    );
  };
  const hoverClose = () => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setActive(null), 120);
  };

  return (
    <nav
      ref={root}
      className={styles.departments}
      aria-label={messages.store.departments}
      onKeyDown={(event) => {
        if (event.key === "Escape" && active) {
          setActive(null);
          triggers.current.get(active)?.focus();
        }
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setActive(null);
      }}
      onMouseLeave={hoverClose}
    >
      <ul className={"container " + styles.departmentList}>
        <li className={styles.shopAllItem}>
          <Link href="/shop" className={styles.departmentLink}>
            <strong>{messages.nav.shopAll}</strong>
          </Link>
        </li>
        {menu.departments.map((d) => (
          <li key={d.id} onMouseEnter={() => hoverOpen(d.id)}>
            <button
              type="button"
              ref={(node) => {
                if (node) triggers.current.set(d.id, node);
              }}
              className={styles.departmentButton}
              aria-expanded={active === d.id}
              aria-controls={prefix + "-" + d.id}
              onClick={(event) => {
                // A pointer click goes to the department; keyboard activation
                // (detail 0) opens or closes its panel.
                if (event.detail > 0) {
                  setActive(null);
                  router.push(d.href);
                  return;
                }
                setActive(active === d.id ? null : d.id);
              }}
            >
              <span className={styles.longLabel}>{d.title}</span>
              <span className={styles.shortLabel}>{d.shortTitle}</span>
            </button>
            <MegaPanel
              id={prefix + "-" + d.id}
              department={d}
              open={active === d.id}
              onNavigate={() => setActive(null)}
            />
          </li>
        ))}
        <li>
          <Link
            href="/shop?maxPriceRwf=10000&sort=PRICE_ASC"
            className={styles.departmentLink}
          >
            {messages.store.under10k}
          </Link>
        </li>
      </ul>
    </nav>
  );
}

function MegaPanel({
  id,
  department,
  open,
  onNavigate,
}: {
  id: string;
  department: MenuDepartment;
  open: boolean;
  onNavigate: () => void;
}) {
  const types = [
    {
      label: format(messages.store.allOf, { title: department.title }),
      href: department.href,
      strong: true,
    },
    ...department.types.map((t) => ({ ...t, strong: false })),
  ];
  return (
    <div id={id} hidden={!open} className={styles.megaPanel}>
      <div className={"container " + styles.megaInner}>
        <div>
          <p className={styles.megaHeading}>{messages.store.shopByType}</p>
          <ul className={styles.megaLinks}>
            {types.map((t) => (
              <li key={t.href}>
                <Link
                  href={t.href}
                  onClick={onNavigate}
                  className={t.strong ? styles.megaStrong : undefined}
                >
                  {t.label}
                </Link>
              </li>
            ))}
          </ul>
        </div>
        <div>
          <p className={styles.megaHeading}>{messages.store.brands}</p>
          <ul className={styles.megaLinks}>
            {department.brands.map((b) => (
              <li key={b.href}>
                <Link href={b.href} onClick={onNavigate}>
                  {b.label}
                </Link>
              </li>
            ))}
          </ul>
        </div>
        <div>
          <p className={styles.megaHeading}>{messages.store.quickPicks}</p>
          <ul className={styles.megaLinks}>
            {department.picks.map((p) => (
              <li key={p.href}>
                <Link href={p.href} onClick={onNavigate}>
                  {p.label}
                </Link>
              </li>
            ))}
          </ul>
        </div>
        {department.feature ? (
          <div className={styles.megaFeature}>
            {department.feature.imageUrl ? (
              <img
                src={department.feature.imageUrl}
                alt=""
                width={220}
                height={220}
                loading="lazy"
              />
            ) : (
              <span className={styles.megaFeaturePlaceholder} />
            )}
            <div>
              <p className={styles.megaHeading}>{messages.store.featured}</p>
              <p className={styles.megaFeatureTitle}>
                {department.feature.title}
              </p>
              <p className="tabular">
                {department.feature.fromPrice ? "From " : ""}
                {formatRwf(department.feature.priceRwf)}
              </p>
              <Link
                href={department.feature.href}
                onClick={onNavigate}
                className={styles.textLink}
              >
                {messages.store.viewProduct}
                <ArrowUpRight size={16} aria-hidden="true" />
              </Link>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
