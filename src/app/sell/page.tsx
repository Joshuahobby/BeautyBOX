import { cookies, headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import brandIcon from "@/design/brand/BeautyBox_Platform_Hub_Icon.svg";
import { ButtonLink } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { EarlierShops } from "@/components/vendor/EarlierShops";
import { NEW_SHOP_COPY } from "@/components/vendor/labels";
import { SellSignup } from "@/components/vendor/SellSignup";
import { SellWizard } from "@/components/vendor/SellWizard";
import { VendorSignOutButton } from "@/components/vendor/VendorShellClient";
import styles from "@/components/vendor/Vendor.module.css";
import { currentSettings } from "@/modules/settings/settings";
import { publishedAgreement } from "@/modules/vendors/agreement";
import { resolveVendor, vendorGoogleSignInEnabled } from "@/modules/vendors/identity";
import { listEarlierShops } from "@/modules/vendors/new-shop";
import { getVendorOnboarding } from "@/modules/vendors/onboarding";
import { clientAddressFrom } from "@/server/http/client-address";
import { AGREEMENT_VERSION } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

export default async function SellPage() {
  const requestHeaders = await headers();
  const source = { headers: requestHeaders, cookies: await cookies() };
  const client = { ip: clientAddressFrom(requestHeaders), userAgent: requestHeaders.get("user-agent") ?? "" };
  const [settings, auth] = await Promise.all([
    currentSettings(),
    // A signed-out visitor is shown the sign-up form here, so this page never redirects.
    resolveVendor(source, { allowDraft: true, allowPending: true, ...client }),
  ]);

  // A seller signs in the way they signed up (DR-162); the sign-in page says which way.
  if (auth.kind === "USE_PASSWORD") redirect("/vendor/sign-in?error=use-password");
  if (auth.kind === "USE_GOOGLE") redirect("/vendor/sign-in?error=use-google");
  const googleEnabled = vendorGoogleSignInEnabled();
  const ownsClosedShop = async () => {
    const closed = await resolveVendor(source, { allowClosed: true, ...client });
    return closed.kind === "OK" && closed.vendor.sellerStatus === "CLOSED";
  };

  let body: React.ReactNode;
  if (auth.kind === "OK") {
    // A seller who had a shop before keeps reading its money and statements (DR-223).
    const [shop, earlier] = await Promise.all([getVendorOnboarding(auth.vendor, true), listEarlierShops(auth.vendor)]);
    body =
      shop.status === "DRAFT" || shop.status === "REJECTED" || shop.status === "PENDING_APPROVAL" ? (
        <div className={styles.stack}>
        <SellWizard
          // A different account signed in on this tab gets a new screen, never the old one's state.
          key={auth.vendor.sellerId}
          initial={shop}
          sellerId={auth.vendor.sellerId}
          agreementVersion={AGREEMENT_VERSION}
          agreement={publishedAgreement()}
          email={auth.vendor.email}
        />
        <EarlierShops shops={earlier} />
        </div>
      ) : (
        <div className={styles.stack}>
          <Notice title="You already have a seller account" role="status">
            <p>Your application has been decided. Open your seller workspace to see your shop.</p>
          </Notice>
          <div>
            <ButtonLink href="/vendor">Open your seller workspace</ButtonLink>
          </div>
        </div>
      );
  } else if (auth.kind === "MFA_REQUIRED") {
    body = (
      <div className={styles.stack}>
        <Notice tone="warning" title="Finish two-step verification first" role="status">
          <p>We need to confirm it is you before we show your application.</p>
        </Notice>
        <div>
          <ButtonLink href="/vendor/mfa">Continue to verification</ButtonLink>
        </div>
      </div>
    );
  } else if (auth.kind === "FORBIDDEN" && (await ownsClosedShop())) {
    // The owner of a closed shop applies for a new one from the closed shop's page, where what stands in the way is said (DR-223).
    body = (
      <div className={styles.stack}>
        <Notice title={NEW_SHOP_COPY.closedOnSell} role="status">
          <p>{NEW_SHOP_COPY.closedOnSellBody}</p>
        </Notice>
        <div>
          <ButtonLink href="/vendor/closed">{NEW_SHOP_COPY.openClosed}</ButtonLink>
        </div>
      </div>
    );
  } else if (auth.kind === "FORBIDDEN") {
    body = (
      <div className={styles.stack}>
        <Notice tone="warning" title="This account cannot apply" role="status">
          <p>This account does not have seller access. If you think this is a mistake, contact BeautyBOX support.</p>
        </Notice>
        <VendorSignOutButton />
      </div>
    );
  } else if (settings.vendorSignupEnabled) {
    body = (
      <div className={styles.stack}>
        <SellSignup googleEnabled={googleEnabled} />
      </div>
    );
  } else {
    body = (
      <div className={styles.stack}>
        <Notice title="Seller applications are closed for now" role="status">
          <p>We are not taking new sellers yet. If you already applied, sign in to follow your application.</p>
        </Notice>
        <div>
          <ButtonLink href="/vendor/sign-in">Seller sign in</ButtonLink>
        </div>
      </div>
    );
  }

  return (
    <main className={styles.page} id="main">
      <div className={styles.wideCard}>
        <Link href="/sell" className={styles.brandRow} aria-label="BeautyBOX sellers">
          <img src={brandIcon.src} alt="" width={32} height={32} decoding="async" />
          <span>BeautyBOX sellers</span>
        </Link>
        <h1 className="page-title">Sell on BeautyBOX</h1>
        <p className={styles.lead}>Reach shoppers across Kigali. Apply in four short steps: your shop, your documents, where we collect orders and how we pay you.</p>
        {body}
      </div>
    </main>
  );
}
