import Link from "next/link";
import { ButtonLink } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { sellerPromotionLabel } from "@/components/staff/labels";
import { listStaffBundles } from "@/modules/catalog/bundles";
import { offerableProductsForStaff } from "@/modules/catalog/offers";
import { now } from "@/modules/shared/clock";
import { staffPageAccess } from "@/server/staff-page";
import { can } from "@/modules/staff/capabilities";
import { BundleForm } from "./BundleForm";
import { BundleEndDialog } from "./BundleEndDialog";
import { bundlePreview, priceRange } from "./bundle-preview";
import { formatOfferDateTime } from "../offers/offer-time";
import styles from "@/components/staff/Staff.module.css";
import local from "./Bundles.module.css";

export const dynamic = "force-dynamic";

const tabs = [
  { key: "CURRENT", label: "Current" },
  { key: "LIVE", label: "Live now" },
  { key: "SCHEDULED", label: "Scheduled" },
  { key: "ENDED", label: "Ended" },
  { key: "ALL", label: "All" },
] as const;
const statusLabel = {
  LIVE: "Live now",
  SCHEDULED: "Scheduled",
  ENDED: "Ended",
};

export default async function StaffBundlesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const access = await staffPageAccess("catalog.read");
  if (access.kind === "NONE") return null;
  if (access.kind === "FORBIDDEN")
    return (
      <Notice tone="warning" title="Your role does not include the catalog." />
    );
  const canEdit = can(access.staff.role, "catalog.publish");
  const params = await searchParams;
  const q = typeof params.q === "string" ? params.q.trim().slice(0, 80) : "";
  const status = tabs.find((t) => t.key === params.status)?.key ?? "CURRENT";
  const checks = params.checks === "1";
  const sort = params.sort === "name" ? "name" : "schedule";
  const [bundles, products] = await Promise.all([
    listStaffBundles({ include: "all" }),
    offerableProductsForStaff(),
  ]);
  const byId = new Map(products.map((p) => [p.id, p]));
  const referenceNow = now();
  const referenceIso = referenceNow.toISOString();
  const projected = bundles.map((b) => ({
    ...b,
    preview: bundlePreview(
      b.products.map((p) => p.id),
      products,
      b.percentOff,
      new Date(
        Math.max(referenceNow.getTime(), Date.parse(b.startsAt)),
      ).toISOString(),
    ),
  }));
  const matchSearch = (b: (typeof projected)[number]) =>
    [
      b.name,
      ...b.products.flatMap((p) => [
        p.title,
        p.brand,
        ...(byId.get(p.id)?.skus ?? []),
      ]),
    ]
      .join(" ")
      .toLocaleLowerCase()
      .includes(q.toLocaleLowerCase());
  const searched = projected.filter(matchSearch);
  const counts = (key: string) =>
    searched.filter(
      (b) =>
        key === "ALL" ||
        (key === "CURRENT" ? b.status !== "ENDED" : b.status === key),
    ).length;
  const checkCount = projected.filter(
    (b) => b.status !== "ENDED" && b.preview.flags.length > 0,
  ).length;
  const filtered = searched.filter(
    (b) =>
      (status === "ALL" ||
        (status === "CURRENT" ? b.status !== "ENDED" : b.status === status)) &&
      (!checks || (b.status !== "ENDED" && b.preview.flags.length > 0)),
  );
  filtered.sort((a, b) =>
    sort === "name"
      ? a.name.localeCompare(b.name)
      : Number(b.status === "LIVE") - Number(a.status === "LIVE") ||
        a.startsAt.localeCompare(b.startsAt) ||
        a.id.localeCompare(b.id),
  );
  const pageCount = Math.max(1, Math.ceil(filtered.length / 20));
  const rawPage = Number(params.page);
  const page =
    Number.isInteger(rawPage) && rawPage > 0 ? Math.min(rawPage, pageCount) : 1;
  const shown = filtered.slice((page - 1) * 20, page * 20);
  function href(overrides: Record<string, string | undefined> = {}) {
    const values = {
      q: q || undefined,
      status: status === "CURRENT" ? undefined : status,
      checks: checks ? "1" : undefined,
      sort: sort === "name" ? "name" : undefined,
      ...overrides,
    };
    const query = new URLSearchParams(
      Object.entries(values).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    ).toString();
    return "/staff/bundles" + (query ? "?" + query : "");
  }
  // A seller's own bundle is never edited or copied here: staff can only end it (founder, M2c Task 6).
  const editing = canEdit
    ? bundles.find((b) => b.id === params.edit && b.status !== "ENDED" && b.shopName === null)
    : undefined;
  const reuse = canEdit
    ? bundles.find((b) => b.id === params.reuse && b.shopName === null)
    : undefined;
  if (canEdit && params.edit) {
    return (
      <div className={styles.stack}>
        <Link href="/staff/bundles">Back to bundles</Link>
        <h1 className="page-title">Bundles</h1>
        {editing ? (
          <BundleForm
            key={editing.id + ":" + editing.version}
            products={products}
            initial={editing}
            editing
            referenceNow={referenceIso}
          />
        ) : (
          <Notice
            tone="warning"
            title="This bundle is unavailable for editing."
          >
            It may have ended. Return to bundles to see its current status.
          </Notice>
        )}
      </div>
    );
  }
  return (
    <div className={styles.stack}>
      <div className={styles.queueHeader}>
        <div>
          <h1 className="page-title">Bundles</h1>
          <p className={local.summary}>
            {projected.filter((b) => b.status === "LIVE").length} live ·{" "}
            {projected.filter((b) => b.status === "SCHEDULED").length} scheduled
            · Kigali time (UTC+2)
          </p>
        </div>
        {canEdit ? (
          <ButtonLink href="#new-bundle-section">New bundle</ButtonLink>
        ) : null}
      </div>
      <p className="muted">
        Two to six products bought together. Each complete set gets the bundle
        price or a better product offer. Orders already paid keep their saving.
      </p>
      <nav className={styles.statusTabs} aria-label="Bundle status">
        <ul>
          {tabs.map((t) => (
            <li key={t.key}>
              <Link
                href={href({
                  status: t.key === "CURRENT" ? undefined : t.key,
                  checks: undefined,
                })}
                aria-current={status === t.key && !checks ? "page" : undefined}
              >
                {t.label}
                <span className={styles.tabCount}>{counts(t.key)}</span>
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      <form
        action="/staff/bundles"
        className={styles.filterBar}
        aria-label="Filter bundles"
      >
        {status !== "CURRENT" ? (
          <input type="hidden" name="status" value={status} />
        ) : null}
        {checks ? <input type="hidden" name="checks" value="1" /> : null}
        <div className={styles.filterField}>
          <label htmlFor="bundle-search">Search bundles</label>
          <input
            className={styles.filterInput}
            id="bundle-search"
            type="search"
            name="q"
            defaultValue={q}
            placeholder="Bundle, product, brand or SKU"
            maxLength={80}
          />
        </div>
        <div className={styles.filterField}>
          <label htmlFor="bundle-sort">Sort</label>
          <select
            className={styles.selectCompact}
            id="bundle-sort"
            name="sort"
            defaultValue={sort}
          >
            <option value="schedule">Live first, then schedule</option>
            <option value="name">Bundle name A–Z</option>
          </select>
        </div>
        <button className={styles.filterButton} type="submit">
          Apply filters
        </button>
        {q || checks || sort !== "schedule" ? (
          <Link href="/staff/bundles">Clear filters</Link>
        ) : null}
        {checkCount ? (
          <Link
            href={href({ checks: checks ? undefined : "1", status: undefined })}
          >
            {checks
              ? "Show all current bundles"
              : "Review checks (" + checkCount + ")"}
          </Link>
        ) : null}
      </form>
      <p className="label-text muted">
        {filtered.length} {filtered.length === 1 ? "bundle" : "bundles"} found.
        Prices are estimates using current product prices and options.
      </p>
      <ul className={local.list} aria-label="Bundles">
        {shown.map((b) => (
          <li key={b.id} className={local.bundle}>
            <div className={local.bundleGrid}>
              <div>
                <div className={local.identity}>
                  <h2>{b.name}</h2>
                  <span
                    className={
                      styles.statusPill +
                      " " +
                      (b.status === "LIVE" ? styles.statusLive : "")
                    }
                  >
                    {statusLabel[b.status]}
                  </span>
                </div>
                {b.shopName !== null ? (
                  <p className="label-text">{sellerPromotionLabel(b.shopName)}</p>
                ) : null}
                <p className="label-text muted">
                  {b.percentOff}% off · {b.products.length} products
                  {b.isDemo ? " · demo" : ""}
                </p>
                <ul
                  className={local.products}
                  aria-label={"Products in " + b.name}
                >
                  {b.products.map((p) => (
                    <li key={p.id}>
                      {byId.get(p.id)?.photoUrl ? (
                        <img
                          src={byId.get(p.id)!.photoUrl!}
                          alt=""
                          width={32}
                          height={32}
                          loading="lazy"
                        />
                      ) : null}
                      <Link href={"/staff/catalog/" + p.id}>{p.title}</Link>
                    </li>
                  ))}
                </ul>
              </div>
              <div className={local.priceBlock}>
                {b.status !== "ENDED" ? (
                  <>
                    <span className="label-text muted">
                      {b.status === "LIVE" ? "One set now" : "One set at start"}
                    </span>
                    {b.preview.complete ? (
                      <>
                        <strong className={local.setPrice}>
                          {priceRange(b.preview.setMin, b.preview.setMax)}
                        </strong>
                        <span className={local.regular}>
                          Regular{" "}
                          {priceRange(
                            b.preview.regularMin,
                            b.preview.regularMax,
                          )}
                        </span>
                      </>
                    ) : (
                      <strong>Price unavailable</strong>
                    )}
                    <p className="label-text">
                      {b.preview.availableSets} complete sets in stock now
                    </p>
                    {b.preview.hasBetterOffer ? (
                      <p className="label-text muted">
                        Includes a better product offer
                      </p>
                    ) : null}
                  </>
                ) : null}
                <p className="label-text muted">
                  Starts {formatOfferDateTime(b.startsAt, referenceNow)}
                </p>
                <p className="label-text muted">
                  {b.endedAt
                    ? "Ended " + formatOfferDateTime(b.endedAt, referenceNow)
                    : b.endsAt
                      ? "Ends " + formatOfferDateTime(b.endsAt, referenceNow)
                      : "No scheduled end"}
                </p>
                {b.status !== "ENDED" && b.preview.flags.length ? (
                  <ul className={local.flagList}>
                    {b.preview.flags.map((flag) => (
                      <li key={flag}>{flag}</li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </div>
            {canEdit && b.shopName !== null ? (
              b.status !== "ENDED" ? (
                <div className={local.actions}>
                  <BundleEndDialog bundle={b} />
                </div>
              ) : null
            ) : canEdit ? (
              <div className={local.actions}>
                {b.status !== "ENDED" ? (
                  <>
                    <ButtonLink variant="secondary" href={href({ edit: b.id })}>
                      Edit {b.name}
                    </ButtonLink>
                    <BundleEndDialog bundle={b} />
                  </>
                ) : null}
                <Link href={href({ reuse: b.id }) + "#new-bundle-section"}>
                  {b.status === "ENDED" ? "Run again" : "Use as template"}
                </Link>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      {!shown.length ? (
        <Notice
          tone="info"
          title={
            q || checks
              ? "No bundles match your filters."
              : "No bundles in this view."
          }
        >
          {canEdit ? (
            <a href="#new-bundle-section">Create a bundle</a>
          ) : (
            <p>Choose another status to see more bundles.</p>
          )}
        </Notice>
      ) : null}
      {pageCount > 1 ? (
        <nav aria-label="Bundle pages" className={styles.row}>
          <span>
            Page {page} of {pageCount}
          </span>
          {page > 1 ? (
            <Link href={href({ page: String(page - 1) })}>Previous page</Link>
          ) : null}
          {page < pageCount ? (
            <Link href={href({ page: String(page + 1) })}>Next page</Link>
          ) : null}
        </nav>
      ) : null}
      {canEdit ? (
        <BundleForm
          key={reuse?.id ?? "new"}
          products={products}
          initial={reuse}
          referenceNow={referenceIso}
        />
      ) : null}
    </div>
  );
}
