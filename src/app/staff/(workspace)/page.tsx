import Link from "next/link";
import { ArrowRight, Boxes, CheckCircle2, PackagePlus } from "lucide-react";
import { ActionDialog } from "@/components/staff/ActionDialog";
import { RefreshOverviewButton } from "@/components/staff/StaffClient";
import { Notice } from "@/components/ui/Notice";
import { formatKigaliDateTime, formatKigaliTime } from "@/messages";
import { now } from "@/modules/shared/clock";
import { formatRwf } from "@/modules/shared/money";
import { operatingContext, publicationBlocks } from "@/modules/settings/settings";
import { can } from "@/modules/staff/capabilities";
import { attentionCounts, counterLanes, promotionOverview, salesOverview, shelfLevels, type CounterTicket } from "@/modules/staff/overview";
import {
  LOW_STOCK_UNITS,
  PERIODS,
  PERIOD_LABEL,
  PREVIOUS_LABEL,
  SHELF_PAR_UNITS,
  formatAge,
  kpiTrend,
  parsePeriod,
  percentChange,
  type Period,
} from "@/modules/staff/overview-math";
import { staffPageAccess } from "@/server/staff-page";
import styles from "@/components/staff/Staff.module.css";

export const dynamic = "force-dynamic";

type SearchParams = Promise<Record<string, string | undefined>>;

type BlockMeta = { text: string; group: "settings" | "platform"; href?: string };

const BLOCK_META: Record<string, BlockMeta> = {
  CHECKOUT_DISABLED: { text: "Checkout is paused.", group: "settings", href: "/staff/settings#settings-selling" },
  CUSTOMER_MESSAGES_DISABLED: { text: "Order receipts are paused. Turn on Customer messages in Staff settings.", group: "settings", href: "/staff/settings#settings-selling" },
  TARIFF_NOT_APPROVED: { text: "Delivery tariff is not approved (demo values).", group: "settings", href: "/staff/settings#settings-tariff" },
  ORIGIN_NOT_APPROVED: { text: "Dispatch pin is not approved (synthetic pin).", group: "settings", href: "/staff/settings#settings-dispatch" },
  ORIGIN_INACTIVE: { text: "Dispatch location is inactive.", group: "settings", href: "/staff/settings#settings-dispatch" },
  POLICIES_NOT_APPROVED: { text: "Delivery, returns, terms and privacy policies are drafts.", group: "settings", href: "/staff/settings#settings-policies" },
  SUPPORT_CONTACT_MISSING: { text: "Support contact is not set.", group: "settings", href: "/staff/settings#settings-policies" },
  DELIVERY_PROMISE_MISSING: { text: "Delivery window promise is not set.", group: "settings", href: "/staff/settings#settings-policies" },
  LIVE_PAYMENTS_DISABLED: { text: "Live payments are off.", group: "settings", href: "/staff/settings#settings-selling" },
  SETTINGS_NOT_VERIFIED: { text: "Operating settings are demo values.", group: "platform" },
  PAYMENT_ADAPTER_NOT_LIVE: { text: "Payments use the simulator, not pawaPay.", group: "platform" },
  ROUTING_ADAPTER_NOT_LIVE: { text: "Delivery distances use the simulator, not live routing.", group: "platform" },
  EMAIL_ADAPTER_NOT_LIVE: { text: "Order e-mails are not sent (EMAIL_PROVIDER is not resend).", group: "platform" },
};
const CHECK_COUNT = Object.keys(BLOCK_META).length;
// Switches staff turned off themselves stay in plain view: they stop orders or receipts today.
const SWITCHED_OFF = new Set(["CHECKOUT_DISABLED", "CUSTOMER_MESSAGES_DISABLED"]);

const LANES = {
  PAID: { title: "Paid, to prepare", href: "/staff/orders?state=PAID", more: "to prepare", empty: "No paid orders waiting." },
  PREPARING: { title: "Preparing", href: "/staff/orders?state=PREPARING", more: "preparing", empty: "Nothing being prepared." },
  DISPATCHED: { title: "With rider", href: "/staff/orders?state=DISPATCHED", more: "on the road", empty: "No orders on the road." },
  DELIVERED: { title: "Delivered today", href: "/staff/orders?state=DELIVERED", more: "delivered today", empty: "No deliveries yet today." },
} as const;

const PERIOD_PHRASE: Record<Period, string> = { today: "today", "7d": "over the last 7 days", "30d": "over the last 30 days" };
const VS_LABEL: Record<Period, string> = { today: "vs yesterday", "7d": "vs previous 7 days", "30d": "vs previous 30 days" };
const kigaliDay = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Kigali", weekday: "long", day: "numeric", month: "long" });

const paidAgo = (minutes: number) => (minutes < 1 ? "Paid just now" : `Paid ${formatAge(minutes)} ago`);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// The production CSP blocks inline styles (DR-039), so sizes are native <progress> values or
// stepped CSS classes. No SVG either: when React streams a large page in pieces, a piece that
// starts inside an <svg> is wrapped in <svg style="display:none">, which that CSP rejects.
function Bar({ percent, className }: { percent: number; className?: string }) {
  return <progress className={`${styles.bar} ${className ?? ""}`} value={Math.max(0, Math.min(100, Math.round(percent)))} max={100} aria-hidden="true" />;
}

/** 0–`steps` for a stepped height class. */
const level = (value: number, max: number, steps: number) => (max <= 0 || value <= 0 ? 0 : Math.max(1, Math.round((value / max) * steps)));

function Sparkline({ values }: { values: number[] }) {
  const max = Math.max(0, ...values);
  return (
    <span className={styles.spark} aria-hidden="true">
      {values.map((v, i) => (
        <span key={i} className={styles[`step${level(v, max, 8)}`]} />
      ))}
    </span>
  );
}

function Change({
  current,
  previous,
  period,
  previousFormatted,
}: {
  current: number;
  previous: number;
  period: Period;
  previousFormatted?: string;
}) {
  const trend = kpiTrend(current, previous, VS_LABEL[period], previousFormatted);
  return <span className={`${styles.change} ${trend.kind === "up" ? styles.changeUp : ""}`}>{trend.text}</span>;
}

function ticketChip(lane: keyof typeof LANES, t: CounterTicket) {
  if (lane === "PAID") return t.flagged ? { text: `Waiting ${formatAge(t.waitingMinutes)}`, hot: true } : { text: paidAgo(t.waitingMinutes), hot: false };
  if (lane === "DISPATCHED" && t.collectedAt) return { text: `Left ${formatKigaliTime(t.collectedAt)}`, hot: false };
  if (lane === "DELIVERED" && t.deliveredAt) return { text: `Delivered ${formatKigaliTime(t.deliveredAt)}`, hot: false, done: true };
  return { text: paidAgo(t.waitingMinutes), hot: false };
}

// Staff overview: operational queues, orders on the counter, shelf stock, release checks,
// promotions and sales performance. Finance figures show only to roles with payments.read;
// stock shows only to roles that manage it.
export default async function StaffOverviewPage({ searchParams }: { searchParams: SearchParams }) {
  const access = await staffPageAccess("orders.read");
  if (access.kind === "NONE") return null;
  if (access.kind === "FORBIDDEN") return <Notice tone="warning" title="Your role does not include orders." />;
  const sp = await searchParams;
  const period = parsePeriod(sp.period);
  const lowOnly = sp.shelf === "low";
  const role = access.staff.role;
  const finance = can(role, "payments.read");
  const showShelf = can(role, "stock.import") || can(role, "stock.adjust");
  const showPromotions = can(role, "catalog.read");
  const canFulfill = can(role, "fulfillment.write");
  const at = now();

  const [sales, lanes, attention, shelf, promos, ctx] = await Promise.all([
    salesOverview(period, at),
    counterLanes(at),
    attentionCounts(finance, at),
    showShelf ? shelfLevels({ lowOnly }) : null,
    showPromotions ? promotionOverview(at) : null,
    operatingContext(),
  ]);

  const blocks = publicationBlocks(ctx);
  const passed = CHECK_COUNT - blocks.length;
  const switchedOff = blocks.filter((b) => SWITCHED_OFF.has(b));
  const remaining = blocks.filter((b) => !SWITCHED_OFF.has(b));
  const settingsBlockers = remaining.filter((b) => (BLOCK_META[b]?.group ?? "settings") === "settings");
  const platformBlockers = remaining.filter((b) => BLOCK_META[b]?.group === "platform");

  const href = (next: { period?: Period; shelf?: "low" | null }) => {
    const p = next.period ?? period;
    const s = next.shelf === undefined ? (lowOnly ? "low" : null) : next.shelf;
    const q = new URLSearchParams();
    if (p !== "7d") q.set("period", p);
    if (s) q.set("shelf", s);
    const qs = q.toString();
    return qs ? `/staff?${qs}` : "/staff";
  };

  // Non-duplicate header shortcuts: creation/import actions not represented directly in sidebar labels.
  const headerActions = [
    { href: "/staff/catalog/new", label: "Add product", icon: PackagePlus, allowed: can(role, "catalog.write") },
    { href: "/staff/stock/import", label: "Import stock", icon: Boxes, allowed: can(role, "stock.import") },
  ].filter((item) => item.allowed);

  const { current, previous } = sales;
  const aov = current.orders ? Math.round(current.revenueRwf / current.orders) : 0;
  const aovPrev = previous.orders ? Math.round(previous.revenueRwf / previous.orders) : 0;
  const perOrder = current.orders ? current.units / current.orders : 0;
  const perOrderPrev = previous.orders ? previous.units / previous.orders : 0;
  const kpis = finance
    ? [
        {
          label: "Sales, before refunds",
          value: formatRwf(current.revenueRwf),
          cur: current.revenueRwf,
          prev: previous.revenueRwf,
          prevFormatted: formatRwf(previous.revenueRwf),
          series: sales.series.revenueRwf,
        },
        { label: "Paid orders", value: String(current.orders), cur: current.orders, prev: previous.orders, series: sales.series.orders },
        {
          label: "Average order value",
          value: formatRwf(aov),
          cur: aov,
          prev: aovPrev,
          prevFormatted: formatRwf(aovPrev),
          series: sales.series.revenueRwf.map((r, i) => (sales.series.orders[i] ? r / sales.series.orders[i]! : 0)),
        },
        { label: "Units sold", value: String(current.units), cur: current.units, prev: previous.units, series: sales.series.units },
      ]
    : [
        { label: "Paid orders", value: String(current.orders), cur: current.orders, prev: previous.orders, series: sales.series.orders },
        { label: "Units sold", value: String(current.units), cur: current.units, prev: previous.units, series: sales.series.units },
        {
          label: "Items per order",
          value: perOrder.toFixed(1),
          cur: perOrder,
          prev: perOrderPrev,
          prevFormatted: perOrderPrev.toFixed(1),
          series: sales.series.units.map((u, i) => (sales.series.orders[i] ? u / sales.series.orders[i]! : 0)),
        },
      ];

  const paidOverdueNote =
    attention.paidOverdueDemo > 0
      ? attention.paidOverdueDemo === attention.paidOverdue
        ? "All demo orders"
        : `Includes ${plural(attention.paidOverdueDemo, "demo order")}`
      : null;

  const queues = [
    { label: "Paid orders waiting over 30 min", count: attention.paidOverdue, href: "/staff/orders?state=PAID", note: paidOverdueNote },
    { label: "Cancellation requests to decide", count: attention.cancelRequests, href: "/staff/orders?attention=cancellation", note: null },
    { label: "Orders on hold", count: attention.onHold, href: "/staff/orders?state=ON_HOLD", note: null },
    // Named only while a request waits, so that nothing about returns shows before they are switched on (DR-203).
    ...(attention.returnRequests > 0 && can(role, "orders.readContact")
      ? [{ label: "Return requests to answer", count: attention.returnRequests, href: "/staff/returns", note: null }]
      : []),
    ...(finance
      ? [
          { label: "Payments still being checked", count: attention.unresolved, href: "/staff/finance", note: null },
          { label: "Payment exceptions", count: attention.flagged, href: "/staff/finance", note: null },
          { label: "Open refund cases", count: attention.openCases, href: "/staff/finance", note: null },
          ...(attention.directRefunds > 0 ? [{ label: "Refunds BeautyBOX pays directly", count: attention.directRefunds, href: "/staff/finance", note: null }] : []),
        ]
      : []),
    { label: "Customer messages not confirmed sent", count: attention.smsProblems, href: "/staff/orders", note: "Review order notifications" },
  ];
  const waiting = queues.filter((q) => q.count > 0);
  const quiet = queues.filter((q) => q.count === 0).map((q) => q.label.toLowerCase());

  const toPrepare = lanes[0]!.count;
  const counterDemoTotal = lanes.reduce((n, l) => n + l.demoCount, 0);
  const lead =
    current.orders === 0
      ? `No paid orders ${PERIOD_PHRASE[period]}.`
      : (() => {
          const change = percentChange(finance ? current.revenueRwf : current.orders, finance ? previous.revenueRwf : previous.orders);
          const trend = change === null ? "" : `, ${change >= 0 ? "up" : "down"} ${Math.abs(change)}% on ${PREVIOUS_LABEL[period]}`;
          return finance ? `Sales are ${formatRwf(current.revenueRwf)} ${PERIOD_PHRASE[period]}${trend}.` : `${plural(current.orders, "paid order")} ${PERIOD_PHRASE[period]}${trend}.`;
        })();
  const tail =
    toPrepare > 0
      ? ` ${plural(toPrepare, "paid order is", "paid orders are")} waiting to be prepared.`
      : waiting.length > 0
        ? ` ${plural(waiting.length, "queue needs", "queues need")} attention.`
        : " Nothing is waiting.";

  const maxUnits = Math.max(1, ...sales.products.map((p) => p.units));
  const totalUnits = sales.categories.reduce((n, c) => n + c.units, 0);
  const topCategories = sales.categories.slice(0, 5);
  const otherUnits = sales.categories.slice(5).reduce((n, c) => n + c.units, 0);
  const categoryRows = [...topCategories, ...(otherUnits ? [{ name: "Other", units: otherUnits }] : [])].map((c) => ({ ...c, share: totalUnits ? Math.round((c.units / totalUnits) * 100) : 0 }));
  const maxShare = Math.max(1, ...categoryRows.map((c) => c.share));
  const brandUnits = sales.brands.reduce((n, b) => n + b.units, 0);

  return (
    <div className={styles.dashboard}>
      <header className={styles.dashboardHeader}>
        <div className={styles.dashboardIntro}>
          <h1 className={styles.dashboardTitle}>Overview</h1>
          <p className={styles.dashboardMeta}>
            {kigaliDay.format(at)} · Signed in as {access.staff.displayName}
          </p>
          <p className={styles.dashboardSummary}>
            {lead}
            {tail}
          </p>
        </div>
        <div className={styles.dashboardTools}>
          <RefreshOverviewButton updatedLabel={formatKigaliTime(at)} />
          {headerActions.length > 0 ? (
            <div className={styles.headerActions}>
              {headerActions.map(({ href: to, label, icon: Icon }) => (
                <Link key={to} href={to} className={styles.headerAction}>
                  <Icon size={16} aria-hidden="true" />
                  {label}
                </Link>
              ))}
            </div>
          ) : null}
        </div>
      </header>

      <section className={styles.dashboardSection} aria-labelledby="attention-heading">
        <div className={styles.dashboardSectionHeader}>
          <div>
            <h2 id="attention-heading">Needs attention</h2>
            <p>{waiting.length ? `${waiting.length} of ${queues.length} queues have work waiting` : `Checked ${queues.length} queues`}</p>
          </div>
        </div>
        {waiting.length === 0 ? (
          <>
            <p className={styles.allClear}>
              <CheckCircle2 size={20} aria-hidden="true" />
              All clear. Nothing waiting in your queues.
            </p>
            <p className={styles.quietQueues}>Checked: {quiet.join(", ")}.</p>
          </>
        ) : (
          <>
            <div className={styles.attentionGrid}>
              {waiting.map((q) => (
                <Link key={q.label} href={q.href} className={styles.attentionItem}>
                  <span className={styles.attentionLabel}>
                    <span>{q.label}</span>
                    {q.note ? <span className={styles.attentionNote}>{q.note}</span> : null}
                  </span>
                  <span className={styles.attentionCount}>
                    <strong>{q.count}</strong>
                    <ArrowRight size={18} aria-hidden="true" />
                  </span>
                </Link>
              ))}
            </div>
            {quiet.length > 0 ? <p className={styles.quietQueues}>Nothing waiting: {quiet.join(", ")}.</p> : null}
          </>
        )}
      </section>

      <section className={styles.dashboardSection} aria-labelledby="counter-heading">
        <div className={styles.dashboardSectionHeader}>
          <div>
            <h2 id="counter-heading">The counter</h2>
            <p>
              Orders in progress, oldest first, and today&apos;s deliveries
              {counterDemoTotal > 0 ? ` · Includes ${plural(counterDemoTotal, "demo order")} (marked Demo).` : ""}
            </p>
          </div>
          <Link href="/staff/orders" className={styles.panelLink}>
            View all orders <ArrowRight size={16} aria-hidden="true" />
          </Link>
        </div>
        <div className={styles.counter}>
          {lanes.map((lane) => {
            const meta = LANES[lane.key];
            const rest = lane.count - lane.tickets.length;
            return (
              <div key={lane.key} className={styles.lane}>
                <Link href={meta.href} className={styles.laneHeader} aria-label={`${meta.title}: ${lane.count}`}>
                  <h3>{meta.title}</h3>
                  <span className={`${styles.laneCount} ${lane.count > 0 ? styles[`laneCount${lane.key}`] : ""}`}>{lane.count}</span>
                </Link>
                {lane.tickets.length === 0 ? <p className={styles.laneEmpty}>{meta.empty}</p> : null}
                {lane.tickets.length > 0 ? (
                  <ul className={styles.ticketList}>
                    {lane.tickets.map((t) => {
                      const chip = ticketChip(lane.key, t);
                      return (
                        <li key={t.id} className={styles.ticket}>
                          <div className={styles.ticketTop}>
                            <Link
                              href={`/staff/orders/${t.id}`}
                              className={styles.ticketRefLink}
                              aria-label={`Order ${t.reference}, ${chip.text}, ${t.items}, ${formatRwf(t.totalRwf)}`}
                            >
                              {t.reference}
                            </Link>
                            <span className={`${styles.ticketChip} ${chip.hot ? styles.ticketHot : ""} ${"done" in chip ? styles.ticketDone : ""}`}>{chip.text}</span>
                          </div>
                          <p className={styles.ticketItems}>{t.items}</p>
                          <div className={styles.ticketFoot}>
                            <span>
                              {plural(t.itemCount, "item")}
                              {t.isDemo ? " · Demo" : ""}
                            </span>
                            <strong>{formatRwf(t.totalRwf)}</strong>
                          </div>
                          {lane.key === "PAID" && canFulfill ? (
                            <div className={styles.ticketActions}>
                              <ActionDialog
                                triggerLabel="Start preparation"
                                triggerVariant="secondary"
                                triggerClassName={styles.ticketActionBtn}
                                triggerAriaLabel={`Start preparation for ${t.reference}`}
                                title={`Start preparation · ${t.reference}`}
                                summary={[`Order ${t.reference} · ${formatRwf(t.totalRwf)}`, "Payment and stock allocation are checked again before moving to preparation."]}
                                endpoint={`/api/v1/staff/orders/${t.id}/commands`}
                                staticBody={{ action: "START_PREPARATION", expectedVersion: t.version }}
                                fields={[{ name: "reason", label: "Reason", kind: "textarea", defaultValue: "Picked and packed", help: "Recorded in the order history." }]}
                                confirmLabel="Start preparation"
                              />
                            </div>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
                {rest > 0 ? (
                  <Link href={meta.href} className={styles.laneMore}>
                    + {rest} more {meta.more}
                  </Link>
                ) : null}
              </div>
            );
          })}
        </div>
      </section>

      <div className={styles.dashboardRow}>
        {shelf ? (
          <section className={`${styles.dashboardPanel} ${styles.shelfPanel}`} aria-labelledby="shelf-heading">
            <div className={styles.dashboardSectionHeader}>
              <div>
                <h2 id="shelf-heading">The shelf</h2>
                <p>
                  Staged release: coral means {LOW_STOCK_UNITS} or fewer available ({plural(shelf.lowCount, "variant")}). Lowest stock first.
                </p>
              </div>
              <nav className={styles.segmented} aria-label="Shelf filter">
                <Link href={href({ shelf: null })} scroll={false} aria-current={!lowOnly ? "page" : undefined}>
                  All
                </Link>
                <Link href={href({ shelf: "low" })} scroll={false} aria-current={lowOnly ? "page" : undefined}>
                  {LOW_STOCK_UNITS} or fewer ({shelf.lowCount})
                </Link>
              </nav>
            </div>
            {shelf.items.length > 0 ? (
              <ul className={styles.shelf}>
                {shelf.items.map((item) => {
                  const fill = level(Math.min(item.available, SHELF_PAR_UNITS), SHELF_PAR_UNITS, 10);
                  return (
                    <li key={item.variantId}>
                      <Link href={`/staff/stock?sku=${encodeURIComponent(item.sku)}`} className={styles.bottle}>
                        <span className={styles.bottleShape} aria-hidden="true">
                          <span className={styles.bottleCap} />
                          <span className={styles.bottleGlass}>
                            <span className={`${styles.bottleLevel} ${styles[`fill${fill}`]} ${item.low ? styles.bottleLow : ""}`} />
                          </span>
                        </span>
                        <strong className={item.low ? styles.bottleLowText : undefined} aria-hidden="true">
                          {item.available === 0 ? "Out" : item.available}
                        </strong>
                        <span className={styles.bottleName}>{item.product}</span>
                        {item.shade ? <span className={styles.bottleShade}>{item.shade}</span> : null}
                        <span className="visually-hidden">
                          {item.available === 0 ? "Out of stock" : `${item.available} available`}
                        </span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className={styles.emptyPanel}>{shelf.total === 0 ? "No published products with stock records yet." : `Nothing at ${LOW_STOCK_UNITS} units or fewer.`}</p>
            )}
            <div className={styles.panelFoot}>
              <span>
                {shelf.shownTotal > shelf.items.length ? `Showing ${shelf.items.length} of ${shelf.shownTotal} · ` : ""}
                Bottles fill against {SHELF_PAR_UNITS} units.
              </span>
              <Link href="/staff/stock" className={styles.panelLink}>
                View all stock <ArrowRight size={16} aria-hidden="true" />
              </Link>
            </div>
          </section>
        ) : null}

        <div className={styles.dashboardColumn}>
          <section className={styles.dashboardPanel} aria-labelledby="checkout-heading">
            <div className={styles.dashboardSectionHeader}>
              <div>
                <h2 id="checkout-heading">Checkout checks</h2>
                <p>{blocks.length === 0 ? "Public paid checkout gates are clear" : "Automated checks before public paid checkout opens"}</p>
              </div>
              {can(role, "settings.read") ? (
                <Link href="/staff/settings" className={styles.panelLink}>
                  Open settings <ArrowRight size={16} aria-hidden="true" />
                </Link>
              ) : null}
            </div>
            <div className={`${styles.checkSummary} ${blocks.length === 0 ? styles.checkSummaryDone : ""}`}>
              <strong>{blocks.length === 0 ? `All ${CHECK_COUNT} checks pass` : `${blocks.length} of ${CHECK_COUNT} checks still block public paid checkout`}</strong>
              <progress className={`${styles.bar} ${styles.checkBar}`} value={passed} max={CHECK_COUNT} aria-hidden="true" />
              <span>
                {passed} of {CHECK_COUNT} passed
              </span>
            </div>
            {switchedOff.map((b) => (
              <Notice key={b} tone="warning" title={BLOCK_META[b]?.text ?? b} />
            ))}
            {remaining.length > 0 ? (
              <details className={styles.checkDetails}>
                <summary>Show {switchedOff.length > 0 ? "the other checks" : "what is left"} ({remaining.length})</summary>
                <div className={styles.checkGroups}>
                  {settingsBlockers.length > 0 ? (
                    <div className={styles.checkGroup}>
                      <h3>Staff settings</h3>
                      <ul>
                        {settingsBlockers.map((b) => {
                          const meta = BLOCK_META[b];
                          return (
                            <li key={b}>
                              {meta?.href && can(role, "settings.read") ? <Link href={meta.href}>{meta.text}</Link> : (meta?.text ?? b)}
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  ) : null}
                  {platformBlockers.length > 0 ? (
                    <div className={styles.checkGroup}>
                      <h3>Platform / deployment</h3>
                      <ul>
                        {platformBlockers.map((b) => (
                          <li key={b}>{BLOCK_META[b]?.text ?? b}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </div>
              </details>
            ) : null}
          </section>

          {promos ? (
            <section className={styles.dashboardPanel} aria-labelledby="offers-heading">
              <div className={styles.dashboardSectionHeader}>
                <div>
                  <h2 id="offers-heading">Offers and bundles</h2>
                  <p>Live now or starting within 7 days</p>
                </div>
                <div className={styles.panelLinks}>
                  <Link href="/staff/offers" className={styles.panelLink}>
                    Manage offers <ArrowRight size={16} aria-hidden="true" />
                  </Link>
                  <Link href="/staff/bundles" className={styles.panelLink}>
                    Manage bundles <ArrowRight size={16} aria-hidden="true" />
                  </Link>
                </div>
              </div>
              {promos.items.length > 0 ? (
                <>
                  <ul className={styles.rowList}>
                    {promos.items.map((p) => (
                      <li key={`${p.kind}-${p.name}-${p.startsAt.toISOString()}`}>
                        <Link
                          href={p.kind === "Bundle" ? "/staff/bundles" : `/staff/offers?campaign=${encodeURIComponent(p.name)}`}
                          className={styles.promoLink}
                        >
                          <span className={styles.promoText}>
                            <strong>{p.name}</strong>
                            <span>
                              {p.kind} · {p.detail}
                            </span>
                            <span>{p.live ? (p.endsAt ? `Ends ${formatKigaliDateTime(p.endsAt)}` : "No end date") : `Starts ${formatKigaliDateTime(p.startsAt)}`}</span>
                          </span>
                          <span className={styles.promoBadges}>
                            {p.maxPercentOff >= 50 ? <span className={`${styles.statusPill} ${styles.statusPillWarn}`}>Check {p.maxPercentOff}%</span> : null}
                            <span className={`${styles.statusPill} ${p.live ? styles.statusLive : ""}`}>{p.live ? "Live" : "Scheduled"}</span>
                          </span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                  {promos.total > promos.items.length ? (
                    <div className={styles.panelFoot}>
                      <span>
                        Showing {promos.items.length} of {promos.total}
                      </span>
                    </div>
                  ) : null}
                </>
              ) : (
                <p className={styles.emptyPanel}>No live or scheduled offers.</p>
              )}
            </section>
          ) : null}
        </div>
      </div>

      <section className={styles.dashboardSection} aria-labelledby="sales-heading">
        <div className={styles.dashboardSectionHeader}>
          <div>
            <h2 id="sales-heading">Sales summary</h2>
            <p>Confirmed payments {PERIOD_PHRASE[period]}, Kigali time</p>
          </div>
          <nav className={styles.periodSwitch} aria-label="Period">
            {PERIODS.map((p) => (
              <Link key={p} href={href({ period: p })} scroll={false} aria-current={p === period ? "page" : undefined} className={styles.periodLink}>
                {PERIOD_LABEL[p]}
              </Link>
            ))}
          </nav>
        </div>

        <div className={styles.kpiGrid}>
          {kpis.map((k, i) => (
            <div key={k.label} className={`${styles.kpi} ${i === 0 ? styles.kpiLead : ""}`}>
              <span className={styles.kpiLabel}>{k.label}</span>
              <strong className={styles.kpiValue}>{k.value}</strong>
              <span className={styles.kpiFoot}>
                <Change current={k.cur} previous={k.prev} period={period} previousFormatted={"prevFormatted" in k ? k.prevFormatted : undefined} />
                <Sparkline values={k.series} />
              </span>
            </div>
          ))}
        </div>

        {current.orders === 0 ? (
          <section className={styles.dashboardPanel} aria-labelledby="breakdown-empty-heading">
            <div className={styles.dashboardSectionHeader}>
              <div>
                <h3 id="breakdown-empty-heading">Sales breakdown</h3>
                <p>Products, categories, and brands · {PERIOD_LABEL[period].toLowerCase()}</p>
              </div>
              {period !== "30d" ? (
                <Link href={href({ period: "30d" })} scroll={false} className={styles.panelLink}>
                  View Last 30 days <ArrowRight size={16} aria-hidden="true" />
                </Link>
              ) : null}
            </div>
            <p className={styles.emptyPanel}>Best sellers, category shares, and brand results appear after the first paid orders in this period.</p>
          </section>
        ) : (
          <>
            <div className={styles.dashboardRow}>
              <section className={styles.dashboardPanel} aria-labelledby="best-heading">
                <div className={styles.dashboardSectionHeader}>
                  <div>
                    <h3 id="best-heading">Best sellers</h3>
                    <p>
                      {PERIOD_LABEL[period]} · by units sold{finance ? ", with product sales" : ""}
                    </p>
                  </div>
                </div>
                <ol className={styles.rowList}>
                  {sales.products.slice(0, 5).map((p, i) => (
                    <li key={p.productId} className={styles.rankRow}>
                      <span className={styles.rankTop}>
                        <span>
                          <strong>
                            {i + 1}. {p.title}
                          </strong>
                          <span>
                            {p.brand} · {p.category} · {p.units} sold
                          </span>
                        </span>
                        <strong>{finance ? formatRwf(p.revenueRwf) : plural(p.units, "unit")}</strong>
                      </span>
                      <Bar percent={(p.units / maxUnits) * 100} />
                    </li>
                  ))}
                </ol>
              </section>

              <section className={styles.dashboardPanel} aria-labelledby="category-heading">
                <div className={styles.dashboardSectionHeader}>
                  <div>
                    <h3 id="category-heading">Sales by category</h3>
                    <p>Share of units sold · {PERIOD_LABEL[period].toLowerCase()}</p>
                  </div>
                </div>
                <ul className={styles.categoryList}>
                  {categoryRows.map((c, i) => (
                    <li key={c.name}>
                      <span>{c.name}</span>
                      <Bar percent={(c.share / maxShare) * 100} className={`${styles.categoryBar} ${styles[`categoryTone${Math.min(i, 5)}`]}`} />
                      <span className={styles.categoryShare}>
                        {c.share}%<span className="visually-hidden"> ({plural(c.units, "unit")})</span>
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            </div>

            <section className={styles.dashboardPanel} aria-labelledby="brand-heading">
              <div className={styles.dashboardSectionHeader}>
                <div>
                  <h3 id="brand-heading">Brand performance</h3>
                  <p>
                    {finance ? "Product sales" : "Units sold"} by brand · {PERIOD_LABEL[period].toLowerCase()}
                  </p>
                </div>
                {can(role, "catalog.read") ? (
                  <Link href="/staff/catalog" className={styles.panelLink}>
                    Open catalog <ArrowRight size={16} aria-hidden="true" />
                  </Link>
                ) : null}
              </div>
              <ul className={styles.brandGrid}>
                {sales.brands.slice(0, 4).map((b) => (
                  <li key={b.brand} className={styles.brandCard}>
                    <span className={styles.brandTop}>
                      <span>
                        <strong>{b.brand}</strong>
                        <span>{brandUnits ? Math.round((b.units / brandUnits) * 100) : 0}% of units sold</span>
                      </span>
                      <Change
                        current={finance ? b.revenueRwf : b.units}
                        previous={finance ? b.previousRevenueRwf : b.previousUnits}
                        period={period}
                        previousFormatted={finance ? formatRwf(b.previousRevenueRwf) : undefined}
                      />
                    </span>
                    <strong className={styles.brandValue}>{finance ? formatRwf(b.revenueRwf) : plural(b.units, "unit")}</strong>
                  </li>
                ))}
              </ul>
            </section>
          </>
        )}
      </section>

      <footer className={styles.dashboardFooter}>
        <span>
          {PERIOD_LABEL[period]}, Kigali time. Sales count confirmed payments, before refunds, and leave out cancelled orders.
          {finance ? " Sales include delivery fees; product and brand sales do not." : ""}
          {sales.demoOrders > 0 ? ` Includes ${plural(sales.demoOrders, "demo order")}.` : ""}
        </span>
      </footer>
    </div>
  );
}
