import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clientAborted, withApi } from "@/server/http/api";

// A browser that closes the connection while a save is read (a reload during autosave) is not a
// server error: it is logged at info level. Every other failure is still logged as an error.

const reset = () => Object.assign(new Error("aborted"), { code: "ECONNRESET" });

afterEach(() => vi.restoreAllMocks());

describe("client aborts", () => {
  it("recognises only a confirmed disconnect", () => {
    const quiet = new AbortController();
    const gone = new AbortController();
    gone.abort();
    expect(clientAborted(quiet, reset())).toBe(true);
    expect(clientAborted(gone, Object.assign(new Error("x"), { name: "AbortError" }))).toBe(true);
    expect(clientAborted(gone, new Error("database is down"))).toBe(false);
    expect(clientAborted(quiet, new Error("aborted"))).toBe(false);
    expect(clientAborted(quiet, "aborted")).toBe(false);
  });

  it("logs a disconnect at info level and any other failure as an error", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const request = () => new NextRequest("http://localhost/api/v1/vendor/onboarding", { method: "PUT" });
    const aborted = await withApi(async () => {
      throw reset();
    })(request(), { params: Promise.resolve({}) });
    expect(aborted.status).toBe(500);
    expect(errors.mock.calls.flat().join(" ")).not.toContain("api_unhandled");
    const broken = await withApi(async () => {
      throw new Error("database is down");
    })(request(), { params: Promise.resolve({}) });
    expect(broken.status).toBe(500);
    expect(errors.mock.calls.flat().join(" ")).toContain("api_unhandled");
  });
});
