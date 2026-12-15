import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Sell on BeautyBOX",
  description: "Apply to sell beauty and personal-care products on BeautyBOX in Kigali.",
};

// The seller application is its own page: no shop header, cart or footer, so a phone shows only the form.
export default function SellLayout({ children }: { children: React.ReactNode }) {
  return children;
}
