import type { Metadata } from "next";
import Link from "next/link";
import { InstallHelp } from "@/components/pwa/Mobile";
import { Mail, MessageCircle, Phone } from "lucide-react";
import { Notice } from "@/components/ui/Notice";
import { beautybox, helpTopics } from "@/content/beautybox";
import { messages } from "@/messages";
import { currentSettings } from "@/modules/settings/settings";
import { DeliveryDetails } from "./DeliveryDetails";
import { FaqAccordion } from "./FaqAccordion";
import styles from "./help.module.css";

export const metadata: Metadata = { title: "Help" };
export const dynamic = "force-dynamic";

type SupportContact = { phone?: string; email?: string; hours?: string };

// U14 / DR-087: FAQ accordion, help topics and the approved support channel.
// Until supportContact is set in settings, no unconfirmed contact is rendered.
export default async function HelpPage() {
  const settings = await currentSettings().catch(() => null);
  const contact = (settings?.supportContact ?? null) as SupportContact | null;
  const digits = contact?.phone ? contact.phone.replace(/\D/g, "") : "";

  return (
    <div className="container page u-max-820">
      <div className="stack-5">
        <header className={styles.headerBanner}>
          <div className={styles.headerMain}>
            <h1 className={styles.headerTitle}>{messages.support.heading}</h1>
            <p className={styles.headerSub}>
              Frequently asked questions, Kigali delivery guidance and support
              for BeautyBOX orders.
            </p>
          </div>
          <div className={styles.headerActions}>
            <Link href="/order-access" className={styles.trackPill}>
              Track an order
            </Link>
          </div>
        </header>

        <InstallHelp />
        <FaqAccordion deliveryPromise={settings?.deliveryPromise ?? null} accounts={settings?.shopperAccountsEnabled === true} />

        <section className="stack-3" aria-labelledby="topics">
          <h2 id="topics" className="section-title">
            {messages.support.topics}
          </h2>
          <ul className={styles.topicLinks}>
            {helpTopics.map((topic) => (
              <li key={topic.id}>
                <a href={`#${topic.id}`}>{topic.title}</a>
              </li>
            ))}
          </ul>
        </section>

        <section
          className={styles.contactSheet}
          aria-labelledby="contact"
        >
          <h2 id="contact" className={styles.sheetTitle}>
            {messages.support.contact}
          </h2>
          {contact && (contact.phone || contact.email) ? (
            <div className={styles.contactRows}>
              {contact.phone ? (
                <div className={styles.contactRow}>
                  <span className={styles.contactIcon} aria-hidden="true">
                    <MessageCircle size={18} />
                  </span>
                  <div className={styles.contactInfo}>
                    <strong>BeautyBOX Support (WhatsApp &amp; Phone)</strong>
                    <span>
                      {contact.phone}
                      {contact.hours ? ` · ${contact.hours}` : ""}
                    </span>
                  </div>
                  <div className={styles.contactButtons}>
                    {digits ? (
                      <a
                        href={`https://wa.me/${digits}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={styles.contactAction}
                      >
                        WhatsApp support
                      </a>
                    ) : null}
                    <a
                      href={`tel:${contact.phone}`}
                      className={styles.contactAction}
                    >
                      <Phone size={15} aria-hidden="true" />
                      <span>{contact.phone}</span>
                    </a>
                  </div>
                </div>
              ) : null}

              {contact.email ? (
                <div className={styles.contactRow}>
                  <span className={styles.contactIcon} aria-hidden="true">
                    <Mail size={18} />
                  </span>
                  <div className={styles.contactInfo}>
                    <strong>E-mail support</strong>
                    <span>{contact.email}</span>
                  </div>
                  <div className={styles.contactButtons}>
                    <a
                      href={`mailto:${contact.email}`}
                      className={styles.contactAction}
                    >
                      {contact.email}
                    </a>
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            <Notice tone="warning" title={messages.support.contactPending} />
          )}
          <p className="label-text muted">{messages.support.safety}</p>
        </section>

        {helpTopics.map((topic) => (
          <section
            key={topic.id}
            id={topic.id}
            className={`${styles.topicSheet} ${styles.topic}`}
            aria-labelledby={`${topic.id}-heading`}
          >
            <h2 id={`${topic.id}-heading`} className={styles.sheetTitle}>
              {topic.title}
            </h2>
            {topic.id === "delivery-help" && (
              <DeliveryDetails settings={settings} />
            )}
            {topic.paragraphs.map((paragraph) => (
              <p key={paragraph}>{paragraph}</p>
            ))}
            <Link href={topic.policy} className={styles.policyLink}>
              {topic.policyLabel}
            </Link>
          </section>
        ))}

        <section
          className={styles.topicSheet}
          aria-labelledby="help-location"
        >
          <h2 id="help-location" className={styles.sheetTitle}>
            {beautybox.locationHeading}
          </h2>
          <p>
            <strong>{beautybox.location}</strong>
          </p>
          <p>{beautybox.locationBody}</p>
        </section>

        <section className={styles.topicSheet} aria-labelledby="policies">
          <h2 id="policies" className={styles.sheetTitle}>
            Policies
          </h2>
          <ul className={styles.policyList}>
            <li>
              <Link href="/help/delivery-returns">
                {messages.footer.deliveryReturns}
              </Link>
            </li>
            <li>
              <Link href="/help/terms">{messages.footer.terms}</Link>
            </li>
            <li>
              <Link href="/help/privacy">{messages.footer.privacy}</Link>
            </li>
          </ul>
        </section>
      </div>
    </div>
  );
}
