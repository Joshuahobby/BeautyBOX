"use client";

import { Dialog } from "radix-ui";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { AGREEMENT_NOT_PUBLISHED, AGREEMENT_SUMMARY, type SellerAgreement } from "@/lib/seller-agreement";
import styles from "./Vendor.module.css";

/**
 * The Seller Agreement on the last step: the main points, the full text in a window over the
 * application (nothing typed is lost and focus returns to the button), and the tick to accept it.
 * While no reviewed text is published there is nothing to accept, and the screen says so.
 */
export function SellerAgreementPanel({
  agreement,
  agreed,
  onAgreedChange,
}: {
  agreement: SellerAgreement | null;
  agreed: boolean;
  onAgreedChange: (agreed: boolean) => void;
}) {
  return (
    <section className={styles.agreement} aria-labelledby="sell-agreement-heading">
      <h3 id="sell-agreement-heading" className={styles.subheading}>Seller Agreement: the main points</h3>
      <ul className={styles.list}>
        {AGREEMENT_SUMMARY.map((point) => (
          <li key={point}>{point}</li>
        ))}
      </ul>
      {agreement ? null : (
        <Notice tone="warning" title={AGREEMENT_NOT_PUBLISHED} role="status">
          <p>You can finish the other steps now. Your progress is kept.</p>
        </Notice>
      )}

      <Dialog.Root>
        <Dialog.Trigger asChild>
          <Button variant="secondary">Read full Seller Agreement</Button>
        </Dialog.Trigger>
        <Dialog.Portal>
          <Dialog.Overlay className={styles.dialogOverlay} />
          <Dialog.Content className={styles.dialog} aria-describedby="seller-agreement-about">
            <Dialog.Title className="section-title">{agreement?.title ?? "Seller Agreement"}</Dialog.Title>
            <p id="seller-agreement-about" className={styles.lead}>
              {agreement ? `Version ${agreement.version}.` : AGREEMENT_NOT_PUBLISHED}
            </p>
            {agreement?.sections.map((section) => (
              <div key={section.heading} className={styles.stack}>
                <h4 className={styles.subheading}>{section.heading}</h4>
                {section.paragraphs.map((paragraph) => (
                  <p key={paragraph}>{paragraph}</p>
                ))}
              </div>
            ))}
            <Dialog.Close asChild>
              <Button variant="secondary">Close</Button>
            </Dialog.Close>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <label className={styles.bigChoice}>
        <input
          type="checkbox"
          id="sell-agreement"
          checked={Boolean(agreement) && agreed}
          disabled={!agreement}
          onChange={(e) => onAgreedChange(e.target.checked)}
        />
        <span>
          {agreement
            ? `I have read and I accept the BeautyBOX Seller Agreement (version ${agreement.version}).`
            : "Accepting the Seller Agreement is not available yet."}
        </span>
      </label>
    </section>
  );
}
