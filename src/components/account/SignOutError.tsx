"use client";

import { Notice } from "@/components/ui/Notice";
import { SignOutFailed } from "./AccountProvider";
import { errorText } from "./CodeField";

/** Why the sign-out did not work, and whether this device is still signed in. */
export function SignOutError({ error }: { error: unknown }) {
  if (!error) return null;
  const failed = error instanceof SignOutFailed ? error : null;
  return (
    <Notice tone="danger" title={errorText(failed ? failed.reason : error)} role="alert">
      {failed?.body ? <p>{failed.body}</p> : null}
    </Notice>
  );
}
