import { VendorSignInForm } from "@/components/vendor/VendorSignInForm";
import { vendorGoogleSignInEnabled } from "@/modules/vendors/identity";

// Read per request: the Google button follows the server's VENDOR_GOOGLE_SIGN_IN switch, not the build.
export const dynamic = "force-dynamic";

export default function VendorSignInPage() {
  return <VendorSignInForm googleEnabled={vendorGoogleSignInEnabled()} />;
}
