import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { expect } from "vitest";
import * as codesRoute from "@/app/api/v1/account/codes/route";
import * as sessionRoute from "@/app/api/v1/account/session/route";
import { rateLimit } from "@/server/http/rate-limit";
import { ownerQuery } from "./harness";

// Shared by the shopper-account tests (Phase 2 M4a): a browser with its own cookies and network
// address that calls the real route handlers, the accounts switch, and the simulated mailbox.

type Handler = (request: NextRequest, context: { params: Promise<Record<string, string | string[]>> }) => Promise<Response>;
type Options = {
  body?: unknown; key?: string | null; origin?: string | null; headers?: Record<string, string>;
  params?: Record<string, string | string[]>;
};

let address = 0;

export class TestBrowser {
  readonly cookies = new Map<string, string>();
  /** A documentation address (RFC 5737), different for every browser unless one is given. */
  constructor(readonly ip = `198.51.100.${(address = (address + 1) % 250) + 1}`) {}

  async call(handler: unknown, method: string, path: string, opts: Options = {}) {
    const origin = process.env.APP_ORIGIN!;
    const headers: Record<string, string> = { "x-forwarded-for": this.ip, ...opts.headers };
    if (opts.origin !== null) headers.origin = opts.origin ?? origin;
    if (this.cookies.size > 0) headers.cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    if (method !== "GET") {
      headers["content-type"] = "application/json";
      if (opts.key !== null) headers["idempotency-key"] = opts.key ?? `test-${randomUUID()}`;
    }
    const response = await (handler as Handler)(
      new NextRequest(path.startsWith("/login") ? `${origin}${path}` : `${origin}/api/v1${path}`, {
        method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      }),
      { params: Promise.resolve(opts.params ?? {}) },
    );
    const setCookies = response.headers.getSetCookie();
    for (const line of setCookies) {
      const [pair, ...attributes] = line.split(";");
      const name = pair!.slice(0, pair!.indexOf("="));
      const value = pair!.slice(pair!.indexOf("=") + 1);
      if (!value || attributes.some((attribute) => attribute.trim().toLowerCase() === "max-age=0")) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    const text = await response.text();
    const json = (response.headers.get("content-type") ?? "").includes("json");
    // The response shape differs per route; each test asserts the fields it needs.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: response.status, headers: response.headers, setCookies, body: (json && text ? JSON.parse(text) : null) as Record<string, any> };
  }
}

/** Writes a new settings version straight into the test database, as setMarketplaceForTests does. `also` takes further columns. */
export async function setShopperAccountsForTests(enabled: boolean, notificationsEnabled = true, also: Record<string, unknown> = {}) {
  await ownerQuery(
    `INSERT INTO commerce.settings_versions
     SELECT (jsonb_populate_record(NULL::commerce.settings_versions, to_jsonb(s) || jsonb_build_object(
       'id', gen_random_uuid(), 'version', s.version + 1, 'created_at', now(), 'reason', 'Test settings',
       'shopper_accounts_enabled', $1::boolean, 'notifications_enabled', $2::boolean) || $3::jsonb)).*
       FROM commerce.settings_versions s ORDER BY s.version DESC LIMIT 1`,
    [enabled, notificationsEnabled, JSON.stringify(also)],
  );
}

/** Counts so many requests at once, as if they had been made: far quicker than making them. */
export const useUp = (bucket: Parameters<typeof rateLimit>[0], identifier: string, count: number) =>
  Promise.all(Array.from({ length: count }, () => rateLimit(bucket, identifier)));

/** Every e-mail the simulated mailbox accepted for an address, the newest first. */
export async function shopperMail(recipient: string): Promise<{ subject: string; body: string }[]> {
  const { rows } = await ownerQuery(
    `SELECT subject, body FROM devsim.email_messages WHERE recipient = $1 AND outcome = 'ACCEPTED' ORDER BY created_at DESC, id DESC`,
    [recipient],
  );
  return rows;
}

/** The latest 6-digit code e-mailed to an address. */
export async function shopperCode(recipient: string): Promise<string> {
  const code = /\b(\d{6})\b/.exec((await shopperMail(recipient))[0]?.body ?? "")?.[1];
  if (!code) throw new Error("No code in the simulated mailbox");
  return code;
}

/** A well-formed code that is not the right one. */
export const wrongCode = (code: string, step = 1) => String((Number(code) + step) % 1_000_000).padStart(6, "0");

export const shopperAddress = (name = "shopper") => `${name}-${randomUUID().slice(0, 8)}@example.test`;
export const askCode = (browser: TestBrowser, email: string, over: Record<string, unknown> = {}) =>
  browser.call(codesRoute.POST, "POST", "/account/codes", { body: { email, turnstileToken: "test-pass", ...over } });
export const enterCode = (browser: TestBrowser, codeId: string, code: string, over: Record<string, unknown> = {}) =>
  browser.call(sessionRoute.POST, "POST", "/account/session", { body: { codeId, code, ...over } });

/** Signs in with an e-mailed code. Needs FakeEmailAdapter, set after resetDatabase(). */
export async function signIn(email: string, browser = new TestBrowser()) {
  const asked = await askCode(browser, email);
  expect(asked.status, JSON.stringify(asked.body)).toBe(202);
  const done = await enterCode(browser, asked.body.codeId, await shopperCode(email.trim().toLowerCase()));
  return { browser, asked, done };
}
