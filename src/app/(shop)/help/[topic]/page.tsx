import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { Notice } from "@/components/ui/Notice";
import { policyFor } from "@/content/policies";
import { messages } from "@/messages";
import { currentSettings } from "@/modules/settings/settings";
import { serverEnv } from "@/server/env";
import { DeliveryDetails } from "../DeliveryDetails";
import styles from "../help.module.css";

export const dynamic = "force-dynamic";

type Params = Promise<{ topic: string }>;

export async function generateMetadata({
  params,
}: {
  params: Params;
}): Promise<Metadata> {
  const policy = policyFor((await params).topic);
  return { title: policy?.title ?? messages.errors.notFoundTitle };
}

// U15: policies. Drafts are clearly labelled outside production; in production an
// unapproved policy is not presented as published (checkout stays closed anyway).
export default async function PolicyPage({ params }: { params: Params }) {
  const topic = (await params).topic;
  if (!policyFor(topic)) notFound();
  const settings = await currentSettings().catch(() => null);
  // What accounts, return requests and reviews add to a policy is shown only while they are on (DR-199, DR-203, DR-204).
  const policy = policyFor(topic, {
    accounts: settings?.shopperAccountsEnabled === true, returnRequests: settings?.returnRequestsEnabled === true, reviews: settings?.reviewsEnabled === true,
  })!;
  const approved = settings?.policiesApproved === true;
  const production = serverEnv().APP_ENV === "production";

  return (
    <div className="container page u-max-712">
      <article className="stack-5">
        <div className={styles.policyTopNav}>
          <Link href="/help" className={styles.backPill}>
            <ArrowLeft size={16} aria-hidden="true" />
            <span>Help &amp; FAQ</span>
          </Link>
        </div>

        <header className={styles.headerBanner}>
          <div className={styles.headerMain}>
            <h1 className={styles.headerTitle}>{policy.title}</h1>
          </div>
        </header>

        {!approved && production ? (
          <Notice title="This policy is being finalised and will be published before ordering opens." />
        ) : (
          <>
            {!approved ? (
              <Notice tone="warning" title={messages.demo.draftPolicy} />
            ) : null}
            {topic === "delivery-returns" && (
              <DeliveryDetails settings={settings} />
            )}
            {policy.sections.map((section) => (
              <section
                key={section.heading}
                lang={section.language}
                id={section.language ? "mobile-" + section.language : undefined}
                className={styles.topicSheet}
              >
                <h2 className={styles.sheetTitle}>{section.heading}</h2>
                {section.paragraphs.map((p) => (
                  <p key={p.slice(0, 40)}>{p}</p>
                ))}
              </section>
            ))}
          </>
        )}
      </article>
    </div>
  );
}
