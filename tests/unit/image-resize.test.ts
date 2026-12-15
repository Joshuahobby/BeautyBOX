import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  JPEG_QUALITY,
  MAX_EDGE,
  MAX_UPLOAD_BYTES,
  MIN_SOURCE_EDGE,
  UploadFileError,
  prepareUploadFile,
  prepareUploadFiles,
} from "@/lib/image-resize";

// The unit project runs in plain Node, so the browser pieces the resizer relies on (Image,
// object URLs, a canvas) are replaced with small recorders.

type Dimensions = { width: number; height: number };

type World = {
  dimensions: Map<string, Dimensions>;
  failing: Set<string>;
  created: string[];
  revoked: string[];
  decodeLog: string[];
  active: number;
  maxActive: number;
  canvases: { width: number; height: number; type?: string; quality?: number; drawn: boolean }[];
  encodedBytes: number;
};

let world: World;
const realCreateObjectURL = URL.createObjectURL;
const realRevokeObjectURL = URL.revokeObjectURL;

// The suite must not leave a fake URL behind for the next test file that runs in the same worker.
afterAll(() => {
  expect(URL.createObjectURL).toBe(realCreateObjectURL);
  expect(URL.revokeObjectURL).toBe(realRevokeObjectURL);
});

function fileOf(name: string, type: string, bytes: number) {
  return new File([new Uint8Array(bytes)], name, { type });
}

function install() {
  world = {
    dimensions: new Map(),
    failing: new Set(),
    created: [],
    revoked: [],
    decodeLog: [],
    active: 0,
    maxActive: 0,
    canvases: [],
    encodedBytes: 1_000,
  };

  // Spies, not a replaced global: they are put back after every test so no other suite sees them.
  vi.spyOn(URL, "createObjectURL").mockImplementation((file: Blob | MediaSource) => {
    const url = `blob:${(file as File).name}`;
    world.created.push(url);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
    world.revoked.push(url);
  });

  class FakeImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    naturalWidth = 0;
    naturalHeight = 0;
    private current = "";
    set src(url: string) {
      this.current = url;
      world.active += 1;
      world.maxActive = Math.max(world.maxActive, world.active);
      world.decodeLog.push(`start:${url}`);
      setTimeout(() => {
        world.active -= 1;
        world.decodeLog.push(`end:${url}`);
        const size = world.dimensions.get(url);
        if (world.failing.has(url) || !size) {
          this.onerror?.();
          return;
        }
        this.naturalWidth = size.width;
        this.naturalHeight = size.height;
        this.onload?.();
      }, 0);
    }
    get src() {
      return this.current;
    }
  }
  vi.stubGlobal("Image", FakeImage);

  vi.stubGlobal("document", {
    createElement: (tag: string) => {
      if (tag !== "canvas") throw new Error("only canvas is expected");
      const record = { width: 0, height: 0, type: undefined as string | undefined, quality: undefined as number | undefined, drawn: false };
      world.canvases.push(record);
      return {
        set width(value: number) {
          record.width = value;
        },
        get width() {
          return record.width;
        },
        set height(value: number) {
          record.height = value;
        },
        get height() {
          return record.height;
        },
        getContext: () => ({
          drawImage: () => {
            record.drawn = true;
          },
        }),
        toBlob: (callback: (blob: Blob | null) => void, type?: string, quality?: number) => {
          record.type = type;
          record.quality = quality;
          callback(new Blob([new Uint8Array(world.encodedBytes)], { type }));
        },
      };
    },
  });
}

beforeEach(install);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("limits", () => {
  it("keeps the agreed constants", () => {
    expect(MAX_EDGE).toBe(1600);
    expect(JPEG_QUALITY).toBe(0.86);
    expect(MAX_UPLOAD_BYTES).toBe(10_000_000);
    // The same minimum the media and identity-document uploads enforce on every edge.
    expect(MIN_SOURCE_EDGE).toBe(300);
  });
});

describe("prepareUploadFile validation", () => {
  it("rejects an empty file in plain words", async () => {
    await expect(prepareUploadFile(fileOf("empty.jpg", "image/jpeg", 0))).rejects.toThrowError(UploadFileError);
    await expect(prepareUploadFile(fileOf("empty.jpg", "image/jpeg", 0))).rejects.toThrow(/empty/i);
  });

  it("rejects a file type the server does not accept", async () => {
    await expect(prepareUploadFile(fileOf("notes.gif", "image/gif", 10))).rejects.toThrow(/JPEG, PNG, WebP or PDF/);
    await expect(prepareUploadFile(fileOf("notes.txt", "", 10))).rejects.toThrow(/JPEG, PNG, WebP or PDF/);
  });

  it("can restrict a call to images only (shop logo)", async () => {
    await expect(prepareUploadFile(fileOf("scan.pdf", "application/pdf", 10), { allowPdf: false })).rejects.toThrow(/JPEG, PNG or WebP/);
  });
});

describe("PDFs bypass the canvas", () => {
  it("returns a PDF at or under 10 MB untouched without decoding it", async () => {
    const pdf = fileOf("rdb.pdf", "application/pdf", 10_000_000);
    const result = await prepareUploadFile(pdf);
    expect(result).toBe(pdf);
    expect(world.created).toEqual([]);
    expect(world.canvases).toEqual([]);
    expect(world.decodeLog).toEqual([]);
  });

  it("refuses a PDF over 10 MB with a plain message and never decodes it", async () => {
    const pdf = fileOf("big.pdf", "application/pdf", 10_000_001);
    await expect(prepareUploadFile(pdf)).rejects.toThrow("Files must be 10 MB or smaller.");
    expect(world.created).toEqual([]);
    expect(world.canvases).toEqual([]);
  });
});

describe("image resizing", () => {
  it("scales a wide photo so its longest edge is 1600 and exports JPEG at 0.86", async () => {
    world.dimensions.set("blob:wide.png", { width: 3200, height: 1600 });
    const original = fileOf("wide.png", "image/png", 5_000);
    const result = await prepareUploadFile(original);
    expect(world.canvases).toHaveLength(1);
    expect(world.canvases[0]).toMatchObject({ width: 1600, height: 800, type: "image/jpeg", quality: 0.86, drawn: true });
    // The re-encoded copy (1,000 bytes) is smaller than the original (5,000 bytes), so it wins.
    expect(result).not.toBe(original);
    expect(result.type).toBe("image/jpeg");
    expect(result.name).toBe("wide.jpg");
    expect(result.size).toBe(1_000);
  });

  it("scales a tall photo on its height", async () => {
    world.dimensions.set("blob:tall.jpg", { width: 900, height: 2400 });
    await prepareUploadFile(fileOf("tall.jpg", "image/jpeg", 9_000));
    expect(world.canvases[0]).toMatchObject({ width: 600, height: 1600 });
  });

  it("returns the original when the re-encoded copy is not smaller", async () => {
    world.dimensions.set("blob:crisp.jpg", { width: 4000, height: 3000 });
    world.encodedBytes = 5_000;
    const original = fileOf("crisp.jpg", "image/jpeg", 5_000);
    expect(await prepareUploadFile(original)).toBe(original);
  });

  it("returns a photo that is already within 1600 pixels and 10 MB without re-encoding it", async () => {
    world.dimensions.set("blob:small.webp", { width: 1600, height: 1200 });
    const original = fileOf("small.webp", "image/webp", 3_000);
    expect(await prepareUploadFile(original)).toBe(original);
    expect(world.canvases).toEqual([]);
  });

  it("fails clearly when even the re-encoded copy is over 10 MB", async () => {
    world.dimensions.set("blob:huge.png", { width: 5000, height: 5000 });
    world.encodedBytes = 10_000_001;
    await expect(prepareUploadFile(fileOf("huge.png", "image/png", 10_000_001))).rejects.toThrow("Files must be 10 MB or smaller.");
  });

  it("uses the smaller re-encoded copy when the original is over 10 MB", async () => {
    world.dimensions.set("blob:raw.png", { width: 6000, height: 4000 });
    world.encodedBytes = 900_000;
    const result = await prepareUploadFile(fileOf("raw.png", "image/png", 12_000_000));
    expect(result.size).toBe(900_000);
    expect(result.type).toBe("image/jpeg");
  });
});

describe("server pixel limits", () => {
  // The server refuses an edge over 10,000 px or more than 40 million pixels, so a small file that
  // is huge in pixels must never be uploaded as it is, even when the 1600 px copy is not smaller.
  it("uses the scaled copy for an over-40-megapixel picture even when it is not smaller than the original", async () => {
    world.dimensions.set("blob:flat.png", { width: 8000, height: 6000 });
    world.encodedBytes = 6_000;
    const original = fileOf("flat.png", "image/png", 5_000);
    const result = await prepareUploadFile(original);
    expect(result).not.toBe(original);
    expect(result.type).toBe("image/jpeg");
    expect(world.canvases[0]).toMatchObject({ width: 1600, height: 1200 });
  });

  it("uses the scaled copy when one edge is over 10,000 pixels", async () => {
    // 12,000 x 3,000 scales to 1,600 x 400: both edges clear the 300 pixel minimum.
    world.dimensions.set("blob:strip.webp", { width: 12_000, height: 3_000 });
    world.encodedBytes = 4_000;
    const original = fileOf("strip.webp", "image/webp", 3_000);
    const result = await prepareUploadFile(original);
    expect(result).not.toBe(original);
    expect(result.name).toBe("strip.jpg");
    expect(world.canvases[0]).toMatchObject({ width: 1600, height: 400 });
  });

  it("still keeps the original when it is within the server limits and the copy is not smaller", async () => {
    world.dimensions.set("blob:ok.jpg", { width: 10_000, height: 4_000 });
    world.encodedBytes = 5_000;
    const original = fileOf("ok.jpg", "image/jpeg", 5_000);
    expect(await prepareUploadFile(original)).toBe(original);
  });

  it("rejects a picture that reports no size as unreadable", async () => {
    world.dimensions.set("blob:blank.png", { width: 0, height: 0 });
    await expect(prepareUploadFile(fileOf("blank.png", "image/png", 4_000))).rejects.toThrow(/could not be read/i);
    expect(world.revoked).toEqual(["blob:blank.png"]);
  });
});

describe("the 300 pixel minimum on every edge", () => {
  const tooSmall = /at least 300 pixels/i;

  it("refuses a picture with a short edge under 300 pixels before doing any work", async () => {
    world.dimensions.set("blob:thin.webp", { width: 1_200, height: 100 });
    await expect(prepareUploadFile(fileOf("thin.webp", "image/webp", 3_000))).rejects.toThrow(tooSmall);
    expect(world.canvases).toEqual([]);
    expect(world.revoked).toEqual(["blob:thin.webp"]);
  });

  it("accepts a picture whose short edge is exactly 300 pixels", async () => {
    world.dimensions.set("blob:edge.png", { width: 1_200, height: 300 });
    const original = fileOf("edge.png", "image/png", 3_000);
    expect(await prepareUploadFile(original)).toBe(original);
  });

  it("keeps a server-valid original when scaling would push the short edge under 300", async () => {
    // 4,000 x 600 would become 1,600 x 240, which the server refuses; the original is within every limit.
    world.dimensions.set("blob:banner.jpg", { width: 4_000, height: 600 });
    world.encodedBytes = 500;
    const original = fileOf("banner.jpg", "image/jpeg", 2_000_000);
    const result = await prepareUploadFile(original);
    expect(result).toBe(original);
    expect(world.canvases).toEqual([]);
  });

  it("explains an extreme shape when neither the original nor the scaled copy qualifies", async () => {
    // 12,000 x 400 is over the 10,000 pixel edge limit as it is, and 1,600 x 53 is under the minimum.
    world.dimensions.set("blob:ribbon.webp", { width: 12_000, height: 400 });
    await expect(prepareUploadFile(fileOf("ribbon.webp", "image/webp", 3_000))).rejects.toThrow(/too (long|stretched)|narrow/i);
    await expect(prepareUploadFile(fileOf("ribbon.webp", "image/webp", 3_000))).rejects.toThrowError(UploadFileError);
  });

  it("explains it too when the original is over 10 MB and scaling would go under 300", async () => {
    world.dimensions.set("blob:long.png", { width: 6_000, height: 800 });
    await expect(prepareUploadFile(fileOf("long.png", "image/png", 10_000_001))).rejects.toThrow(/too (long|stretched)|narrow/i);
  });

  it("never produces a file the server would refuse for size", async () => {
    // Over 40 megapixels with a moderate shape: scaled to 1,600 x 1,200, both edges are fine.
    world.dimensions.set("blob:wide.png", { width: 9_000, height: 6_000 });
    world.encodedBytes = 700_000;
    const result = await prepareUploadFile(fileOf("wide.png", "image/png", 700_001));
    expect(world.canvases[0]).toMatchObject({ width: 1_600, height: 1_067 });
    expect(Math.min(world.canvases[0]!.width, world.canvases[0]!.height)).toBeGreaterThanOrEqual(MIN_SOURCE_EDGE);
    expect(result.type).toBe("image/jpeg");
  });
});

describe("object URL clean-up", () => {
  it("revokes the object URL after a successful decode", async () => {
    world.dimensions.set("blob:ok.png", { width: 2000, height: 1000 });
    await prepareUploadFile(fileOf("ok.png", "image/png", 4_000));
    expect(world.created).toEqual(["blob:ok.png"]);
    expect(world.revoked).toEqual(["blob:ok.png"]);
  });

  it("revokes the object URL even when the image cannot be decoded", async () => {
    world.failing.add("blob:broken.jpg");
    await expect(prepareUploadFile(fileOf("broken.jpg", "image/jpeg", 4_000))).rejects.toThrow(/could not be read/i);
    expect(world.revoked).toEqual(["blob:broken.jpg"]);
  });
});

describe("prepareUploadFiles runs one file at a time", () => {
  it("decodes strictly in order, never two at once, and reports N / M", async () => {
    for (const name of ["a.png", "b.png", "c.png"]) world.dimensions.set(`blob:${name}`, { width: 2400, height: 1200 });
    const files = ["a.png", "b.png", "c.png"].map((name) => fileOf(name, "image/png", 4_000));
    const progress: [number, number][] = [];
    const result = await prepareUploadFiles(files, (done, total) => progress.push([done, total]));
    expect(result.map((file) => file.name)).toEqual(["a.jpg", "b.jpg", "c.jpg"]);
    expect(progress).toEqual([
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
    expect(world.maxActive).toBe(1);
    expect(world.decodeLog).toEqual([
      "start:blob:a.png", "end:blob:a.png",
      "start:blob:b.png", "end:blob:b.png",
      "start:blob:c.png", "end:blob:c.png",
    ]);
  });

  it("stops at the first bad file and does not touch the rest", async () => {
    world.dimensions.set("blob:one.png", { width: 2400, height: 1200 });
    world.failing.add("blob:two.png");
    world.dimensions.set("blob:three.png", { width: 2400, height: 1200 });
    const files = ["one.png", "two.png", "three.png"].map((name) => fileOf(name, "image/png", 4_000));
    await expect(prepareUploadFiles(files)).rejects.toThrowError(UploadFileError);
    expect(world.created).toEqual(["blob:one.png", "blob:two.png"]);
    expect(world.revoked).toEqual(["blob:one.png", "blob:two.png"]);
  });

  it("handles an empty list", async () => {
    expect(await prepareUploadFiles([])).toEqual([]);
  });
});
