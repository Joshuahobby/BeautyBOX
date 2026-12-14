import type { Metadata } from "next";
import { AppSettings } from "@/components/pwa/AppSettings";

export const metadata: Metadata = {
  title: "App settings",
  robots: { index: false, follow: false },
};
export default function AppSettingsPage() {
  return <AppSettings />;
}
