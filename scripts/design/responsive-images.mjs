// Derive responsive copies only from the checked-in editorial/demo originals.
// Folders and their expected source counts are listed explicitly so an added or removed
// asset is a reviewed change: editorial art (17) and the marketplace design photos (47,
// DR-070) from the 28 November 2026 design.
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import sharp from "sharp";
const root = path.resolve(import.meta.dirname, "../..");
const folders = [
  { dir: "images/editorial", count: 17 },
  { dir: "images/marketplace", count: 47 },
];
const manifestFile = path.join(root, "src/lib/responsive-images.json");
const transform = {
  widths: [320, 480, 768],
  format: "webp",
  quality: 78,
  effort: 6,
  fit: "inside",
  withoutEnlargement: true,
};
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sources = [];
for (const folder of folders) {
  const names = (await fs.readdir(path.join(root, "public", folder.dir)))
    .filter((name) => name.endsWith(".webp"))
    .sort();
  if (names.length !== folder.count)
    throw new Error(
      `Review the source list before adding or removing assets in public/${folder.dir}.`,
    );
  for (const name of names) sources.push({ dir: folder.dir, name });
}
const total = sources.length;
const keyOf = (s) => `/${s.dir}/${s.name}`;
if (process.argv.includes("--check")) {
  const manifest = JSON.parse(await fs.readFile(manifestFile, "utf8"));
  if (
    JSON.stringify(manifest.transform) !== JSON.stringify(transform) ||
    Object.keys(manifest.images).length !== total
  )
    throw new Error(
      "Responsive image configuration changed; regenerate assets.",
    );
  for (const source of sources) {
    const image = manifest.images[keyOf(source)];
    if (
      !image ||
      hash(await fs.readFile(path.join(root, "public", source.dir, source.name))) !==
        image.sourceSha256 ||
      image.variants.length !== transform.widths.length
    )
      throw new Error(`Source image changed: ${keyOf(source)}`);
    for (const variant of image.variants)
      if (
        hash(await fs.readFile(path.join(root, "public", variant.url))) !==
        variant.sha256
      )
        throw new Error(`Responsive image changed: ${variant.url}`);
  }
  console.log(
    `Responsive image hashes match all ${total} sources and ${total * transform.widths.length} variants.`,
  );
} else {
  const images = {};
  for (const source of sources) {
    await fs.mkdir(path.join(root, "public", source.dir, "responsive"), {
      recursive: true,
    });
    const bytes = await fs.readFile(
      path.join(root, "public", source.dir, source.name),
    );
    const metadata = await sharp(bytes).metadata();
    const variants = [];
    for (const width of transform.widths) {
      const url = `/${source.dir}/responsive/${source.name.replace(/\.webp$/, "")}-${width}.webp`;
      const result = await sharp(bytes)
        .resize({ width, fit: "inside", withoutEnlargement: true })
        .webp({ quality: transform.quality, effort: transform.effort })
        .toBuffer({ resolveWithObject: true });
      await fs.writeFile(path.join(root, "public", url), result.data);
      variants.push({
        url,
        width: result.info.width,
        height: result.info.height,
        bytes: result.data.length,
        sha256: hash(result.data),
      });
    }
    images[keyOf(source)] = {
      width: metadata.width,
      height: metadata.height,
      bytes: bytes.length,
      sourceSha256: hash(bytes),
      variants,
    };
  }
  await fs.writeFile(
    manifestFile,
    JSON.stringify({ transform, images }, null, 2) + "\n",
  );
  console.log(
    `Generated ${total * transform.widths.length} responsive WebP copies; originals and provenance are unchanged.`,
  );
}
