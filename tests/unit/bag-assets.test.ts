import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { BAG_ASSETS } from "@/design/bag/geometry";

const bagDir = path.resolve(process.cwd(), "src/design/bag");

describe("BeautyBOX boutique bag assets", () => {
  it("provides pixel-aligned 640x640 transparent WebP back and front layers within 80 KB combined", async () => {
    const backPath = path.join(bagDir, "bag-back.webp");
    const frontPath = path.join(bagDir, "bag-front.webp");

    const [backBytes, frontBytes] = await Promise.all([
      fs.readFile(backPath),
      fs.readFile(frontPath),
    ]);

    const [backMeta, frontMeta] = await Promise.all([
      sharp(backBytes).metadata(),
      sharp(frontBytes).metadata(),
    ]);

    expect(backMeta.format).toBe("webp");
    expect(frontMeta.format).toBe("webp");
    expect(backMeta.width).toBe(640);
    expect(backMeta.height).toBe(640);
    expect(frontMeta.width).toBe(640);
    expect(frontMeta.height).toBe(640);
    expect(backMeta.hasAlpha).toBe(true);
    expect(frontMeta.hasAlpha).toBe(true);
    expect(backBytes.byteLength + frontBytes.byteLength).toBeLessThanOrEqual(
      81_920,
    );
  });

  it("exports valid mouth geometry bounds and clip-path polygon matching the artwork", () => {
    expect(BAG_ASSETS.width).toBe(640);
    expect(BAG_ASSETS.height).toBe(640);
    expect(BAG_ASSETS.mouthCenterXRatio).toBeGreaterThan(0.2);
    expect(BAG_ASSETS.mouthCenterXRatio).toBeLessThan(0.8);
    expect(BAG_ASSETS.mouthTopYRatio).toBeGreaterThan(0.15);
    expect(BAG_ASSETS.mouthTopYRatio).toBeLessThan(
      BAG_ASSETS.interiorBottomYRatio,
    );
    expect(BAG_ASSETS.interiorBottomYRatio).toBeLessThan(0.95);
    expect(BAG_ASSETS.clipPolygon).toMatch(/^polygon\(.+\)$/);
    // Upper and side flight bounds extend beyond the 176px bag box so cards arc across the viewport.
    expect(BAG_ASSETS.clipPolygon).toContain("-100vw -100vh");
    expect(BAG_ASSETS.clipPolygon).toContain("100vw -100vh");
  });

  it("keeps BagDropOverlay.module.css clip-path in exact sync with BAG_ASSETS.clipPolygon", async () => {
    const css = await fs.readFile(
      path.resolve(process.cwd(), "src/components/cart/BagDropOverlay.module.css"),
      "utf8",
    );
    const match = css.match(/clip-path:\s*(polygon\([^;]+\));/);
    expect(match).not.toBeNull();
    const normalize = (s: string) => s.replace(/\s+/g, " ").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")").trim();
    expect(normalize(match![1]!)).toBe(normalize(BAG_ASSETS.clipPolygon));
  });
});
