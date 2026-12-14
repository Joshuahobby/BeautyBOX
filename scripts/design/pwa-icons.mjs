import sharp from "sharp";
import { readFile } from "node:fs/promises";

// Rasterize the existing artwork with padding for phone launchers that crop to a circle.
const artwork = await readFile("src/app/icon.svg");
for (const [file, size, inset] of [
  ["icon-192", 192, 8],
  ["icon-512", 512, 20],
  ["maskable", 512, 90],
  ["apple-touch-icon", 180, 9],
]) {
  const mark = await sharp(artwork, { density: 400 })
    .resize(size - 2 * inset)
    .png()
    .toBuffer();
  await sharp({
    create: { width: size, height: size, channels: 3, background: "#FCF6F1" },
  })
    .composite([{ input: mark, top: inset, left: inset }])
    .png()
    .toFile("public/pwa/" + file + ".png");
}
