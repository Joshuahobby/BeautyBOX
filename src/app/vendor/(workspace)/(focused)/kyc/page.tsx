import { ButtonLink } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { DOC_STATUS_LABEL, DOC_STATUS_TONE, DOC_TYPE_LABEL, VENDOR_SHELL_COPY } from "@/components/vendor/labels";
import { NoVendorAccess } from "@/components/vendor/NoVendorAccess";
import { VendorBackBar } from "@/components/vendor/VendorBackBar";
import styles from "@/components/vendor/Vendor.module.css";
import { getVendorOnboarding } from "@/modules/vendors/onboarding";
import { vendorWorkspaceAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

const BADGE = { ok: styles.badgeOk, warn: styles.badgeWarn, danger: styles.badgeDanger, plain: styles.badge } as const;

export default async function VendorDocumentsPage() {
  const access = await vendorWorkspaceAccess();
  if (access.kind !== "OK") return <NoVendorAccess />;
  const shop = await getVendorOnboarding(access.vendor);
  const editable = shop.status === "DRAFT" || shop.status === "REJECTED";
  return (
    <div className={styles.stack}>
      <VendorBackBar href="/vendor/shop" label={VENDOR_SHELL_COPY.backToShop} />
      <h1 className="page-title">Your documents</h1>
      <p className={styles.lead}>These are the identity and business documents we hold for your application. Only BeautyBOX reviewers can open them.</p>
      {shop.documents.length === 0 ? (
        <Notice title="No documents yet" actions={editable ? <ButtonLink href="/sell">Upload documents</ButtonLink> : null}>
          <p>Add your documents in step 2 of the application.</p>
        </Notice>
      ) : (
        <ul className={styles.docList}>
          {shop.documents.map((doc) => (
            <li key={doc.docId} className={styles.docCard}>
              <div className={styles.docHead}>
                <strong>{DOC_TYPE_LABEL[doc.docType] ?? "Document"}</strong>
                <span className={BADGE[DOC_STATUS_TONE[doc.status] ?? "plain"]}>{DOC_STATUS_LABEL[doc.status] ?? doc.status}</span>
              </div>
              {doc.artifactPages ? <p className={styles.lead}>{doc.artifactPages === 1 ? "1 page" : `${doc.artifactPages} pages`} stored</p> : null}
              {doc.rejectionReason ? <Notice tone="danger" title="This document was not accepted">
                <p>{doc.rejectionReason}</p>
              </Notice> : null}
            </li>
          ))}
        </ul>
      )}
      {editable && shop.documents.length > 0 ? (
        <div>
          <ButtonLink href="/sell" variant="secondary">
            Upload or replace documents
          </ButtonLink>
        </div>
      ) : null}
    </div>
  );
}
