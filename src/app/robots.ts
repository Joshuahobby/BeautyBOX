import type { MetadataRoute } from "next";
import { headers } from "next/headers";
import { serverEnv } from "@/server/env";
import { normalizeHost } from "@/server/site-gate";

export const dynamic = "force-dynamic";

// Search engines stay out of non-canonical hosts (staging, *.vercel.app) and of anything
// behind the pre-launch wall (DR-044, DR-098).
export default async function robots(): Promise<MetadataRoute.Robots> {
  const env = serverEnv();
  const reqHeaders = await headers();
  const host = normalizeHost(reqHeaders.get("host") ?? "");
  const appHost = normalizeHost(new URL(env.APP_ORIGIN).hostname);
  const open =
    env.APP_ENV === "production" &&
    env.SITE_GATE === "off" &&
    (!host || host === appHost);
  return { rules: open ? { userAgent: "*", allow: "/", disallow: ["/staff", "/vendor", "/api/", "/login", "/account", "/orders"] } : { userAgent: "*", disallow: "/" } };
}
