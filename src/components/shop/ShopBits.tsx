import Link from "next/link";
import { AlertTriangle, ArrowRight, Check, CheckCircle2, Clock, MapPin, Package, Star, Store, Truck, XCircle } from "lucide-react";
import { customers } from "@/lib/review-words";
import type { PublicShop } from "@/modules/shops/shops";
import {
  countLabel,
  shopHref,
  shopInitials,
  shopStatus,
  type ShopStatus,
  type StatusPill as StatusPillData,
} from "./marketplace";
import styles from "./Shop.module.css";

// The small shop pieces shared by the shop pages, the cart and the order page. None of them
// holds state, so they render on the server and inside client components alike.

/** Open or closed as an icon and words; when the shop opens next sits beside the pill and may wrap. */
export function ShopStatusPill({ status }: { status: ShopStatus }) {
  const Icon = status.open ? CheckCircle2 : Clock;
  return (
    <span className={styles.status}>
      <span className={`${styles.pill} ${status.open ? styles.pillOpen : styles.pillClosed}`}>
        <Icon size={14} strokeWidth={2.25} aria-hidden="true" />
        <span>{status.label}</span>
      </span>
      {status.note ? <span className={styles.statusNote}>{status.note}</span> : null}
    </span>
  );
}

const PILL_ICON = { clock: Clock, package: Package, truck: Truck, check: Check, alert: AlertTriangle, x: XCircle };
const PILL_TONE = { pending: styles.pillPending, packed: styles.pillPacked, onWay: styles.pillOnWay, delivered: styles.pillDelivered };

/** A trip's or a shop's progress on the order page: an icon and words. */
export function ProgressPill({ status }: { status: StatusPillData }) {
  const Icon = PILL_ICON[status.icon];
  return (
    <span className={`${styles.pill} ${PILL_TONE[status.tone]}`}>
      <Icon size={14} strokeWidth={2.25} aria-hidden="true" />
      <span>{status.label}</span>
    </span>
  );
}

/**
 * The shop's monogram in a square frame. Shop logos have no reviewed public copy yet, so every
 * shop shows its initials; the shop's name is always printed beside it, so this is decoration.
 */
export function ShopAvatar({ name, large = false }: { name: string; large?: boolean }) {
  const initials = shopInitials(name);
  return (
    <span className={large ? `${styles.avatar} ${styles.avatarLarge}` : styles.avatar} aria-hidden="true">
      {initials || <Store size={large ? 32 : 24} />}
    </span>
  );
}

/** "New shop" until the shop has a rating; then "4.6 from 12 customers", read aloud with what the number counts. */
export function ShopRating({ shop: { ratingCount, ratingAverage } }: { shop: Pick<PublicShop, "ratingCount" | "ratingAverage"> }) {
  if (ratingCount <= 0 || ratingAverage === null) return <span>New shop</span>;
  return (
    <span className="tabular">
      {ratingAverage.toFixed(1)} <span className="visually-hidden">out of 5 stars </span>
      {customers(ratingCount)}
    </span>
  );
}

/** One shop in the directory. The shop's name is the link and the whole card is its target. */
export function ShopCard({ shop }: { shop: PublicShop }) {
  return (
    <article className={styles.card}>
      <div className={styles.cardHead}>
        <ShopAvatar name={shop.name} />
        <div className={styles.cardHeadText}>
          {shop.isFirstParty ? <span className={styles.cardBadge}>BeautyBOX&rsquo;s own shop</span> : null}
          <h2 className={styles.cardName}>
            <Link href={shopHref(shop.slug)} className={styles.cardLink}>
              {shop.name}
            </Link>
          </h2>
        </div>
      </div>
      <ul className={styles.facts}>
        {shop.neighborhood ? (
          <li className={styles.fact}>
            <MapPin size={16} aria-hidden="true" />
            <span>{shop.neighborhood}, Kigali</span>
          </li>
        ) : null}
        <li className={styles.fact}>
          <Star size={16} aria-hidden="true" />
          <ShopRating shop={shop} />
        </li>
        <li className={styles.fact}>
          <Package size={16} aria-hidden="true" />
          <span className="tabular">{countLabel(shop.productCount, "product", "products")}</span>
        </li>
      </ul>
      <div className={styles.cardFoot}>
        <ShopStatusPill status={shopStatus(shop)} />
        <span className={styles.cardCta} aria-hidden="true">
          Visit shop <ArrowRight size={16} />
        </span>
      </div>
    </article>
  );
}

/** "Sold by <shop>": the shop's name links to its page when it has one. */
export function SoldBy({ seller }: { seller: { name: string; href: string | null } }) {
  return (
    <p className={styles.soldBy}>
      Sold by {seller.href ? <Link href={seller.href}>{seller.name}</Link> : <span>{seller.name}</span>}
    </p>
  );
}

export function ShopDirectory({ shops }: { shops: readonly PublicShop[] }) {
  return (
    <ul className={styles.directory} aria-label="Shops on BeautyBOX">
      {shops.map((shop) => (
        <li key={shop.slug}>
          <ShopCard shop={shop} />
        </li>
      ))}
    </ul>
  );
}
