import Link from "next/link";
import { notFound } from "next/navigation";
import { ModerationDecision } from "@/components/staff/ModerationDecision";
import {
  MODERATION_BLOCKER_ACTION, MODERATION_STATE_LABEL, MODERATION_STATE_TONE, SHOP_STATUS_LABEL, SHOP_STATUS_TONE, WAITING_FOR_STAFF,
} from "@/components/staff/labels";
import { Notice } from "@/components/ui/Notice";
import { formatKigaliDateTime } from "@/messages";
import { formatRwf } from "@/modules/shared/money";
import { DomainError } from "@/modules/shared/errors";
import { moderationItem } from "@/modules/staff/moderation";
import { staffPageAccess } from "@/server/staff-page";
import staff from "@/components/staff/Staff.module.css";
import styles from "@/components/staff/Vendors.module.css";

export const dynamic = "force-dynamic";

const BADGE = { ok: styles.badgeOk, warn: styles.badgeWarn, danger: styles.badgeDanger, plain: styles.badge } as const;
const PHOTO_STATE: Record<string, string> = { PENDING: "Not yet approved", APPROVED: "Approved" };

// Staff → Moderation, one seller product (Phase 2 M2c, spec §7.3). Laid out like Staff → Seller shops:
// facts first, then what the reviewer checks, then the decision.
export default async function ModerationItemPage({ params }: { params: Promise<{ productId: string }> }) {
  const access = await staffPageAccess("catalog.moderate");
  if (access.kind === "NONE") return null;
  if (access.kind === "FORBIDDEN") return <Notice tone="warning" title="Your role does not include product moderation." />;
  const { productId } = await params;
  const item = await moderationItem(access.staff, productId).catch((cause: unknown) => {
    if (cause instanceof DomainError && cause.code === "NOT_FOUND") notFound();
    throw cause;
  });
  const { product, seller } = item;
  const state = product.moderationState;
  // Stock is the only blocker that clears on its own (R16): the product goes live when the seller adds
  // stock, unless staff took it out of the shop. Any other blocker needs staff to publish it afterwards.
  const onlyStock = item.publicationErrors.length === 1 && item.publicationErrors[0] === "NO_VERIFIED_STOCK" && item.shopStatus !== "UNPUBLISHED";

  return (
    <div className={styles.workspace}>
      <Link href="/staff/moderation" className={styles.back}>
        Back to moderation
      </Link>
      <div className={styles.titleRow}>
        <h1 className="page-title">{product.title}</h1>
        <span className={BADGE[MODERATION_STATE_TONE[state] ?? "plain"]}>{MODERATION_STATE_LABEL[state] ?? state}</span>
        {item.shopStatus ? (
          <span className={BADGE[SHOP_STATUS_TONE[item.shopStatus] ?? "plain"]}>{SHOP_STATUS_LABEL[item.shopStatus]}</span>
        ) : product.publishState === "PUBLISHED" ? <span className={styles.badgeOk}>In the shop</span> : <span className={styles.badge}>Not in the shop</span>}
        {seller.trustedAutoPublish ? <span className={styles.badge}>Products approved without review</span> : null}
      </div>

      {item.waitingFor ? (
        <Notice tone="info" title={SHOP_STATUS_LABEL.WAITING!} role="status">
          <p>{WAITING_FOR_STAFF[item.waitingFor]}</p>
        </Notice>
      ) : null}
      {product.moderationNote && (state === "REJECTED" || state === "SUSPENDED") ? (
        <Notice tone="warning" title="Last note sent to the seller">
          <p>{product.moderationNote}</p>
        </Notice>
      ) : null}
      {seller.status !== "APPROVED" || seller.isPaused ? (
        <Notice tone="warning" title="This shop is not selling now">
          <p>An approved product stays out of the shop until the seller shop is approved and its orders are not paused.</p>
        </Notice>
      ) : null}

      <section className={styles.panel} aria-labelledby="moderation-summary">
        <h2 id="moderation-summary">Product</h2>
        <dl className={styles.facts}>
          <div>
            <dt>Shop</dt>
            <dd>
              <Link href={`/staff/vendors/${seller.sellerId}`}>{seller.shopName}</Link>
            </dd>
          </div>
          <div><dt>Brand</dt><dd>{product.brand}</dd></div>
          <div><dt>Category</dt><dd>{product.categoryTitle}</dd></div>
          <div><dt>Sent for review</dt><dd>{product.submittedAt ? formatKigaliDateTime(product.submittedAt) : "Not recorded"}</dd></div>
          <div>
            <dt>Last decision</dt>
            <dd>
              {product.moderatedAt
                ? `${formatKigaliDateTime(product.moderatedAt)}${product.moderatedBy ? `, by ${product.moderatedBy}` : ""}`
                : "None yet"}
            </dd>
          </div>
        </dl>
        <h3>Description</h3>
        <p>{product.description}</p>
      </section>

      <section className={styles.panel} aria-labelledby="moderation-words">
        <h2 id="moderation-words">Words to check</h2>
        {item.flaggedTerms.length ? (
          <Notice tone="warning" title={`Found: ${item.flaggedTerms.join(", ")}`} role="status">
            <p>These words can point to a banned ingredient or a medical claim. Read the title, brand and description before you approve.</p>
          </Notice>
        ) : (
          <p>None found in the title, brand or description. Still read them and check the photos.</p>
        )}
      </section>

      <section className={styles.panel} aria-labelledby="moderation-photos">
        <h2 id="moderation-photos">Photos</h2>
        {item.photos.length ? (
          <ul className={styles.pages}>
            {item.photos.map((photo) => (
              <li key={photo.id}>
                <a href={photo.url} target="_blank" rel="noreferrer">
                  <img src={photo.url} alt={photo.alt} width={160} height={160} loading="lazy" decoding="async" className={staff.photoThumb} />
                </a>
                <p className="label-text">{PHOTO_STATE[photo.reviewState] ?? photo.reviewState}</p>
              </li>
            ))}
          </ul>
        ) : (
          <p>The seller has not added a photo. A product needs a photo of its label before it can be approved.</p>
        )}
      </section>

      <section className={styles.panel} aria-labelledby="moderation-options">
        <h2 id="moderation-options">{product.optionLabel ? `Options (${product.optionLabel})` : "Options"}</h2>
        {item.variants.length ? (
          <ul className={styles.docList}>
            {item.variants.map((variant) => (
              <li key={variant.id} className={styles.doc}>
                <dl className={styles.facts}>
                  <div><dt>Option</dt><dd>{variant.name}</dd></div>
                  <div><dt>Code</dt><dd>{variant.sku}</dd></div>
                  <div><dt>Price</dt><dd>{formatRwf(variant.priceRwf)}</dd></div>
                  <div><dt>Ready to sell</dt><dd>{variant.available}</dd></div>
                </dl>
              </li>
            ))}
          </ul>
        ) : (
          <p>No active options.</p>
        )}
      </section>

      {item.publicationErrors.length ? (
        <section className={styles.panel} aria-labelledby="moderation-blockers">
          <h2 id="moderation-blockers">Still needed before it goes live</h2>
          {onlyStock ? (
            <p>The product has no stock. When it is approved and the seller adds stock, it goes in the shop on its own.</p>
          ) : (
            <>
              <p>The product stays out of the shop until these are fixed. Then publish it from Staff → Catalog:</p>
              <ul>
                {item.publicationErrors.map((error) => (
                  <li key={error}>{MODERATION_BLOCKER_ACTION[error] ?? error}</li>
                ))}
              </ul>
            </>
          )}
        </section>
      ) : null}

      <section className={styles.panel} aria-labelledby="moderation-decision">
        <h2 id="moderation-decision">Decision</h2>
        <ModerationDecision
          productId={product.id}
          version={product.version}
          criteriaText={item.criteriaText}
          checks={item.checks}
          decisions={item.decisions}
        />
      </section>
    </div>
  );
}
