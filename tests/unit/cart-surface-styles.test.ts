import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The header count is drawn from ::after content, so axe cannot test it (access-5). These
// checks read the stylesheets instead: the count must pass AA, and the arrival cue must
// stay still under reduced motion.

const read = (file: string) =>
  fs.readFile(path.resolve(process.cwd(), file), "utf8");

/** The declarations of the first rule whose selector is exactly `selector`. */
function ruleOf(css: string, selector: string): Record<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`(?:^|[}\\s,])${escaped}\\s*\\{([^}]*)\\}`, "m"));
  if (!match) throw new Error(`No rule for ${selector}`);
  return Object.fromEntries(
    match[1]!
      .split(";")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const at = line.indexOf(":");
        return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
      }),
  );
}

async function tokens(): Promise<Map<string, string>> {
  const css = await read("src/design/tokens.css");
  return new Map(
    [...css.matchAll(/(--[\w-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)].map((m) => [m[1]!, m[2]!]),
  );
}

function resolve(value: string, map: Map<string, string>): string {
  const token = value.match(/^var\((--[\w-]+)\)$/);
  const hex = token ? map.get(token[1]!) : value;
  if (!hex || !/^#[0-9a-fA-F]{6}$/.test(hex)) throw new Error(`Not a colour: ${value}`);
  return hex;
}

function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** The stylesheet with every block inside the given at-rule removed. */
function without(css: string, atRule: string): string {
  let out = "";
  let i = 0;
  while (i < css.length) {
    const start = css.indexOf(atRule, i);
    if (start === -1) return out + css.slice(i);
    out += css.slice(i, start);
    let depth = 0;
    let j = css.indexOf("{", start);
    for (; j < css.length; j += 1) {
      if (css[j] === "{") depth += 1;
      if (css[j] === "}") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    i = j + 1;
  }
  return out;
}

describe("header cart count", () => {
  it("passes AA contrast (4.5:1) and is still drawn from data-count", async () => {
    const css = await read("src/components/layout/Layout.module.css");
    const map = await tokens();
    const badge = ruleOf(css, ".cartBadge");
    const ratio = contrast(resolve(badge.color!, map), resolve(badge.background!, map));
    expect(ratio).toBeGreaterThanOrEqual(4.5);
    expect(ruleOf(css, ".cartBadge::after").content).toBe("attr(data-count)");
  });

  it("the old white on coral pairing would fail this check", () => {
    expect(contrast("#ffffff", "#e2614e")).toBeLessThan(4.5);
  });
});

describe("Neza chat cart chip", () => {
  it("shows a count that passes AA contrast", async () => {
    const css = await read("src/components/neza/NezaChat.module.css");
    const map = await tokens();
    const count = ruleOf(css, ".cartChipCount");
    const ratio = contrast(resolve(count.color!, map), resolve(count.background!, map));
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  });

  it("is a full-size tap target that only shows where the chat fills the screen", async () => {
    const css = await read("src/components/neza/NezaChat.module.css");
    expect(ruleOf(css, ".cartChip").display).toBe("none");
    const phones = css.slice(css.indexOf("@media (max-width: 650px)"));
    expect(phones).toMatch(/\.cartChip\s*\{[^}]*display:\s*grid/);
  });
});

describe("arrival cue styles", () => {
  it("bumps to about 1.15 with a ring, and only when motion is allowed", async () => {
    const css = await read("src/components/cart/ArrivalCue.module.css");
    expect(css).toMatch(/scale\(1\.15\)/);
    const reducedSafe = without(css, "@media (prefers-reduced-motion: no-preference)");
    expect(reducedSafe).not.toMatch(/animation\s*:/);
    expect(reducedSafe).not.toMatch(/transition\s*:/);
  });

  it("shows a still ring under reduced motion: no animation, transition or transform", async () => {
    const css = await read("src/components/cart/ArrivalCue.module.css");
    const still = ruleOf(css, ".still::after");
    expect(still.opacity).toBe("1");
    expect(Object.keys(still)).not.toContain("animation");
    expect(Object.keys(still)).not.toContain("transition");
    expect(Object.keys(still)).not.toContain("transform");
  });
});
