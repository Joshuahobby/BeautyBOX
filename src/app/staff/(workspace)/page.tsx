import Link from "next/link";
import { ArrowRight, Boxes, CheckCircle2, ClipboardList, PackagePlus, Tag, WalletCards } from "lucide-react";
import { Notice } from "@/components/ui/Notice";
import { formatKigaliDateTime, formatKigaliTime } from "@/messages";
import { now } from "@/modules/shared/clock";
import { formatRwf } from "@/modules/shared/money";
import { operatingContext, publicationBlocks } from "@/modules/settings/settings";
import { can } from "@/modules/staff/capabilities";
import { attentionCounts, counterLanes, promotions, salesOverview, shelfLevels, type CounterTicket } from "@/modules/staff/overview";
import {
  LOW_STOCK_UNITS,
  PERIODS,
  PERIOD_LABEL,
  PREVIOUS_LABEL,
  formatAge,
  parsePeriod,
  percentChange,
  type Period,
} from "@/modules/staff/overview-math";
import { staffPageAccess } from "@/server/staff-page";
import styles from "@/components/staff/Staff.module.css";

export const dynamic = "force-dynamic";

type SearchParams = Promise<Record<string, string | undefined>>;

const BLOCK_TEXT: Record<string, string> = {
  CHECKOUT_DISABLED: "Checkout is paused.",
  TARIFF_NOT_APPROVED: "Delivery tariff is not approved (demo values).",
  ORIGIN_NOT_APPROVED: "Dispatch pin is not approved (synthetic pin).",
  ORIGIN_INACTIVE: "Dispatch location is inactive.",
  SETTINGS_NOT_VERIFIED: "Operating settings are demo values.",
  POLICIES_NOT_APPROVED: "Delivery, returns, terms and privacy policies are drafts.",
  SUPPORT_CONTACT_MISSING: "Support contact is not set.",
  DELIVERY_PROMISE_MISSING: "Delivery window promise is not set.",
  LIVE_PAYMENTS_DISABLED: "Live payments are off.",
  PAYMENT_ADAPTER_NOT_LIVE: "Payments use the simulator, not pawaPay.",
  ROUTING_ADAPTER_NOT_LIVE: "Delivery distances use the simulator, not live routing.",
  CUSTOMER_MESSAGES_DISABLED: "Order receipts are paused. Turn on Customer messages in Staff settings.",
  EMAIL_ADAPTER_NOT_LIVE: "Order e-mails are not sent (EMAIL_PROVIDER is not resend).",
};
const CHECK_COUNT = Object.keys(BLOCK_TEXT).length;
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
const BOTTLE_SCALE = 10;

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
  // Nothing recorded yet: no bars, rather than a flat line that reads as a trend.
  if (values.every((v) => v === 0)) return null;
  const max = Math.max(...values);
  return (
    <span className={styles.spark} aria-hidden="true">
      {values.map((v, i) => (
        <span key={i} className={styles[`step${level(v, max, 8)}`]} />
      ))}
    </span>
  );
}

function Change({ current, previous, period }: { current: number; previous: number; period: Period }) {
  const change = percentChange(current, previous);
  if (change === null) return <span className={styles.change}>No earlier figures</span>;
  return (
    <span className={`${styles.change} ${change >= 0 ? styles.changeUp : ""}`}>
      {change >= 0 ? "+" : "−"}
      {Math.abs(change)}% {VS_LABEL[period]}
    </span>
  );
}

function ticketChip(lane: keyof typeof LANES, t: CounterTicket) {
  if (lane === "PAID") return t.flagged ? { text: `Waiting ${formatAge(t.waitingMinutes)}`, hot: true } : { text: paidAgo(t.waitingMinutes), hot: false };
  if (lane === "DISPATCHED" && t.collectedAt) return { text: `Left ${formatKigaliTime(t.collectedAt)}`, hot: false };
  if (lane === "DELIVERED" && t.deliveredAt) return { text: `Delivered ${formatKigaliTime(t.deliveredAt)}`, hot: false, done: true };
  return { text: paidAgo(t.waitingMinutes), hot: false };
}

// Staff overview: this period's sales, the queues that need a decision, orders on the
// counter, the shelf and the checks that keep public paid checkout closed. Finance figures
// are shown only to roles with payments.read; stock only to roles that manage it.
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
  const at = now();

  const [sales, lanes, attention, shelf, promos, ctx] = await Promise.all([
    salesOverview(period, at),
    counterLanes(at),
    attentionCounts(finance),
    showShelf ? shelfLevels({ lowOnly }) : null,
    showPromotions ? promotions(at) : null,
    operatingContext(),
  ]);
  const blocks = publicationBlocks(ctx);
  const passed = CHECK_COUNT - blocks.length;
  const switchedOff = blocks.filter((b) => SWITCHED_OFF.has(b));
  const remaining = blocks.filter((b) => !SWITCHED_OFF.has(b));
  const href = (next: { period?: Period; shelf?: "low" | null }) => {
    const p = next.period ?? period;
    const s = next.shelf === undefined ? (lowOnly ? "low" : null) : next.shelf;
    const q = new URLSearchParams();
    if (p !== "7d") q.set("period", p);
    if (s) q.set("shelf", s);
    const qs = q.toString();
    return qs ? `/staff?${qs}` : "/staff";
  };

  const shortcuts = [
    { href: "/staff/orders", label: "View orders", icon: ClipboardList, allowed: true },
    { href: "/staff/catalog/new", label: "Add product", icon: PackagePlus, allowed: can(role, "catalog.write") },
    { href: "/staff/stock/import", label: "Import stock", icon: Boxes, allowed: can(role, "stock.import") },
    { href: "/staff/offers", label: "Manage offers", icon: Tag, allowed: showPromotions },
    { href: "/staff/finance", label: "Payments & refunds", icon: WalletCards, allowed: finance },
  ].filter((item) => item.allowed);

  const { current, previous } = sales;
  const aov = current.orders ? Math.round(current.revenueRwf / current.orders) : 0;
  const aovPrev = previous.orders ? Math.round(previous.revenueRwf / previous.orders) : 0;
  const perOrder = current.orders ? current.units / current.orders : 0;
  const perOrderPrev = previous.orders ? previous.units / previous.orders : 0;
  const kpis = finance
    ? [
        { label: "Sales, before refunds", value: formatRwf(current.revenueRwf), cur: current.revenueRwf, prev: previous.revenueRwf, series: sales.series.revenueRwf },
        { label: "Paid orders", value: String(current.orders), cur: current.orders, prev: previous.orders, series: sales.series.orders },
        { label: "Average order value", value: formatRwf(aov), cur: aov, prev: aovPrev, series: sales.series.revenueRwf.map((r, i) => (sales.series.orders[i] ? r / sales.series.orders[i]! : 0)) },
        { label: "Units sold", value: String(current.units), cur: current.units, prev: previous.units, series: sales.series.units },
      ]
    : [
        { label: "Paid orders", value: String(current.orders), cur: current.orders, prev: previous.orders, series: sales.series.orders },
        { label: "Units sold", value: String(current.units), cur: current.units, prev: previous.units, series: sales.series.units },
        { label: "Items per order", value: perOrder.toFixed(1), cur: perOrder, prev: perOrderPrev, series: sales.series.units.map((u, i) => (sales.series.orders[i] ? u / sales.series.orders[i]! : 0)) },
      ];

  const queues = [
    { label: "Cancellation requests to decide", count: attention.cancelRequests, href: "/staff/orders?attention=cancellation" },
    { label: "Orders on hold", count: attention.onHold, href: "/staff/orders?state=ON_HOLD" },
    ...(finance
      ? [
          { label: "Payments still being checked", count: attention.unresolved, href: "/staff/finance" },
          { label: "Payment exceptions", count: attention.flagged, href: "/staff/finance" },
          { label: "Open refund cases", count: attention.openCases, href: "/staff/finance" },
        ]
      : []),
    { label: "Customer messages not confirmed sent", count: attention.smsProblems, href: null },
  ];
  const waiting = queues.filter((q) => q.count > 0);
  const quiet = queues.filter((q) => q.count === 0).map((q) => q.label.toLowerCase());

  const toPrepare = lanes[0]!.count;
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
          <div className={styles.dashboardEyebrow}>
            <h1>Overview</h1>
            <span aria-hidden="true">·</span>
            <span>{kigaliDay.format(at)}</span>
          </div>
          <p className={styles.dashboardWelcome}>Welcome, {access.staff.displayName}</p>
          <p className={styles.dashboardSummary}>
            {lead}
            {tail}
          </p>
        </div>
        <nav className={styles.periodSwitch} aria-label="Period">
          {PERIODS.map((p) => (
            <Link key={p} href={href({ period: p })} aria-current={p === period ? "page" : undefined} className={styles.periodLink}>
              {PERIOD_LABEL[p]}
            </Link>
          ))}
        </nav>
      </header>

      <section className={styles.quickActions} aria-label="Quick actions">
        <h2>Quick actions</h2>
        <div className={styles.quickActionList}>
          {shortcuts.map(({ href: to, label, icon: Icon }) => (
            <Link key={to} href={to} className={styles.quickAction}>
              <Icon size={17} aria-hidden="true" />
              {label}
            </Link>
          ))}
        </div>
      </section>

      <section className={styles.kpiGrid} aria-label={PERIOD_LABEL[period]}>
        {kpis.map((k, i) => (
          <div key={k.label} className={`${styles.kpi} ${i === 0 ? styles.kpiLead : ""}`}>
            <span className={styles.kpiLabel}>{k.label}</span>
            <strong className={styles.kpiValue}>{k.value}</strong>
            <span className={styles.kpiFoot}>
              <Change current={k.cur} previous={k.prev} period={period} />
              <Sparkline values={k.series} />
            </span>
          </div>
        ))}
      </section>

      <section className={styles.dashboardSection} aria-labelledby="attention-heading">
        <div className={styles.dashboardSectionHeader}>
          <div>
            <h2 id="attention-heading">Needs attention</h2>
            <p>{waiting.length ? `${waiting.length} of ${queues.length} queues have work waiting` : `Checked ${queues.length} queues`}</p>
          </div>
        </div>
        {waiting.length === 0 ? (
          <p className={styles.allClear}>
            <CheckCircle2 size={20} aria-hidden="true" />
            All clear. Nothing waiting in your queues.
          </p>
        ) : (
          <>
            <div className={styles.attentionGrid}>
              {waiting.map((q) =>
                q.href ? (
                  <Link key={q.label} href={q.href} className={styles.attentionItem}>
                    <span>{q.label}</span>
                    <span className={styles.attentionCount}>
                      <strong>{q.count}</strong>
                      <ArrowRight size={18} aria-hidden="true" />
                    </span>
                  </Link>
                ) : (
                  <div key={q.label} className={styles.attentionItem}>
                    <span>{q.label}</span>
                    <span className={styles.attentionCount}>
                      <strong>{q.count}</strong>
                    </span>
                  </div>
                ),
              )}
            </div>
            {quiet.length > 0 ? <p className={styles.quietQueues}>Nothing waiting: {quiet.join(", ")}.</p> : null}
          </>
        )}
      </section>

      <section className={styles.dashboardSection} aria-labelledby="counter-heading">
        <div className={styles.dashboardSectionHeader}>
          <div>
            <h2 id="counter-heading">The counter</h2>
            <p>Orders in progress, oldest first, and today&apos;s deliveries</p>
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
                  <strong>{meta.title}</strong>
                  <span className={`${styles.laneCount} ${lane.count > 0 ? styles[`laneCount${lane.key}`] : ""}`}>{lane.count}</span>
                </Link>
                {lane.tickets.length === 0 ? <p className={styles.laneEmpty}>{meta.empty}</p> : null}
                {lane.tickets.length > 0 ? (
                  <ul className={styles.ticketList}>
                    {lane.tickets.map((t) => {
                      const chip = ticketChip(lane.key, t);
                      return (
                        <li key={t.id}>
                          <Link href={`/staff/orders/${t.id}`} className={styles.ticket}>
                            <span className={styles.ticketTop}>
                              <span className={styles.ticketRef}>{t.reference}</span>
                              <span className={`${styles.ticketChip} ${chip.hot ? styles.ticketHot : ""} ${"done" in chip ? styles.ticketDone : ""}`}>{chip.text}</span>
                            </span>
                            <span className={styles.ticketItems}>{t.items}</span>
                            <span className={styles.ticketFoot}>
                              <span>
                                {plural(t.itemCount, "item")}
                                {t.isDemo ? " · Demo" : ""}
                              </span>
                              <strong>{formatRwf(t.totalRwf)}</strong>
                            </span>
                          </Link>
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
                  Staged release: coral means {LOW_STOCK_UNITS} or fewer available ({plural(shelf.lowCount, "product")}). Lowest stock first.
                </p>
              </div>
              <nav className={styles.segmented} aria-label="Shelf filter">
                <Link href={href({ shelf: null })} aria-current={!lowOnly ? "page" : undefined}>
                  All
                </Link>
                <Link href={href({ shelf: "low" })} aria-current={lowOnly ? "page" : undefined}>
                  {LOW_STOCK_UNITS} or fewer ({shelf.lowCount})
                </Link>
              </nav>
            </div>
            {shelf.items.length > 0 ? (
              <ul className={styles.shelf}>
                {shelf.items.map((item) => {
                  const fill = level(Math.min(item.available, BOTTLE_SCALE), BOTTLE_SCALE, BOTTLE_SCALE);
                  return (
                    <li key={item.variantId}>
                      <Link href="/staff/stock" className={styles.bottle}>
                        <span className={styles.bottleShape} aria-hidden="true">
                          <span className={styles.bottleCap} />
                          <span className={styles.bottleGlass}>
                            <span className={`${styles.bottleLevel} ${styles[`fill${fill}`]} ${item.low ? styles.bottleLow : ""}`} />
                          </span>
                        </span>
                        <strong className={item.low ? styles.bottleLowText : undefined}>{item.available === 0 ? "Out" : item.available}</strong>
                        <span className={styles.bottleName} title={item.name}>
                          {item.product}
                        </span>
                        {item.shade ? <span className={styles.bottleShade}>{item.shade}</span> : null}
                        <span className="visually-hidden">{item.available === 0 ? "Out of stock" : `${item.available} available`}</span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className={styles.emptyPanel}>{shelf.total === 0 ? "No published products with stock records yet." : `Nothing at ${LOW_STOCK_UNITS} units or fewer.`}</p>
            )}
            <div className={styles.panelFoot}>
              {shelf.shownTotal > shelf.items.length ? (
                <span>
                  Showing {shelf.items.length} of {shelf.shownTotal}
                </span>
              ) : (
                <span>Bottles fill against {BOTTLE_SCALE} units.</span>
              )}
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
                <p>Automated checks before public paid checkout opens</p>
              </div>
            </div>
            <div className={`${styles.checkSummary} ${blocks.length === 0 ? styles.checkSummaryDone : ""}`}>
              <strong>{blocks.length === 0 ? `All ${CHECK_COUNT} checks pass` : `${blocks.length} of ${CHECK_COUNT} checks still block public paid checkout`}</strong>
              <progress className={`${styles.bar} ${styles.checkBar}`} value={passed} max={CHECK_COUNT} aria-label="Checks passed" />
              <span>
                {passed} of {CHECK_COUNT} passed
              </span>
            </div>
            {switchedOff.map((b) => (
              <Notice key={b} tone="warning" title={BLOCK_TEXT[b] ?? b} />
            ))}
            {remaining.length > 0 ? (
              <details className={styles.checkDetails}>
                <summary>Show {switchedOff.length > 0 ? "the other checks" : "what is left"} ({remaining.length})</summary>
                <ul>
                  {remaining.map((b) => (
                    <li key={b}>{BLOCK_TEXT[b] ?? b}</li>
                  ))}
                </ul>
              </details>
            ) : null}
            {can(role, "settings.read") ? (
              <Link href="/staff/settings" className={styles.panelLink}>
                Open settings <ArrowRight size={16} aria-hidden="true" />
              </Link>
            ) : null}
          </section>

          {promos ? (
            <section className={styles.dashboardPanel} aria-labelledby="offers-heading">
              <div className={styles.dashboardSectionHeader}>
                <div>
                  <h2 id="offers-heading">Offers and bundles</h2>
                  <p>Live now or starting within 7 days</p>
                </div>
                <Link href="/staff/offers" className={styles.panelLink}>
                  Manage offers <ArrowRight size={16} aria-hidden="true" />
                </Link>
              </div>
              {promos.length > 0 ? (
                <ul className={styles.rowList}>
                  {promos.map((p) => (
                    <li key={`${p.kind}-${p.name}-${p.startsAt.toISOString()}`} className={styles.promo}>
                      <span className={styles.promoText}>
                        <strong>{p.name}</strong>
                        <span>
                          {p.kind} · {p.detail}
                        </span>
                        <span>{p.live ? (p.endsAt ? `Ends ${formatKigaliDateTime(p.endsAt)}` : "No end date") : `Starts ${formatKigaliDateTime(p.startsAt)}`}</span>
                      </span>
                      <span className={`${styles.statusPill} ${p.live ? styles.statusLive : ""}`}>{p.live ? "Live" : "Scheduled"}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className={styles.emptyPanel}>No live or scheduled offers.</p>
              )}
            </section>
          ) : null}
        </div>
      </div>

      <div className={styles.dashboardRow}>
        <section className={styles.dashboardPanel} aria-labelledby="best-heading">
          <div className={styles.dashboardSectionHeader}>
            <div>
              <h2 id="best-heading">Best sellers</h2>
              <p>
                {PERIOD_LABEL[period]} · by units sold{finance ? ", with product sales" : ""}
              </p>
            </div>
          </div>
          {sales.products.length > 0 ? (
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
          ) : (
            <p className={styles.emptyPanel}>Best sellers appear after the first paid orders in this period.</p>
          )}
        </section>

        <section className={styles.dashboardPanel} aria-labelledby="category-heading">
          <div className={styles.dashboardSectionHeader}>
            <div>
              <h2 id="category-heading">Sales by category</h2>
              <p>Share of units sold · {PERIOD_LABEL[period].toLowerCase()}</p>
            </div>
          </div>
          {categoryRows.length > 0 ? (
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
          ) : (
            <p className={styles.emptyPanel}>Category shares appear after the first paid orders in this period.</p>
          )}
        </section>
      </div>

      <section className={styles.dashboardPanel} aria-labelledby="brand-heading">
        <div className={styles.dashboardSectionHeader}>
          <div>
            <h2 id="brand-heading">Brand performance</h2>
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
        {sales.brands.length > 0 ? (
          <ul className={styles.brandGrid}>
            {sales.brands.slice(0, 4).map((b) => (
              <li key={b.brand} className={styles.brandCard}>
                <span className={styles.brandTop}>
                  <span>
                    <strong>{b.brand}</strong>
                    <span>{brandUnits ? Math.round((b.units / brandUnits) * 100) : 0}% of units sold</span>
                  </span>
                  <Change current={finance ? b.revenueRwf : b.units} previous={finance ? b.previousRevenueRwf : b.previousUnits} period={period} />
                </span>
                <strong className={styles.brandValue}>{finance ? formatRwf(b.revenueRwf) : plural(b.units, "unit")}</strong>
              </li>
            ))}
          </ul>
        ) : (
          <p className={styles.emptyPanel}>Brand results appear after the first paid orders in this period.</p>
        )}
      </section>

      <footer className={styles.dashboardFooter}>
        <span>
          {PERIOD_LABEL[period]}, Kigali time. Sales count confirmed payments, before refunds, and leave out cancelled orders.
          {finance ? " Sales include delivery fees; product and brand sales do not." : ""}
          {sales.demoOrders > 0 ? ` Includes ${plural(sales.demoOrders, "demo order")}.` : ""}
        </span>
        <span>Updated {formatKigaliTime(at)}</span>
      </footer>
    </div>
  );
}
