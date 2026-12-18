import Link from "next/link";
import { z } from "zod";
import {
  listCategoriesForStaff,
  moderatedProductIds,
  staffCatalogCounts,
  staffCatalogQueue,
  type StaffCatalogState,
  type StaffProductView,
} from "@/modules/catalog/admin";
import { can } from "@/modules/staff/capabilities";
import { formatRwf } from "@/modules/shared/money";
import {
  PUBLICATION_CHECK_SHORT,
  PUBLISH_STATE_LABEL,
} from "@/components/staff/labels";
import { ButtonLink } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { staffPageAccess } from "@/server/staff-page";
import { BulkActionBar, SelectAllProducts } from "./BulkActionBar";
import { categoryOptions } from "./category-options";
import styles from "@/components/staff/Staff.module.css";

export const dynamic = "force-dynamic";

const STATES = [
  "DRAFT",
  "PUBLISHED",
  "ARCHIVED",
] as const satisfies readonly StaffCatalogState[];

function priceRange(p: StaffProductView): string {
  const prices = p.variants.filter((v) => v.isActive).map((v) => v.priceRwf);
  if (prices.length === 0) return "—";
  const low = Math.min(...prices);
  const high = Math.max(...prices);
  return low === high
    ? formatRwf(low)
    : `${formatRwf(low)} – ${formatRwf(high)}`;
}

function countedStock(p: StaffProductView): number {
  return p.variants
    .filter((v) => v.isActive)
    .reduce((sum, v) => sum + v.available, 0);
}

function Checks({ p }: { p: StaffProductView }) {
  if (p.publishState === "ARCHIVED")
    return <span className="muted">Not in the shop</span>;
  // A demo record can never be published, so its other checks do not matter.
  if (p.publicationErrors.includes("SYNTHETIC_RECORD"))
    return (
      <span className="muted">Demo/reference record: cannot be published</span>
    );
  if (p.publicationErrors.length === 0) {
    return p.publishState === "DRAFT" ? (
      <span className={`${styles.status} ${styles.statusOk}`}>
        Ready to publish
      </span>
    ) : (
      <span className="muted">All checks pass</span>
    );
  }
  return (
    <ul className={`u-m-0 ${styles.catalogChecks}`}>
      {p.publicationErrors.map((e) => (
        <li key={e}>{PUBLICATION_CHECK_SHORT[e] ?? e}</li>
      ))}
    </ul>
  );
}

// A04 catalog list. Publication checks are recomputed from server state on every load.
export default async function StaffCatalogPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const access = await staffPageAccess("catalog.read");
  if (access.kind === "NONE") return null;
  if (access.kind === "FORBIDDEN")
    return (
      <Notice tone="warning" title="Your role does not include the catalog." />
    );
  const canWrite = can(access.staff.role, "catalog.write");
  const canPublish = can(access.staff.role, "catalog.publish");
  const canModerate = can(access.staff.role, "catalog.moderate");

  const sp = await searchParams;
  const state = STATES.includes(sp.state as StaffCatalogState)
    ? (sp.state as StaffCatalogState)
    : undefined;
  const q = sp.q?.trim().slice(0, 80) || undefined;
  const categories = await listCategoriesForStaff();
  const categoryId = categories.some((c) => c.id === sp.category)
    ? sp.category
    : undefined;
  const cursor = z.uuid().safeParse(sp.cursor).success ? sp.cursor! : null;

  const filter = { q, categoryId };
  const [page, counts] = await Promise.all([
    staffCatalogQueue({ ...filter, state, cursor, limit: 25 }),
    staffCatalogCounts(filter),
  ]);
  // A seller's product is decided in Staff → Moderation (R17): its row links there.
  const moderated = canModerate
    ? await moderatedProductIds(page.items.map((p) => p.product.id))
    : new Set<string>();

  const search = {
    ...(q ? { q } : {}),
    ...(categoryId ? { category: categoryId } : {}),
  };
  const href = (params: Record<string, string>) => {
    const query = new URLSearchParams({ ...search, ...params }).toString();
    return query ? `/staff/catalog?${query}` : "/staff/catalog";
  };
  const current: Record<string, string> = state ? { state } : {};
  const filtered = Boolean(q || categoryId);
  const clearQuery = new URLSearchParams(current).toString();
  const matching = state ? counts.states[state] : counts.total;
  const tabs = [
    {
      key: "all",
      label: "All",
      count: counts.total,
      href: href({}),
      current: !state,
    },
    ...STATES.map((s) => ({
      key: s,
      label: PUBLISH_STATE_LABEL[s]!,
      count: counts.states[s],
      href: href({ state: s }),
      current: state === s,
    })),
  ];
  const products = page.items.map((p) => ({
    id: p.product.id,
    title: p.product.title,
  }));
  const emptyText = filtered
    ? "No products match your search."
    : cursor
      ? "No more products. Go back to the first page."
      : state
        ? `No products are ${PUBLISH_STATE_LABEL[state]!.toLowerCase()}.`
        : "No products yet. Create a product draft or import products to start.";

  return (
    <div className={styles.stack}>
      <div className={styles.queueHeader}>
        <div>
          <h1 className="page-title">Catalog</h1>
          <p className="label-text muted" aria-live="polite">
            {`${matching} ${matching === 1 ? "product" : "products"}${filtered ? (matching === 1 ? " matches your search" : " match your search") : ""} · most recently changed first`}
          </p>
        </div>
        {canWrite ? (
          <div className={styles.row}>
            <ButtonLink href="/staff/catalog/categories" variant="secondary">
              Manage categories
            </ButtonLink>
            <ButtonLink href="/staff/catalog/import" variant="secondary">
              Import products
            </ButtonLink>
            <ButtonLink href="/staff/catalog/new">New product</ButtonLink>
          </div>
        ) : null}
      </div>

      <nav aria-label="Product status" className={styles.statusTabs}>
        <ul>
          {tabs.map((t) => (
            <li key={t.key}>
              <Link href={t.href} aria-current={t.current ? "page" : undefined}>
                {t.label}
                <span className={styles.tabCount}>{t.count}</span>
              </Link>
            </li>
          ))}
        </ul>
      </nav>

      <form
        className={styles.filterBar}
        action="/staff/catalog"
        role="search"
        aria-label="Search products"
      >
        {state ? <input type="hidden" name="state" value={state} /> : null}
        <div className={styles.filterField}>
          <label htmlFor="catalog-q" className="label-text">
            Name, brand or SKU
          </label>
          <input
            id="catalog-q"
            name="q"
            type="search"
            defaultValue={q}
            autoComplete="off"
            spellCheck={false}
            className={styles.filterInput}
          />
        </div>
        <div className={styles.filterField}>
          <label htmlFor="catalog-category" className="label-text">
            Category
          </label>
          <select
            id="catalog-category"
            name="category"
            defaultValue={categoryId ?? ""}
            className={styles.selectCompact}
          >
            <option value="">All categories</option>
            {categoryOptions(categories).map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </select>
        </div>
        <div className={styles.filterActions}>
          <button type="submit" className={styles.filterButton}>
            Search
          </button>
          {filtered ? (
            <Link
              href={
                clearQuery ? `/staff/catalog?${clearQuery}` : "/staff/catalog"
              }
            >
              Clear search
            </Link>
          ) : null}
        </div>
      </form>

      {/* Kept mounted when the list empties, so the result of the last action stays visible. */}
      {canPublish ? <BulkActionBar products={products} /> : null}

      <div
        className={styles.tableRegion}
        role="region"
        aria-label="Products"
        tabIndex={0}
      >
        <table className={styles.table}>
          <thead>
            <tr>
              {canPublish ? (
                <th scope="col" className={styles.colSelect}>
                  {products.length > 0 ? <SelectAllProducts /> : null}
                </th>
              ) : null}
              <th scope="col">Product</th>
              <th scope="col">Status</th>
              <th scope="col" className={styles.num}>
                Price
              </th>
              <th scope="col" className={styles.num}>
                Counted stock
              </th>
              <th scope="col" className={styles.num}>
                Variants
              </th>
              <th scope="col">Publication checks</th>
            </tr>
          </thead>
          <tbody>
            {page.items.length === 0 ? (
              <tr>
                <td colSpan={canPublish ? 7 : 6}>{emptyText}</td>
              </tr>
            ) : (
              page.items.map((p) => {
                const photo = p.media[0];
                const active = p.variants.filter((v) => v.isActive).length;
                const stock = countedStock(p);
                return (
                  <tr key={p.product.id}>
                    {canPublish ? (
                      <td>
                        <label className={styles.checkTarget}>
                          <input
                            type="checkbox"
                            name="productIds"
                            value={p.product.id}
                            aria-label={`Select ${p.product.title}`}
                          />
                        </label>
                      </td>
                    ) : null}
                    <td>
                      <div className={styles.productCell}>
                        {photo ? (
                          <img
                            src={photo.url}
                            alt=""
                            width={44}
                            height={44}
                            loading="lazy"
                            decoding="async"
                            className={styles.photoThumb}
                          />
                        ) : (
                          <span
                            className={styles.photoPlaceholder}
                            aria-hidden="true"
                          />
                        )}
                        <div>
                          <Link href={`/staff/catalog/${p.product.id}`}>
                            {p.product.title}
                          </Link>
                          <div className="label-text muted">
                            {p.product.brand} · {p.product.categoryTitle}
                          </div>
                          {moderated.has(p.product.id) ? (
                            <Link
                              href={`/staff/moderation/${p.product.id}`}
                              className={styles.rowLink}
                              aria-label={`Review ${p.product.title} in Moderation`}
                            >
                              Review in Moderation
                            </Link>
                          ) : null}
                        </div>
                      </div>
                    </td>
                    <td className={styles.nowrap}>
                      <span
                        className={`${styles.status} ${p.publishState === "PUBLISHED" ? styles.statusOk : ""}`}
                      >
                        {PUBLISH_STATE_LABEL[p.publishState]}
                      </span>
                      {p.isSynthetic ? (
                        <span
                          className={`${styles.status} ${styles.statusWarn} u-ml-8px`}
                        >
                          Demo
                        </span>
                      ) : null}
                    </td>
                    <td className={`${styles.num} ${styles.nowrap}`}>
                      {priceRange(p)}
                    </td>
                    <td className={`${styles.num} ${styles.nowrap}`}>
                      {p.publishState === "PUBLISHED" &&
                      active > 0 &&
                      stock === 0 ? (
                        <span
                          className={`${styles.status} ${styles.statusWarn}`}
                        >
                          Out of stock
                        </span>
                      ) : (
                        stock
                      )}
                    </td>
                    <td className={styles.num}>
                      {active}
                      {p.variants.length > active ? (
                        <span className="label-text muted">
                          {" "}
                          of {p.variants.length}
                        </span>
                      ) : null}
                    </td>
                    <td>
                      <Checks p={p} />
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      {page.nextCursor || cursor ? (
        <nav aria-label="Product pages" className={styles.row}>
          {cursor ? <Link href={href(current)}>First page</Link> : null}
          {page.nextCursor ? (
            <Link href={href({ ...current, cursor: page.nextCursor })}>
              Next page
            </Link>
          ) : null}
        </nav>
      ) : null}
    </div>
  );
}
