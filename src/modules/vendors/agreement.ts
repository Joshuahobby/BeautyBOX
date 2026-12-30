import "server-only";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { SELLER_AGREEMENT } from "@/content/seller-agreement";
import type { SellerAgreement } from "@/lib/seller-agreement";
import { serverEnv } from "@/server/env";
import { AGREEMENT_VERSION } from "@/server/http/vendor-schemas";

const agreement = z.strictObject({
  version: z.string().min(1),
  title: z.string().min(1),
  sections: z.array(z.strictObject({ heading: z.string().min(1), paragraphs: z.array(z.string().min(1)).min(1) })).min(1),
});

/**
 * The Seller Agreements that can be accepted, each under its version. A new version is added here and
 * AGREEMENT_VERSION moves to it; the earlier text stays so that what a seller accepted can be read again.
 * The text of 2026-12-v1 is a draft until the founder has approved it and counsel has reviewed it
 * (docs/legal/SELLER-AGREEMENT-REVIEW.md); it does not open applications by itself, because
 * vendorSignupEnabled stays off until the founder switches it on.
 */
const PUBLISHED: readonly SellerAgreement[] = [SELLER_AGREEMENT];

/** The published text for the version applications are accepted against, or null. */
export function publishedAgreement(): SellerAgreement | null {
  // env.ts allows the test file only with APP_ENV=test.
  const testFile = serverEnv().SELLER_AGREEMENT_TEST_FILE;
  const texts = testFile
    ? [agreement.parse(JSON.parse(fs.readFileSync(path.resolve(/*turbopackIgnore: true*/ process.cwd(), testFile), "utf8")))]
    : PUBLISHED;
  return texts.find((text) => text.version === AGREEMENT_VERSION) ?? null;
}
