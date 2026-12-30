import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_KIGALI_DELIVERY_PROMISE,
  promiseSentence,
} from "@/lib/delivery-promise";
import {
  can,
  capabilitiesOf,
  type Capability,
  type StaffRole,
} from "@/modules/staff/capabilities";

const PHASE1_CAPABILITIES = [
  "orders.read",
  "orders.readContact",
  "fulfillment.write",
  "delivery.override",
  "orders.cancel",
  "orders.payment",
  "orders.delete",
  "cancellation.request",
  "catalog.read",
  "catalog.write",
  "catalog.publish",
  "stock.adjust",
  "stock.import",
  "payments.read",
  "payments.reconcile",
  "refunds.request",
  "refunds.approve",
  "suppliers.read",
  "suppliers.write",
  "suppliers.settle",
  "access.reissue",
  "settings.read",
  "settings.write",
  "staff.manage",
  "audit.read",
] as const;

const PHASE2_CAPABILITIES = [
  "vendors.read",
  "vendors.readKyc",
  "vendors.approve",
  "vendors.configureCommercial",
  "vendors.close",
  "catalog.moderate",
  "payouts.read",
  "payouts.execute",
  "payouts.hold",
  "reviews.moderate",
  "neza.knowledgeWrite",
] as const;

const ALL_CAPABILITY_KEYS: Record<Capability, true> = {
  "orders.read": true,
  "orders.readContact": true,
  "fulfillment.write": true,
  "delivery.override": true,
  "orders.cancel": true,
  "orders.payment": true,
  "orders.delete": true,
  "cancellation.request": true,
  "catalog.read": true,
  "catalog.write": true,
  "catalog.publish": true,
  "stock.adjust": true,
  "stock.import": true,
  "payments.read": true,
  "payments.reconcile": true,
  "refunds.request": true,
  "refunds.approve": true,
  "suppliers.read": true,
  "suppliers.write": true,
  "suppliers.settle": true,
  "access.reissue": true,
  "settings.read": true,
  "settings.write": true,
  "staff.manage": true,
  "audit.read": true,
  "vendors.read": true,
  "vendors.readKyc": true,
  "vendors.approve": true,
  "vendors.configureCommercial": true,
  "vendors.close": true,
  "catalog.moderate": true,
  "payouts.read": true,
  "payouts.execute": true,
  "payouts.hold": true,
  "reviews.moderate": true,
  "neza.knowledgeWrite": true,
};

const EXPECTED_ALL_CAPABILITIES = Object.keys(ALL_CAPABILITY_KEYS) as Capability[];

const ALL_CAPABILITIES: readonly Capability[] = [
  ...PHASE1_CAPABILITIES,
  ...PHASE2_CAPABILITIES,
];

const EXPECTED_PHASE2_BY_ROLE: Record<StaffRole, readonly (typeof PHASE2_CAPABILITIES)[number][]> = {
  ADMIN: PHASE2_CAPABILITIES,
  OPERATIONS: [
    "vendors.read",
    "vendors.readKyc",
    "vendors.approve",
    "catalog.moderate",
    "reviews.moderate",
    "neza.knowledgeWrite",
  ],
  FINANCE: [
    "vendors.read",
    "payouts.read",
    "payouts.execute",
    "payouts.hold",
  ],
  SUPPORT: [
    "vendors.read",
    "reviews.moderate",
  ],
};

const EXPECTED_PHASE1_BY_ROLE: Record<StaffRole, readonly (typeof PHASE1_CAPABILITIES)[number][]> = {
  ADMIN: PHASE1_CAPABILITIES,
  OPERATIONS: [
    "orders.read",
    "orders.readContact",
    "fulfillment.write",
    "delivery.override",
    "orders.cancel",
    "orders.payment",
    "cancellation.request",
    "catalog.read",
    "catalog.write",
    "catalog.publish",
    "stock.adjust",
    "stock.import",
    "refunds.request",
    "suppliers.read",
    "access.reissue",
  ],
  FINANCE: [
    "orders.read",
    "payments.read",
    "payments.reconcile",
    "refunds.request",
    "refunds.approve",
    "suppliers.read",
    "suppliers.settle",
    "settings.read",
    "audit.read",
    "access.reissue",
  ],
  SUPPORT: [
    "orders.read",
    "orders.readContact",
    "cancellation.request",
    "refunds.request",
    "access.reissue",
  ],
};

function walkFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = path.join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      results.push(...walkFiles(fullPath));
    } else if (stat.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

describe("Phase 2 M0 staff RBAC capabilities", () => {
  it("covers every Capability in ADMIN with no duplicates", () => {
    const adminCaps = capabilitiesOf("ADMIN");
    expect(new Set(ALL_CAPABILITIES)).toEqual(new Set(EXPECTED_ALL_CAPABILITIES));
    expect(adminCaps).toHaveLength(EXPECTED_ALL_CAPABILITIES.length);
    expect(new Set(adminCaps).size).toBe(EXPECTED_ALL_CAPABILITIES.length);
    for (const cap of EXPECTED_ALL_CAPABILITIES) {
      expect(can("ADMIN", cap), `ADMIN should have ${cap}`).toBe(true);
    }
  });

  it("assigns the exact Phase 1 + Phase 2 capability matrix to every role", () => {
    const roles: StaffRole[] = ["ADMIN", "OPERATIONS", "FINANCE", "SUPPORT"];
    for (const role of roles) {
      const expected = [
        ...EXPECTED_PHASE1_BY_ROLE[role],
        ...EXPECTED_PHASE2_BY_ROLE[role],
      ];
      const actual = capabilitiesOf(role);
      expect(new Set(actual), `exact capability set for ${role}`).toEqual(
        new Set(expected),
      );
      expect(actual, `no duplicate capabilities for ${role}`).toHaveLength(
        expected.length,
      );
      for (const cap of PHASE2_CAPABILITIES) {
        const shouldAllow = EXPECTED_PHASE2_BY_ROLE[role].includes(cap);
        expect(can(role, cap), `${role} -> ${cap}`).toBe(shouldAllow);
      }
    }
  });

  it("enforces least privilege on sensitive Phase 2 capabilities (Review Focus #5)", () => {
    for (const role of ["OPERATIONS", "FINANCE", "SUPPORT"] as const) {
      expect(can(role, "vendors.configureCommercial")).toBe(false);
      // Closing a shop is final, so only an administrator may (DR-216); Operations suspends, an administrator closes.
      expect(can(role, "vendors.close")).toBe(false);
    }
    expect(can("FINANCE", "vendors.readKyc")).toBe(false);
    expect(can("FINANCE", "vendors.approve")).toBe(false);
    expect(can("FINANCE", "catalog.moderate")).toBe(false);
    expect(can("FINANCE", "reviews.moderate")).toBe(false);
    expect(can("FINANCE", "neza.knowledgeWrite")).toBe(false);

    expect(can("OPERATIONS", "payouts.read")).toBe(false);
    expect(can("OPERATIONS", "payouts.execute")).toBe(false);
    expect(can("OPERATIONS", "payouts.hold")).toBe(false);

    expect(can("SUPPORT", "vendors.readKyc")).toBe(false);
    expect(can("SUPPORT", "vendors.approve")).toBe(false);
    expect(can("SUPPORT", "catalog.moderate")).toBe(false);
    expect(can("SUPPORT", "payouts.read")).toBe(false);
    expect(can("SUPPORT", "payouts.execute")).toBe(false);
    expect(can("SUPPORT", "payouts.hold")).toBe(false);
    expect(can("SUPPORT", "neza.knowledgeWrite")).toBe(false);
  });
});

describe("Same-day Kigali delivery promise alignment (F2)", () => {
  it("exports DEFAULT_KIGALI_DELIVERY_PROMISE and formats it with promiseSentence", () => {
    expect(DEFAULT_KIGALI_DELIVERY_PROMISE).toBe("Same-day delivery in Kigali");
    expect(promiseSentence(DEFAULT_KIGALI_DELIVERY_PROMISE)).toBe(
      "Same-day delivery in Kigali.",
    );
    expect(promiseSentence(null)).toBeNull();
  });

  it("has zero hardcoded '3 hours' / '3 heures' strings in storefront copy, messages, pages, or components", () => {
    const repoRoot = process.cwd();
    const scanDirs = [
      path.join(repoRoot, "src", "content"),
      path.join(repoRoot, "src", "messages"),
      path.join(repoRoot, "src", "app", "(shop)"),
      path.join(repoRoot, "src", "app", "sell"),
      path.join(repoRoot, "src", "app", "vendor"),
      path.join(repoRoot, "src", "app", "staff"),
      path.join(repoRoot, "src", "components"),
      path.join(repoRoot, "src", "components", "vendor"),
      path.join(repoRoot, "src", "components", "staff"),
    ];
    const forbidden =
      /\b(?:3(?:\s|&nbsp;|-)*(?:hours?|hrs?)|three(?:\s|&nbsp;|-)*hours?|3(?:\s|&nbsp;|-)*heures?|trois(?:\s|&nbsp;|-)*heures?)\b/i;
    const files = scanDirs.flatMap((dir) => walkFiles(dir));
    expect(files.length).toBeGreaterThan(0);

    const hits: { file: string; match: string }[] = [];
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      const match = content.match(forbidden);
      if (match) {
        hits.push({
          file: path.relative(repoRoot, file),
          match: match[0],
        });
      }
    }
    expect(hits).toEqual([]);
  });
});

// ---- Mobile-native baseline and plain-English copy guard (Phase 2 M1, Task 8) ----------------

const repoRoot = process.cwd();
const read = (...parts: string[]) => readFileSync(path.join(repoRoot, ...parts), "utf8");
const isCss = (file: string) => file.endsWith(".css");
const isSource = (file: string) => /\.(?:tsx|ts)$/.test(file);
const relative = (file: string) => path.relative(repoRoot, file);

const SURFACE_DIRS = [
  path.join(repoRoot, "src", "app", "sell"),
  path.join(repoRoot, "src", "app", "vendor"),
  path.join(repoRoot, "src", "components", "vendor"),
  path.join(repoRoot, "src", "app", "staff", "(workspace)", "vendors"),
];
// Single files that belong to these screens although they live next to other staff screens.
const SURFACE_FILES = [path.join(repoRoot, "src", "components", "staff", "VendorDetailClient.tsx")];
const surfaceSources = () => [...SURFACE_DIRS.flatMap((dir) => walkFiles(dir)), ...SURFACE_FILES].filter(isSource);

const MOBILE_CSS_FILES = () => [
  path.join(repoRoot, "src", "app", "globals.css"),
  ...walkFiles(path.join(repoRoot, "src", "components", "staff")).filter(isCss),
  ...walkFiles(path.join(repoRoot, "src", "components", "vendor")).filter(isCss),
];

/** The body of every `@media (display-mode: standalone)` block, found by matching braces. */
function standaloneBlocks(css: string): string[] {
  const blocks: string[] = [];
  const marker = /@media\s*\(\s*display-mode\s*:\s*standalone\s*\)\s*\{/g;
  for (let match = marker.exec(css); match; match = marker.exec(css)) {
    let depth = 1;
    let index = marker.lastIndex;
    while (index < css.length && depth > 0) {
      if (css[index] === "{") depth += 1;
      else if (css[index] === "}") depth -= 1;
      index += 1;
    }
    blocks.push(css.slice(marker.lastIndex, index - 1));
  }
  return blocks;
}

describe("Mobile-native CSS baseline", () => {
  it("scans the staff and vendor style sheets as well as the global one", () => {
    const files = MOBILE_CSS_FILES().map(relative);
    expect(files).toContain(path.join("src", "app", "globals.css"));
    expect(files).toContain(path.join("src", "components", "staff", "Staff.module.css"));
    expect(files).toContain(path.join("src", "components", "vendor", "Vendor.module.css"));
  });

  it("uses 100dvh and never 100vh", () => {
    const hits = MOBILE_CSS_FILES().filter((file) => /\b100vh\b/.test(readFileSync(file, "utf8"))).map(relative);
    expect(hits).toEqual([]);
  });

  it("applies the safe-area insets everywhere, not only in an installed app", () => {
    for (const file of MOBILE_CSS_FILES()) {
      const css = readFileSync(file, "utf8");
      const gated = standaloneBlocks(css).filter((block) => block.includes("env(safe-area-inset-"));
      expect(gated, `${relative(file)} gates safe-area insets behind display-mode: standalone`).toEqual([]);
    }
    const globals = read("src", "app", "globals.css");
    const body = [...globals.matchAll(/(?:^|\n)body\s*\{([^}]*)\}/g)].map((match) => match[1]).join("\n");
    expect(body).toContain("env(safe-area-inset-left, 0px)");
    expect(body).toContain("env(safe-area-inset-right, 0px)");
    expect(body).toContain("env(safe-area-inset-bottom, 0px)");
    expect(body).toContain("env(safe-area-inset-top, 0px)");
  });

  it("keeps scrolling calm and anchors clear of the sticky header", () => {
    const globals = read("src", "app", "globals.css");
    expect(globals).toMatch(/html\s*\{[^}]*scroll-padding-block-start:\s*calc\(var\(--header-height, 64px\) \+ env\(safe-area-inset-top, 0px\) \+ 1rem\)/);
    expect(globals).toMatch(/html,\s*body\s*\{[^}]*overscroll-behavior-y:\s*contain/);
    expect(globals).toMatch(/button,\s*a,\s*\[role="button"\]\s*\{[^}]*touch-action:\s*manipulation/);
  });

  it("keeps form fields at 16 px on small and touch screens so iOS Safari does not zoom", () => {
    const globals = read("src", "app", "globals.css");
    expect(globals).toMatch(/@media \(max-width: 767px\)[^{]*\{[^@]*input:not\(\[type="checkbox"\], \[type="radio"\]\)[^{]*\{[^}]*font-size:\s*max\(16px, 1rem\)/);
    expect(globals).toMatch(/@media \(pointer: coarse\)[^{]*\{[^@]*input:not\(\[type="checkbox"\], \[type="radio"\]\)[^{]*\{[^}]*font-size:\s*max\(16px, 1rem\)/);
  });

  it("has no 'Swipe sideways' hint injected from CSS", () => {
    const hits = MOBILE_CSS_FILES().filter((file) => /swipe sideways/i.test(readFileSync(file, "utf8"))).map(relative);
    expect(hits).toEqual([]);
  });

  it("gives the small staff controls a 44 px touch target", () => {
    const css = read("src", "components", "staff", "Staff.module.css");
    for (const selector of [".compactBtn", ".presetButton", ".selectedChip", ".ticketRefLink"]) {
      const rule = new RegExp(`(?:^|\\n)${selector.replace(".", "\\.")}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? "";
      expect(rule, `${selector} rule`).toMatch(/min-height:\s*44px/);
      expect(rule, `${selector} rule`).toMatch(/min-width:\s*44px/);
    }
  });
});

describe("Vendor and staff vendor screens follow the house rules", () => {
  it("finds the new screens", () => {
    const files = surfaceSources().map(relative);
    expect(files).toContain(path.join("src", "app", "sell", "page.tsx"));
    expect(files).toContain(path.join("src", "components", "vendor", "SellWizard.tsx"));
    expect(files).toContain(path.join("src", "components", "vendor", "TurnstileWidget.tsx"));
  });

  it("never sets a style attribute, uses next/image, 100vh or a raw arrow in copy", () => {
    const hits: { file: string; problem: string }[] = [];
    for (const file of surfaceSources()) {
      const code = readFileSync(file, "utf8");
      if (/\bstyle\s*=\s*\{/.test(code) || /\bstyle\s*=\s*"/.test(code)) hits.push({ file: relative(file), problem: "style attribute" });
      if (/from\s+["']next\/(?:legacy\/)?image["']/.test(code)) hits.push({ file: relative(file), problem: "next/image" });
      if (/100vh/.test(code)) hits.push({ file: relative(file), problem: "100vh" });
      if (/[→⇒➜➔]/.test(code)) hits.push({ file: relative(file), problem: "raw arrow character" });
      if (/swipe sideways/i.test(code)) hits.push({ file: relative(file), problem: "Swipe sideways" });
    }
    expect(hits).toEqual([]);
  });

  it("does not show internal field names to people (slug, bps)", () => {
    const hits: { file: string; text: string }[] = [];
    const visibleText = /(?:label|title|help|placeholder|aria-label)="([^"]*)"|>([^<>{}\n]*[A-Za-z][^<>{}\n]*)</g;
    for (const file of surfaceSources().filter((f) => f.endsWith(".tsx"))) {
      const code = readFileSync(file, "utf8");
      for (const match of code.matchAll(visibleText)) {
        const text = match[1] ?? match[2] ?? "";
        if (/\b(?:slug|bps|bp)\b/i.test(text)) hits.push({ file: relative(file), text });
      }
    }
    expect(hits).toEqual([]);
  });

  it("injects the Turnstile script with the nonce of the live page and keeps a test-mode fallback", () => {
    const loader = read("src", "lib", "turnstile-script.ts");
    expect(loader).toMatch(/\.nonce\s*=/);
    expect(loader).toContain("script[nonce]");
    expect(loader).toContain("script.remove()");
    const code = read("src", "components", "vendor", "TurnstileWidget.tsx");
    expect(code).toContain("test-pass");
    expect(code).toContain("NEXT_PUBLIC_TURNSTILE_SITE_KEY");
    expect(code).toContain("loadTurnstileScript");
    // The size follows the real width of the frame (tests/unit/turnstile-widget.test.ts covers the behaviour);
    // the screen width is never sampled once.
    expect(code).toContain("mountTurnstile");
    expect(code).toContain("observeWidth");
    expect(code).not.toContain("matchMedia");
  });

  it("wraps long seller text in the workspace and reserves room for reviewed document pages", () => {
    // An 80-character shop name or a long review note must not push a 320 px screen sideways.
    const css = read("src", "components", "vendor", "Vendor.module.css");
    const content = css.slice(css.indexOf(".content {"), css.indexOf("}", css.indexOf(".content {")));
    expect(content).toContain("overflow-wrap: anywhere");
    expect(content).toContain("word-break: break-word");
    expect(css).toMatch(/\.content :is\(h1, h2[^)]*\) \{[^}]*overflow-wrap: anywhere/);
    // The reviewed page image keeps space while it loads (DECISION-LOG: images carry dimensions).
    const staff = read("src", "components", "staff", "VendorDetailClient.tsx");
    expect(staff).toMatch(/<img[\s\S]*?width=\{1200\}[\s\S]*?height=\{1600\}/);
  });

  it("never copies the per-request script nonce into what the server sends to the browser", () => {
    // A nonce passed down from the server can be one request older than the page on screen after a
    // soft navigation, which makes the browser refuse the Turnstile script.
    const hits: { file: string; problem: string }[] = [];
    for (const file of surfaceSources().filter((f) => f.endsWith(".tsx"))) {
      const code = readFileSync(file, "utf8");
      if (/x-nonce/.test(code)) hits.push({ file: relative(file), problem: "reads x-nonce" });
      if (/\bnonce\s*=\s*\{/.test(code) || /\bnonce\s*[:?]\s*(?:string|null)/.test(code)) hits.push({ file: relative(file), problem: "passes a nonce" });
    }
    expect(hits).toEqual([]);
  });

  it("uses a class that exists wherever the seller screens ask for the muted lead style", () => {
    const hits: { file: string; text: string }[] = [];
    for (const file of surfaceSources().filter((f) => f.endsWith(".tsx"))) {
      for (const match of readFileSync(file, "utf8").matchAll(/className="([^"]*)"/g)) {
        if (/(?:^|\s)lead(?:\s|$)/.test(match[1]!)) hits.push({ file: relative(file), text: match[0] });
      }
    }
    expect(hits).toEqual([]);
  });

  it("lets badges wrap instead of pushing a 320 px screen sideways", () => {
    for (const file of [path.join("src", "components", "vendor", "Vendor.module.css"), path.join("src", "components", "staff", "Vendors.module.css")]) {
      const css = read(...file.split(path.sep));
      const rule = /(?:^|\n)\.badge\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
      expect(rule, `${file} .badge`).not.toMatch(/white-space:\s*nowrap/);
      expect(rule, `${file} .badge`).toMatch(/max-width:\s*100%/);
      expect(rule, `${file} .badge`).toMatch(/overflow-wrap:\s*anywhere/);
    }
    const vendor = read("src", "components", "vendor", "Vendor.module.css");
    for (const selector of [".page", ".card", ".fieldset"]) {
      const rule = new RegExp(`(?:^|\\n)${selector.replace(".", "\\.")}\\s*\\{([^}]*)\\}`).exec(vendor)?.[1] ?? "";
      expect(rule, `${selector} rule`).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    }
  });

  it("gives the small actions on the seller screens a 44 px target", () => {
    const wizard = read("src", "components", "vendor", "SellWizard.tsx");
    expect(wizard).not.toMatch(/<button\b/);
    const css = read("src", "components", "vendor", "Vendor.module.css");
    const link = /(?:^|\n)\.actionLink\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(link).toMatch(/min-height:\s*44px|min-height:\s*var\(--control-min-hit-target\)/);
  });

  it("shows only safe text from a failed upload and tells a reviewer when a page would not load", () => {
    const upload = read("src", "lib", "vendor-upload.ts");
    expect(upload).toMatch(/window\.location\.origin/);
    const detail = read("src", "components", "staff", "VendorDetailClient.tsx");
    expect(detail).toContain("onError");
    const page = read("src", "app", "staff", "(workspace)", "vendors", "[sellerId]", "page.tsx");
    expect(page).toContain("payoutHoldActive");
  });
});
