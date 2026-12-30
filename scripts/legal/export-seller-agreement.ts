// Writes the Seller Agreement as a readable page: npm run agreement:export
// Run it after any change to src/content/seller-agreement.ts. tests/unit/seller-agreement.test.ts fails while
// the file is out of date.
import fs from "node:fs";
import path from "node:path";
import { SELLER_AGREEMENT } from "../../src/content/seller-agreement";
import { agreementToMarkdown } from "../../src/lib/seller-agreement";

const file = path.resolve(process.cwd(), "docs/legal", `SELLER-AGREEMENT-${SELLER_AGREEMENT.version}.md`);
fs.writeFileSync(file, agreementToMarkdown(SELLER_AGREEMENT), "utf8");
console.log("Wrote " + path.relative(process.cwd(), file));
