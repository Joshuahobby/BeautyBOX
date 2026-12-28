import { BagArt } from "@/components/cart/BagArt";
import type { Metadata } from "next";
import { OrderAlerts } from "@/components/pwa/OrderAlerts";
import Link from "next/link";
import { cookies } from "next/headers";
import { Check, MessageCircle, Phone, Warehouse } from "lucide-react";
import { z } from "zod";
import { ButtonLink } from "@/components/ui/Button";
import { Money } from "@/components/ui/Money";
import { Notice } from "@/components/ui/Notice";
import { BundleNote } from "@/components/commerce/BundleNote";
import { ProgressPill } from "@/components/shop/ShopBits";
import {
  HELD_AT_HUB,
  multiShopOrderCopy,
  orderStatusPill,
  shopPartStatus,
  tripShopsLabel,
  tripStatus,
} from "@/components/shop/marketplace";
import { businessContact } from "@/content/beautybox";
import { REVIEW_DAYS } from "@/lib/review-words";
import { format, formatKigaliDateTime, messages } from "@/messages";
import {
  GUEST_COOKIE,
  resolveGuestSession,
} from "@/modules/session/guest-session";
import { OrderPageClaim } from "@/components/account/ClaimOrder";
import { ReorderButton } from "@/components/account/Reorder";
import { ACCOUNT_COOKIE, resolveCustomer } from "@/modules/customers/identity";
import { orderSavedTo } from "@/modules/customers/orders";
import { getOrderReviews } from "@/modules/reviews/reviews";
import { currentSettings } from "@/modules/settings/settings";
import { orderSessionTokensFrom, type OrderViewer } from "@/modules/orders/access";
import {
  getCustomerOrderView,
  type CustomerOrderView,
} from "@/modules/orders/customer-views";
import { getReturnOptions, MAX_REQUESTS, refundNews, showsReturns } from "@/modules/returns/requests";
import { now } from "@/modules/shared/clock";
import { isDomainError } from "@/modules/shared/errors";
import { formatRwf } from "@/modules/shared/money";
import {
  PrivateLink,
  RequestCancellation,
  ShopperChoice,
} from "./OrderActions";
import { OrderReviews } from "./OrderReviews";
import { askNotice } from "./return-copy";
import { ReturnRequests } from "./ReturnRequests";
import styles from "./order.module.css";

export const metadata: Metadata = {
  title: "Your order",
  robots: { index: false, follow: false },
};
export const dynamic = "force-dynamic";

type Step = {
  key: string;
  label: string;
  desc: string;
  time: string | null;
  state: "complete" | "current" | "next";
};

function progress(order: CustomerOrderView): Step[] {
  const keys = ["PAID", "PREPARING", "DISPATCHED", "DELIVERED"];
  const labels = [
    messages.order.stepPaid,
    messages.order.stepPreparing,
    messages.order.stepDispatched,
    messages.order.stepDelivered,
  ];
  const descs = [
    "Payment verified via Mobile Money",
    multiShopOrderCopy(order)?.packed ??
      "Packed at our Kigali shop (Silverback Mall)",
    "Rider heading to your confirmed pin",
    "Order handed to recipient",
  ];
  const times = [
    order.paidAt ? formatKigaliDateTime(order.paidAt) : null,
    null,
    null,
    order.fulfillment?.deliveredAt
      ? formatKigaliDateTime(order.fulfillment.deliveredAt)
      : null,
  ];
  const index = keys.indexOf(order.state);
  return keys.map((key, i) => ({
    key,
    label: labels[i]!,
    desc: descs[i]!,
    time: times[i] ?? null,
    state:
      index === -1
        ? "next"
        : i < index || (i === index && key === "DELIVERED")
          ? "complete"
          : i === index
            ? key === "PAID"
              ? "complete"
              : "current"
            : "next",
  }));
}

/**
 * M4b (DR-203): the returns of a delivered order while return requests are on, and after that what this order was
 * asked for, so that the shopper can always read our answer. Read with the page: a browser never asks for something
 * that is off.
 */
async function returnsOf(orderId: string, viewer: OrderViewer) {
  if (!(await showsReturns(orderId))) return null;
  try {
    const options = await getReturnOptions(viewer, orderId);
    const enabled = (await currentSettings()).returnRequestsEnabled;
    return {
      options, notice: askNotice(options, { enabled, at: now(), maxRequests: MAX_REQUESTS }),
      refunds: Object.fromEntries(await refundNews(options.requests.map((request) => request.id))),
    };
  } catch (error) {
    if (!isDomainError(error)) throw error;
    return null;
  }
}

/** The words of the list on /orders, in this page's colours. */
const BADGE = {
  pending: styles.badgePending,
  packed: styles.badgePacked,
  onWay: styles.badgeOnWay,
  delivered: styles.badgeDelivered,
};

/**
 * What the page says about reviews (M4b, DR-204), once something has arrived. Nothing for an order that is
 * saved to somebody else's account. Before the shopper has signed in or saved the order, only while there is
 * still time to write one.
 */
async function reviewsOf(
  order: CustomerOrderView,
  customer: Awaited<ReturnType<typeof resolveCustomer>>,
  savedTo: "me" | "another" | "none" | null,
) {
  const delivered = order.fulfillments.flatMap((f) => (f.deliveredAt ? [Date.parse(f.deliveredAt)] : []));
  if (delivered.length === 0) return null;
  if (customer && savedTo === "me")
    return { who: "mine" as const, initial: await getOrderReviews(customer, order.id).catch(() => null) };
  if (customer && savedTo === "another") return null;
  if (Math.max(...delivered) < now().getTime() - REVIEW_DAYS * 86_400_000) return null;
  return { who: customer ? ("unsaved" as const) : ("guest" as const), initial: null };
}

// U12 / U13 / U13E / DR-089 / DR-090. Only the original guest session, an order-scoped
// session or the account the order is saved to can see an order; anything else gets the same generic message whether or not it exists.
export default async function OrderPage({
  params,
  searchParams,
}: {
  params: Promise<{ orderId: string }>;
  searchParams: Promise<{ order?: string | string[] }>;
}) {
  const { orderId } = await params;
  const sp = await searchParams;
  const queryOrder = Array.isArray(sp.order) ? sp.order[0] : sp.order;
  const jar = await cookies();
  const customer = await resolveCustomer(jar.get(ACCOUNT_COOKIE)?.value);
  let order: CustomerOrderView | null = null;
  const viewer: OrderViewer = {
    guestSession: await resolveGuestSession(jar.get(GUEST_COOKIE)?.value),
    orderSessionTokens: orderSessionTokensFrom(jar.getAll()),
    customer,
  };
  if (z.uuid().safeParse(orderId).success) {
    try {
      order = await getCustomerOrderView(orderId, viewer);
    } catch (error) {
      if (!isDomainError(error)) throw error;
    }
  }

  if (!order) {
    const lookupHref = queryOrder
      ? `/order-access?order=${encodeURIComponent(queryOrder)}`
      : "/order-access";
    return (
      <div className="container page u-max-712">
        <div className={styles.unavailableCard}>
          <h1 className="page-title">{messages.order.accessUnavailableTitle}</h1>
          <p>{messages.order.accessUnavailableBody}</p>
          <p className="muted">{messages.order.orderUnchanged}</p>
          <div className="u-flex-wrap-3">
            <ButtonLink href={lookupHref} variant="secondary">
              Track with order number
            </ButtonLink>
            <ButtonLink href="/help">
              {messages.checkout.contactSupport}
            </ButtonLink>
            <ButtonLink href="/shop" variant="secondary">
              {messages.order.continueShopping}
            </ButtonLink>
          </div>
        </div>
      </div>
    );
  }

  // M4a (DR-200, DR-201): saving to an account and ordering again exist only while accounts are on.
  const settings = await currentSettings().catch(() => null);
  const accountsOn = settings?.shopperAccountsEnabled === true;
  const savedTo = accountsOn ? await orderSavedTo(order.id, customer) : null;
  const returns = order.state === "DELIVERED" ? await returnsOf(order.id, viewer) : null;
  const reviews = accountsOn && settings?.reviewsEnabled ? await reviewsOf(order, customer, savedTo) : null;
  const confirmed = order.state === "PAID" && order.paymentState === "PAID";
  const onHold = order.state === "ON_HOLD";
  const stateMessage =
    order.state === "CANCELLED" && order.paymentState === "PENDING"
      ? messages.order.cancelledUnresolved
      : messages.order.states[
          order.state as keyof typeof messages.order.states
        ];
  const steps = progress(order);
  const badge = orderStatusPill(order as Parameters<typeof orderStatusPill>[0]);
  // M3b-2 (DR-190): an order from one place has one trip and one part, and shows neither list.
  const trips = order.fulfillments.length > 1 ? order.fulfillments : [];
  const shopParts = order.vendorSlices.length > 1 ? order.vendorSlices : [];
  const multiShop = multiShopOrderCopy(order);

  const supportDigits = businessContact.phone.replace(/\D/g, "");
  const whatsappHref = `https://wa.me/${supportDigits}?text=${encodeURIComponent(
    `Hello BeautyBOX Kigali, I need help with order ${order.reference}.`,
  )}`;
  const telHref = `tel:+${supportDigits}`;

  return (
    <div className="container page">
      <header className={styles.headerBanner}>
        <div className={styles.headerMain}>
          <span className={styles.statusBadge + " " + BADGE[badge.tone]}>
            {badge.label}
          </span>
          <h1 className={styles.headerTitle}>
            {confirmed
              ? messages.order.confirmedHeading
              : format(messages.order.orderHeading, {
                  reference: order.reference,
                })}
          </h1>
          <p className={styles.referenceLine + " tabular"}>
            {format(messages.payment.orderReference, {
              reference: order.reference,
            })}
          </p>
          <p className={styles.referenceHelp}>{messages.order.referenceSave}</p>
          {confirmed ? (
            <div className={styles.paidThanks}>
              <BagArt size="small" />
              <p className={styles.thankYou}>
                Thank you, <strong>{order.recipient.name}</strong>.{" "}
                {multiShop
                  ? multiShop.preparing
                  : "We are preparing your order at our Kigali shop."}
              </p>
            </div>
          ) : null}
        </div>
        <Link
          href={`/order-access?order=${encodeURIComponent(order.reference)}`}
          className={styles.switchOrderBadge}
        >
          Different order
        </Link>
      </header>
      {order.state !== "CANCELLED" && order.state !== "DELIVERED" ? (
        <OrderAlerts orderId={order.id} />
      ) : null}

      <div className={styles.layout}>
        <div className="stack-5">
          {order.isDemo ? (
            <Notice
              tone="warning"
              title="Demo order: synthetic products and a simulated payment. Nothing will be delivered."
            />
          ) : null}

          {confirmed ? (
            <Notice
              tone="success"
              title={messages.order.paymentConfirmed}
              role="status"
            >
              <p>
                {format(messages.order.paymentReceivedAmount, {
                  amount: formatRwf(order.totalRwf),
                })}
              </p>
            </Notice>
          ) : onHold ? (
            <Notice
              tone="warning"
              title={
                order.holdReason === "PAYMENT_REVIEW"
                  ? messages.payment.unresolvedTitle
                  : messages.payment.holdTitle
              }
              role="status"
            >
              <p>
                {order.paymentState === "REFUNDED"
                  ? messages.order.refundedHold
                  : order.holdReason === "PAYMENT_REVIEW"
                    ? messages.order.paymentReviewHold
                    : order.holdReason === "MANUAL"
                      ? messages.order.manualHold
                      : messages.payment.holdBody}
              </p>
            </Notice>
          ) : order.state === "DISPATCHED" &&
            order.fulfillment?.state === "FAILED_ATTEMPT" ? (
            <Notice
              tone="warning"
              title={messages.order.deliveryFailedTitle}
              role="status"
              actions={
                <ButtonLink href="/help" variant="secondary">
                  {messages.checkout.contactSupport}
                </ButtonLink>
              }
            >
              <p>{messages.order.deliveryFailedBody}</p>
            </Notice>
          ) : order.state === "DELIVERED" && order.fulfillment?.deliveredAt ? (
            <Notice
              tone="success"
              title={format(messages.order.deliveredOn, {
                time: formatKigaliDateTime(order.fulfillment.deliveredAt),
              })}
              role="status"
            />
          ) : order.state === "AWAITING_PAYMENT" ? (
            <Notice
              title={messages.order.states.AWAITING_PAYMENT}
              actions={
                order.latestAttempt ? (
                  <ButtonLink
                    href={`/payment/${order.latestAttempt.id}`}
                    variant="secondary"
                  >
                    {messages.payment.checkStatus}
                  </ButtonLink>
                ) : null
              }
            />
          ) : (
            <Notice
              tone={order.state === "DELIVERED" ? "success" : "info"}
              title={stateMessage ?? order.state}
              role="status"
            />
          )}

          {order.recipient.email === undefined &&
          (confirmed || order.state === "PREPARING" || order.state === "DISPATCHED" || order.state === "DELIVERED") ? (
            <Notice tone="info" title={messages.order.noEmailTitle}>
              <p>{messages.order.noEmailBody}</p>
              <p>{messages.order.noEmailFallback}</p>
            </Notice>
          ) : null}

          {order.cancellationRequest?.state === "PENDING" ? (
            <Notice title={messages.order.cancelPending} role="status" />
          ) : null}
          {order.cancellationRequest?.state === "FAILED" &&
          order.state !== "CANCELLED" ? (
            <Notice tone="warning" title={messages.order.cancelDeclined}>
              {order.cancellationRequest.outcome ? (
                <p>{order.cancellationRequest.outcome}</p>
              ) : null}
            </Notice>
          ) : null}

          {order.shopperChoice.state !== "NONE" ? (
            <ShopperChoice
              orderId={order.id}
              version={order.version}
              choice={order.shopperChoice}
            />
          ) : null}

          {!onHold &&
          order.state !== "CANCELLED" &&
          order.state !== "AWAITING_PAYMENT" ? (
            <section
              aria-labelledby="progress-title"
              className={styles.cardSection}
            >
              <h2 id="progress-title" className={styles.cardHeading}>
                {messages.order.progress}
              </h2>
              <ol className={styles.progress}>
                {steps.map((s, i) => (
                  <li key={s.key} className={styles[s.state]}>
                    <span className={styles.dot} aria-hidden="true">
                      {s.state === "complete" ? (
                        <Check size={18} strokeWidth={2.75} />
                      ) : (
                        i + 1
                      )}
                    </span>
                    <div className={styles.stepBody}>
                      <span className={styles.stepTitle}>
                        {s.label}
                        <span className="visually-hidden">
                          {" "}
                          (
                          {s.state === "complete"
                            ? messages.order.stepComplete
                            : s.state === "current"
                              ? messages.order.stepCurrent
                              : messages.order.stepNext}
                          )
                        </span>
                      </span>
                      <span className={styles.stepDesc}>{s.desc}</span>
                      {s.time ? (
                        <span className={styles.stepTime + " tabular"}>
                          {s.time}
                        </span>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ol>
            </section>
          ) : null}

          {trips.length > 0 ? (
            <section
              className={styles.cardSection}
              aria-labelledby="trips-title"
            >
              <h2 id="trips-title" className={styles.cardHeading}>
                Your delivery trips
              </h2>
              <p className={styles.sectionLead}>
                Your order reaches you in {trips.length} trips. Each one is
                followed here.
              </p>
              <ol className={styles.trips}>
                {trips.map((trip, index) => (
                  <li key={trip.id} className={styles.trip}>
                    <div className={styles.tripHead}>
                      <h3 className={styles.tripTitle}>Trip {index + 1}</h3>
                      <ProgressPill status={tripStatus(trip)} />
                    </div>
                    <p className={styles.tripShops}>
                      {tripShopsLabel(trip.shopNames)}
                    </p>
                    {trip.heldAtHub ? (
                      <p className={styles.tripHeld}>
                        <Warehouse size={18} aria-hidden="true" />
                        <span>
                          <strong>{HELD_AT_HUB.title}</strong>
                          <span>{HELD_AT_HUB.body}</span>
                        </span>
                      </p>
                    ) : null}
                    {trip.deliveredAt ? (
                      <p className={styles.tripTime + " tabular"}>
                        Delivered {formatKigaliDateTime(trip.deliveredAt)}
                      </p>
                    ) : trip.promisedWindowStart ? (
                      <p className={styles.tripTime + " tabular"}>
                        Expected {formatKigaliDateTime(trip.promisedWindowStart)}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ol>
            </section>
          ) : order.fulfillments.length === 1 &&
            order.fulfillments[0]?.heldAtHub ? (
            <Notice tone="info" title={HELD_AT_HUB.title} role="status">
              <p>{HELD_AT_HUB.body}</p>
            </Notice>
          ) : null}

          {shopParts.length > 0 ? (
            <section
              className={styles.cardSection}
              aria-labelledby="shop-parts-title"
            >
              <h2 id="shop-parts-title" className={styles.cardHeading}>
                Shops in this order
              </h2>
              <ul className={styles.shopParts}>
                {shopParts.map((part) => (
                  <li key={part.reference} className={styles.shopPart}>
                    <div className={styles.shopPartMain}>
                      <strong>{part.shopName}</strong>
                      <span className={styles.shopPartRef + " tabular"}>
                        Reference {part.reference}
                      </span>
                    </div>
                    <ProgressPill status={shopPartStatus(part.state)} />
                    <strong className={styles.shopPartTotal + " tabular"}>
                      <Money amount={part.subtotalRwf} />
                    </strong>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {returns ? (
            <ReturnRequests options={returns.options} notice={returns.notice} refunds={returns.refunds} reference={order.reference} />
          ) : null}
          {reviews ? <OrderReviews order={{ id: order.id, reference: order.reference }} {...reviews} /> : null}

          {order.refunds.length > 0 ? (
            <section
              className={styles.cardSection}
              aria-labelledby="refunds-title"
            >
              <h2 id="refunds-title" className={styles.cardHeading}>
                Refunds
              </h2>
              <div className="stack-2">
                {order.refunds.map((r) => (
                  <Notice
                    key={r.id}
                    tone={
                      r.state === "SUCCEEDED"
                        ? "success"
                        : r.state === "FAILED" || r.state === "UNDER_REVIEW"
                          ? "warning"
                          : "info"
                    }
                    title={
                      r.state === "SUCCEEDED"
                        ? format(messages.order.refundConfirmed, {
                            amount: formatRwf(r.amountRwf),
                          })
                        : r.state === "FAILED"
                          ? messages.order.refundInvestigating
                          : r.state === "UNDER_REVIEW"
                            ? messages.order.refundUnderReview
                            : format(messages.order.refundPending, {
                                amount: formatRwf(r.amountRwf),
                              })
                    }
                  />
                ))}
              </div>
            </section>
          ) : null}

          <section
            className={styles.cardSection}
            aria-labelledby="deliver-title"
          >
            <h2 id="deliver-title" className={styles.cardHeading}>
              {messages.order.deliverTo}
            </h2>
            <div className={styles.deliveryRows}>
              <div className={styles.deliveryRow}>
                <span>Recipient</span>
                <strong>{order.recipient.name}</strong>
              </div>
              {order.recipient.landmark ? (
                <div className={styles.deliveryRow}>
                  <span>Landmark</span>
                  <span>{order.recipient.landmark}</span>
                </div>
              ) : null}
              <div className={styles.deliveryRow}>
                <span>Pin</span>
                <span>Confirmed Kigali map pin</span>
              </div>
              <div className={styles.deliveryRow}>
                <span>{messages.order.deliveryWindow}</span>
                <span>
                  {order.fulfillment?.promisedWindowStart
                    ? formatKigaliDateTime(
                        order.fulfillment.promisedWindowStart,
                      )
                    : order.estimatedDeliveryWindow ||
                      messages.order.deliveryWindowPending}
                </span>
              </div>
            </div>
          </section>

          <p className="label-text muted">{messages.order.keepPrivate}</p>

          <div className="u-flex-wrap-3">
            {accountsOn && order.paidAt !== null ? <ReorderButton orderId={order.id} /> : null}
            {savedTo && reviews?.who !== "unsaved" ? (
              <OrderPageClaim order={{ id: order.id, reference: order.reference }} savedTo={savedTo} />
            ) : null}
            {order.canRequestCancellation ? (
              <RequestCancellation orderId={order.id} version={order.version} />
            ) : null}
            {order.canCreatePrivateLink ? (
              <PrivateLink orderId={order.id} />
            ) : null}
            <ButtonLink href="/shop" variant="secondary">
              {messages.order.continueShopping}
            </ButtonLink>
            <Link href="/help" className={styles.inlineHelpLink}>
              {messages.order.help}
            </Link>
          </div>
        </div>

        <div className={styles.sideStack}>
          <aside className={styles.summary} aria-labelledby="items-title">
            <h2 id="items-title" className={styles.cardHeading}>
              {messages.order.items}
            </h2>
            <ul className={styles.lines}>
              {order.lines.map((l) => (
                <li key={l.sku} className={styles.lineItem}>
                  <div className={styles.lineItemInfo}>
                    <span className={styles.lineItemTitle}>{l.title}</span>
                    <span className={styles.lineItemMeta}>
                      {l.attributes.shade ? `${l.attributes.shade} · ` : ""}
                      {l.quantity} × {formatRwf(l.unitPriceRwf)}
                    </span>
                    {l.bundleSavingRwf > 0 ? (
                      <BundleNote amount={l.bundleSavingRwf} />
                    ) : null}
                  </div>
                  <strong className="tabular">
                    <Money amount={l.lineTotalRwf} />
                  </strong>
                </li>
              ))}
            </ul>
            <div className={styles.totalsBlock}>
              <div className={styles.row}>
                <span>{messages.checkout.products}</span>
                <Money amount={order.productsRwf} />
              </div>
              <div className={styles.row}>
                <span>{messages.checkout.delivery}</span>
                <Money amount={order.deliveryRwf} />
              </div>
              <div className={`${styles.row} ${styles.total}`}>
                <span>{messages.order.total}</span>
                <Money amount={order.totalRwf} />
              </div>
            </div>
          </aside>

          <section
            className={styles.supportCard}
            aria-labelledby="support-card-title"
          >
            <h2 id="support-card-title" className={styles.cardHeading}>
              Support
            </h2>
            <p className={styles.supportMeta}>
              BeautyBOX Kigali · {businessContact.hours}
            </p>
            <div className={styles.supportActions}>
              <a
                href={whatsappHref}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.supportBtn}
              >
                <MessageCircle size={17} aria-hidden="true" />
                <span>WhatsApp support</span>
              </a>
              <a href={telHref} className={styles.supportBtn}>
                <Phone size={17} aria-hidden="true" />
                <span>Call {businessContact.phone}</span>
              </a>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
