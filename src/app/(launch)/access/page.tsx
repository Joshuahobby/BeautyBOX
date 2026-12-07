import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { messages } from "@/messages";
import { serverEnv } from "@/server/env";
import { normalizeHost, safeNextPath } from "@/server/site-gate";
import { BrandStage, Eyebrow, Headline, LaunchFrame } from "../LaunchParts";
import { AccessForm } from "./AccessForm";
import styles from "../Launch.module.css";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: messages.access.metaTitle, robots: { index: false, follow: false } };

type SearchParams = Promise<{ next?: string | string[] }>;

// Pre-launch access code (DR-044). The code is checked on the server; a correct one sets a
// cookie for 30 days and returns the visitor to the page they asked for. Once the production
// wall is off (DR-098), old /access links redirect straight to the requested page.
export default async function AccessPage({ searchParams }: { searchParams: SearchParams }) {
  const next = (await searchParams).next;
  const target = safeNextPath(Array.isArray(next) ? next[0] : next);
  const env = serverEnv();
  const requestHeaders = await headers();
  const host = normalizeHost(requestHeaders.get("host") ?? "");
  const holding = env.HOLDING_HOSTS?.split(",").some((h) => normalizeHost(h) === host) ?? false;
  if (!holding && env.APP_ENV === "production" && env.SITE_GATE === "off") redirect(target);
  const t = messages.access;
  return (
    <LaunchFrame linkHome footer={<a href="/launching-soon">{t.back}</a>}>
      <section className={styles.hero} aria-labelledby="access-heading">
        <div className={styles.copy}>
          <Eyebrow>{t.eyebrow}</Eyebrow>
          <Headline id="access-heading">{t.heading}</Headline>
          <p className={styles.lede}>{t.intro}</p>
          <div className={styles.card}>
            <AccessForm next={target} />
          </div>
        </div>

        <BrandStage />
      </section>
    </LaunchFrame>
  );
}
