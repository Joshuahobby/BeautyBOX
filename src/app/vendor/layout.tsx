import type { Metadata } from "next";
import { VendorAppRegistration } from "@/components/vendor/VendorAppRegistration";
import { currentSettings } from "@/modules/settings/settings";
import { vendorSupportPhone } from "@/pwa/vendor-policy";

// The seller app (installable, scope /vendor) has its own manifest and service worker, isolated
// from the shopper app. /sell is outside /vendor and never registers the seller worker.
export const metadata: Metadata = {
  title: "Sellers",
  robots: { index: false, follow: false },
  manifest: "/pwa/vendor.webmanifest",
  appleWebApp: { capable: true, title: "BeautyBOX Seller", statusBarStyle: "default" },
  icons: { apple: "/pwa/apple-touch-icon.png" },
};

export default async function VendorLayout({ children }: { children: React.ReactNode }) {
  // Only the public business phone reaches the worker, for the offline screen's help links.
  const settings = await currentSettings().catch(() => null);
  const contact = (settings?.supportContact ?? null) as { phone?: unknown } | null;
  return (
    <>
      <VendorAppRegistration supportPhone={vendorSupportPhone(contact?.phone)} />
      {children}
    </>
  );
}
