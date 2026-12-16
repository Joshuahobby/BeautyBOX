import "server-only";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { SellerAgreement } from "@/lib/seller-agreement";
import { serverEnv } from "@/server/env";
import { AGREEMENT_VERSION } from "@/server/http/vendor-schemas";

const agreement = z.strictObject({
  version: z.string().min(1),
  title: z.string().min(1),
  sections: z.array(z.strictObject({ heading: z.string().min(1), paragraphs: z.array(z.string().min(1)).min(1) })).min(1),
});

/**
 * Publishing the Seller Agreement means adding the founder- and counsel-approved text here, under
 * AGREEMENT_VERSION. Until then the list is empty and no application can be sent.
 */
const PUBLISHED: readonly SellerAgreement[] = [];

/** The published text for the version applications are accepted against, or null. */
export function publishedAgreement(): SellerAgreement | null {
  // env.ts allows the test file only with APP_ENV=test.
  const testFile = serverEnv().SELLER_AGREEMENT_TEST_FILE;
  const texts = testFile
    ? [agreement.parse(JSON.parse(fs.readFileSync(path.resolve(/*turbopackIgnore: true*/ process.cwd(), testFile), "utf8")))]
    : PUBLISHED;
  return texts.find((text) => text.version === AGREEMENT_VERSION) ?? null;
}
