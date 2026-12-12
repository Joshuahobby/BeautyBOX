import { createHash } from "node:crypto";

/**
 * Fingerprints for Neza's reviewed answers. A reviewed EN/FR pair is bound to the exact
 * authoritative passage it was written against, and a translated free-text setting is
 * bound to the exact English value. A change to either makes the reviewed text stale.
 *
 * Pure and dependency-free so a script, a test and the server resolver all compute the
 * same value.
 */

export type PolicySection = { heading: string; paragraphs: readonly string[] };
export type PolicyDocument = { title: string; sections: readonly PolicySection[] };

/** Same text, any spacing: NFC, runs of whitespace collapsed, ends trimmed. */
export function normalizeText(text: string): string {
  return text.normalize("NFC").replace(/\s+/g, " ").trim();
}

/** 128-bit prefix of SHA-256, hex. Enough to detect an edit; not a security boundary. */
export function fingerprintText(text: string): string {
  return createHash("sha256").update(normalizeText(text)).digest("hex").slice(0, 32);
}

/**
 * The text a pair's fingerprint covers: the named sections, in the order named.
 * `ignore` strings (the static contact-hours boilerplate that policies.ts interpolates
 * into some passages) are replaced by a fixed marker, so that boilerplate neither
 * invalidates a pair nor can leak into an answer through the passage. Returns null when
 * any named section no longer exists.
 */
export function passageText(
  policy: PolicyDocument | undefined,
  headings: readonly string[],
  ignore: readonly string[] = [],
): string | null {
  if (!policy) return null;
  const parts: string[] = [];
  for (const heading of headings) {
    const section = policy.sections.find((s) => s.heading === heading);
    if (!section) return null;
    parts.push([section.heading, ...section.paragraphs].join("\n"));
  }
  let text = parts.join("\n\n");
  for (const boilerplate of ignore) {
    if (boilerplate) text = text.split(boilerplate).join("[excluded-boilerplate]");
  }
  return text;
}

export function passageFingerprint(
  policy: PolicyDocument | undefined,
  headings: readonly string[],
  ignore: readonly string[] = [],
): string | null {
  const text = passageText(policy, headings, ignore);
  return text === null ? null : fingerprintText(text);
}
