"use client";

import type { ReactNode } from "react";
import { ButtonLink } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { businessContact } from "@/content/beautybox";
import { ApiError } from "@/lib/api-client";
import { signInHref } from "@/lib/shopper-account";
import { errorText } from "./CodeField";
import styles from "./Account.module.css";

export const sessionOver = (error: unknown) => error instanceof ApiError && error.reason === "SESSION_ENDED";

/** WhatsApp with the question already written, and the phone number for everybody else. */
export function ContactShop({ about }: { about: string }) {
  const digits = businessContact.phone.replace(/\D/g, "");
  return (
    <span className={styles.actions}>
      <a className={styles.inlineLink} href={`https://wa.me/${digits}?text=${encodeURIComponent(about)}`} target="_blank" rel="noopener noreferrer">
        Message us on WhatsApp
      </a>
      <a className={styles.inlineLink} href={`tel:+${digits}`}>
        Call {businessContact.phone}
      </a>
    </span>
  );
}

/** What went wrong, with a way on: a sign-in that ended is offered again, and the caller may add a contact. */
export function AccountError({ error, next, children }: { error: unknown; next: string; children?: ReactNode }) {
  if (!error) return null;
  const ended = sessionOver(error);
  return (
    <Notice
      tone="danger"
      role="alert"
      title={ended ? "You are signed out." : errorText(error)}
      actions={
        ended ? (
          <ButtonLink href={signInHref(next)} reload variant="secondary">
            Sign in again
          </ButtonLink>
        ) : null
      }
    >
      {ended ? <p>Sign in again to continue. Nothing was changed.</p> : children}
    </Notice>
  );
}
