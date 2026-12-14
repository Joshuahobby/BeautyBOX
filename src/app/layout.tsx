import type { Metadata, Viewport } from "next";
import { CspNonce } from "@/components/CspNonce";
import { serverEnv } from "@/server/env";
import { fontVariables } from "./fonts";
import "./globals.css";

// A function, so server settings are read when a page is requested. A constant would read
// them when the build loads this file, and a build has no server settings to give.
export function generateMetadata(): Metadata {
  return {
    title: { default: "BeautyBOX", template: "%s | BeautyBOX" },
    description:
      "Beauty and personal-care products held at BeautyBOX, delivered from our shop with the full total shown before you pay.",
    robots:
      serverEnv().APP_ENV === "production"
        ? undefined
        : { index: false, follow: false },
  };
}

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
  // The storefront has a light canvas in both OS appearances.
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#FCF6F1" },
    { media: "(prefers-color-scheme: dark)", color: "#FCF6F1" },
  ],
};

export const dynamic = "force-dynamic";

// Root document only. The storefront chrome lives in app/(shop)/layout.tsx and the
// staff workspace has its own shell under app/staff.
export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className={fontVariables}>
      <body>
        <CspNonce />
        {children}
      </body>
    </html>
  );
}
