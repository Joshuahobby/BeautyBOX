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
      path.join(repoRoot, "src", "components"),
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
