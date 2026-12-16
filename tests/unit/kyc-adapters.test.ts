import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import sharp from "sharp";
import { HttpPdfFlattenerAdapter } from "@/adapters/pdf/http";
import { pdfFlattenerAdapter } from "@/adapters/registry";
import { SupabaseKycStorage } from "@/adapters/storage/supabase-kyc";
import { resetServerEnvForTests, serverEnv } from "@/server/env";

afterEach(() => {
  vi.unstubAllEnvs();
  resetServerEnvForTests();
});

function configure(extra: Record<string, string> = {}) {
  for (const [name, value] of Object.entries({
    APP_ENV: "local", APP_ORIGIN: "https://shop.example", DATABASE_URL: "postgres://localhost:55346/beautybox_test",
    DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"), TOKEN_HASH_SECRET: "t".repeat(40), WORKER_SECRET: "w".repeat(40),
    PAYMENT_PROVIDER: "fake", ROUTING_PROVIDER: "fake", SMS_PROVIDER: "disabled", ...extra,
  })) vi.stubEnv(name, value);
  resetServerEnvForTests();
}

const input = { pdfBytes: Buffer.from("%PDF-1.7"), timeoutMs: 15_000, maxPages: 10, maxPixelsPerPage: 40_000_000 };
const url = "https://flatten.example/convert";

it("defaults to isolated storage and a synthetic raster locally, but fails closed on production use", async () => {
  configure();
  expect(serverEnv()).toMatchObject({
    SUPABASE_KYC_QUARANTINE_BUCKET: "kyc-quarantine", SUPABASE_KYC_REVIEWED_BUCKET: "kyc-reviewed", PDF_FLATTENER_PROVIDER: "fake",
  });
  const pages = await pdfFlattenerAdapter().flattenPdf(input);
  expect((await sharp(pages[0]).metadata()).format).toBe("png");
  configure({
    APP_ENV: "production", APP_ORIGIN: "https://beautyboxmarket.com", ROUTING_PROVIDER: "bands",
    PAYMENT_PROVIDER: "pawapay", PAWAPAY_MODE: "production", PAWAPAY_API_TOKEN: "token",
    DATABASE_SSL: "verify", DATABASE_SSL_CA: "fake-ca", MEDIA_STORAGE: "supabase",
    NEXT_PUBLIC_SUPABASE_URL: "https://ref.supabase.co", SUPABASE_SECRET_KEY: "sb_secret_x",
  });
  expect(serverEnv().PDF_FLATTENER_PROVIDER).toBe("fake");
  expect(() => pdfFlattenerAdapter()).toThrowError(expect.objectContaining({ httpStatus: 503 }));
});

it("requires HTTPS and secret for HTTP, and rejects bucket aliasing", () => {
  configure({ SUPABASE_KYC_REVIEWED_BUCKET: "product-photos" });
  expect(() => serverEnv()).toThrow(/KYC/);
  configure({ SUPABASE_KYC_REVIEWED_BUCKET: "kyc-quarantine" });
  expect(() => serverEnv()).toThrow(/KYC/);
  configure({ SUPABASE_KYC_REVIEWED_BUCKET: "kyc-reviewed", PDF_FLATTENER_PROVIDER: "http" });
  expect(() => serverEnv()).toThrow(/PDF_FLATTENER_URL/);
  configure({ PDF_FLATTENER_URL: url });
  expect(() => serverEnv()).toThrow(/PDF_FLATTENER_SECRET/);
  configure({ PDF_FLATTENER_SECRET: "synthetic", PDF_FLATTENER_URL: "http://flatten.example" });
  expect(() => serverEnv()).toThrow(/PDF_FLATTENER_URL/);
  configure({ PDF_FLATTENER_URL: url });
  expect(pdfFlattenerAdapter()).toBeInstanceOf(HttpPdfFlattenerAdapter);
});

it("sends a bounded authenticated request without following redirects and decodes only PNGs", async () => {
  const png = await sharp({ create: { width: 300, height: 300, channels: 3, background: "blue" } }).png().toBuffer();
  let request: Request | undefined;
  const adapter = new HttpPdfFlattenerAdapter(url, "synthetic", async (target, init) => {
    request = new Request(target, init);
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    return Response.json({ pages: [png.toString("base64")] });
  });
  expect(await adapter.flattenPdf(input)).toEqual([png]);
  expect(request!.headers.get("authorization")).toBe("Bearer synthetic");
  expect(request!.redirect).toBe("error");
  expect(await request!.json()).toEqual({ pdf: input.pdfBytes.toString("base64"), maxPages: 10, maxPixelsPerPage: 40_000_000 });
});

it("rejects unbounded, malformed, oversized and non-PNG responses, and redacts remote failures", async () => {
  const png = "iVBORw0KGgo=";
  for (const reply of [
    { pages: [] }, { pages: [png], extra: true }, { pages: [png + "#"] }, { pages: ["YWJj"] },
    { pages: Array(11).fill(png) }, { pages: [png.slice(0, 10) + "A".repeat(13_333_330)] },
  ]) {
    const adapter = new HttpPdfFlattenerAdapter(url, "synthetic", async () => Response.json(reply));
    await expect(adapter.flattenPdf(input)).rejects.toThrow();
  }
  for (const response of [
    new Response("private provider text", { status: 500 }),
    Response.json({ pages: [png] }, { headers: { "Content-Length": "900000000" } }),
  ]) {
    const adapter = new HttpPdfFlattenerAdapter(url, "synthetic", async () => response);
    await expect(adapter.flattenPdf(input)).rejects.toThrow(/INVALID_RESPONSE|UNAVAILABLE/);
  }
  const timeout = new HttpPdfFlattenerAdapter(url, "synthetic", async () => { throw new DOMException("private", "TimeoutError"); });
  await expect(timeout.flattenPdf(input)).rejects.toThrow("TIMEOUT");
});

it("only propagates recognized PDF rejection codes from non-success responses", async () => {
  for (const code of ["TOO_MANY_PAGES", "ENCRYPTED_PDF", "INVALID_PDF", "TIMEOUT", "UNEXPECTED"]) {
    const adapter = new HttpPdfFlattenerAdapter(url, "synthetic", async () =>
      Response.json({ code, message: "private provider text" }, { status: 422 }));
    await expect(adapter.flattenPdf(input)).rejects.toMatchObject({
      message: code === "UNEXPECTED" ? "UNAVAILABLE" : code,
    });
  }
});

it("distinguishes missing KYC objects from bucket and access failures", async () => {
  const ids = randomUUID() + "/" + randomUUID();
  const reply = (status: number, body: object) => new SupabaseKycStorage(
    "https://example.supabase.co", "synthetic", "kyc-quarantine", "kyc-reviewed",
    async () => Response.json(body, { status }),
  );
  await expect(reply(200, {}).quarantineUploadTarget("quarantine/" + ids)).rejects.toThrow("kyc_upload_target_failed");
  for (const storage of [
    reply(400, { statusCode: "404", message: "Missing" }),
    reply(400, { message: "Object not found" }),
    reply(404, { message: "Missing" }),
  ]) {
    await expect(storage.readQuarantine("quarantine/" + ids)).resolves.toBeNull();
    await expect(storage.readReviewed("reviewed/" + ids + "/p1.png")).resolves.toBeNull();
  }
  for (const storage of [
    reply(400, { message: "Bucket not found" }),
    reply(404, { code: "NoSuchBucket", message: "Bucket not found" }),
    reply(403, { message: "Denied" }),
  ]) {
    await expect(storage.readQuarantine("quarantine/" + ids)).rejects.toThrow("kyc_read_failed");
  }
});

it("uses separate private buckets and never issues signed targets for reviewed keys", async () => {
  const requests: Request[] = [];
  const storage = new SupabaseKycStorage("https://example.supabase.co", "synthetic", "kyc-quarantine", "kyc-reviewed",
    async (target, init) => {
      const req = new Request(target, init);
      requests.push(req);
      if (req.url.includes("/sign/")) return Response.json({ url: "/upload?token=synthetic" });
      return requests.length === 3 ? Response.json({ message: "Duplicate" }, { status: 409 }) : Response.json({ Key: "ok" });
    });
  const ids = randomUUID() + "/" + randomUUID();
  const key = "reviewed/" + ids + "/p1.png";
  await expect(storage.quarantineUploadTarget(key)).rejects.toThrow();
  await expect(storage.deleteReviewed("reviewed/../other/p1.png")).rejects.toThrow();
  await storage.quarantineUploadTarget("quarantine/" + ids);
  await storage.putReviewedImmutable(key, Buffer.from("png"), "image/png");
  await expect(storage.putReviewedImmutable(key, Buffer.from("other"), "image/png")).rejects.toThrow();
  expect(requests[0]!.url).toContain("/kyc-quarantine/quarantine/" + ids);
  expect(requests[1]!.url).toContain("/kyc-reviewed/" + key);
  expect(requests[1]!.headers.get("x-upsert")).toBe("false");
});
