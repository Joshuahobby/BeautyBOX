import { NextResponse, type NextRequest } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { publicMediaBase } from "@/modules/catalog/media";
import { VENDOR_WORKER_PATH } from "@/pwa/vendor-policy";
import { accountPageWhileOff, isDocumentRequest, isMissingShopItem } from "@/server/missing-page";
import {
  accessCookieValue,
  gateDecision,
  normalizeHost,
  SITE_ACCESS_COOKIE,
  type GateDecision,
} from "@/server/site-gate";

// Per-request Content-Security-Policy with a nonce for framework scripts and styles, plus
// Supabase session refresh on auth surfaces. Only vendor pages and /login may load Turnstile.
//
// Styles (DR-039): production allows only same-origin stylesheets and <style> elements
// carrying this response's nonce. There is no 'unsafe-inline', so style="" attributes in
// server-rendered HTML are blocked; components use classes instead (ESLint forbids the
// style prop). Development keeps 'unsafe-inline' because the dev server injects <style>
// tags for hot reload; a nonce would make browsers ignore 'unsafe-inline'.

function supabaseOrigin(): string | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  try {
    return url ? new URL(url).origin : null;
  } catch {
    return null;
  }
}

/** Origin serving public product photos when it is not this app (Supabase Storage or a CDN, DR-041). */
function mediaOrigin(appOrigin: string): string | null {
  try {
    const origin = new URL(publicMediaBase()).origin;
    return origin === appOrigin ? null : origin;
  } catch {
    return null;
  }
}

/**
 * Pre-launch access wall (DR-044) for this request. It reads only its own settings (the full
 * configuration is validated by the app itself), and fails closed: with the wall on but no
 * verifier or key, no cookie can match, so everything behind it stays locked.
 */
function siteGate(request: NextRequest): GateDecision {
  const gate = process.env.SITE_GATE === "on" ? "on" : "off";
  const holdingHosts = (process.env.HOLDING_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  if (gate === "off" && holdingHosts.length === 0) return { kind: "pass" };
  const codeHash = process.env.SITE_ACCESS_CODE_HASH;
  const key = process.env.TOKEN_HASH_SECRET;
  return gateDecision(
    {
      host: request.headers.get("host") ?? request.nextUrl.host,
      pathname: request.nextUrl.pathname,
      cookie: request.cookies.get(SITE_ACCESS_COOKIE)?.value,
    },
    {
      gate,
      holdingHosts,
      expectedCookie:
        codeHash && key && key.length >= 32
          ? accessCookieValue(codeHash, key)
          : null,
    },
  );
}

const PRIVATE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Robots-Tag": "noindex, nofollow",
};

export async function proxy(request: NextRequest) {
  const gate = siteGate(request);
  // API routes keep their own deny-all CSP (next.config.ts); the wall only answers for them.
  if (request.nextUrl.pathname.startsWith("/api/")) {
    if (gate.kind === "pass") return NextResponse.next();
    return NextResponse.json(
      {
        code: "UNAUTHORIZED",
        message: "BeautyBOX is not open yet.",
        requestId: crypto.randomUUID(),
      },
      { status: 401, headers: PRIVATE_HEADERS },
    );
  }
  if (gate.kind === "redirect")
    return NextResponse.redirect(new URL(gate.location, request.url), {
      status: 307,
      headers: PRIVATE_HEADERS,
    });
  // No shortcut for prefetches: a browser can display a prefetched document, so it needs the
  // same nonce, CSP and staff-session handling as any page (Next strips its own router
  // prefetch headers before the proxy runs, so they could not be recognised here anyway).

  const nonce = btoa(crypto.randomUUID());
  const dev = process.env.NODE_ENV === "development";
  const https = request.nextUrl.protocol === "https:";
  // The seller app's service worker is a static script like /shop-worker.js: no session refresh,
  // no Turnstile and no private no-store (next.config.ts gives it its worker headers).
  const vendorWorker = request.nextUrl.pathname === VENDOR_WORKER_PATH;
  const turnstileSurface = !vendorWorker && /^\/(sell|vendor)(?:\/|$)/.test(request.nextUrl.pathname);
  const authSurface = request.nextUrl.pathname.startsWith("/staff") || turnstileSurface;
  // Shopper account pages (DR-199) are private too, but their session is the app's own: they never
  // refresh, read or connect to a Supabase session, which may be a seller's in the same browser.
  const shopperSurface = /^\/(login|account|orders)(?:\/|$)/.test(request.nextUrl.pathname);
  const shopperLogin = /^\/login(?:\/|$)/.test(request.nextUrl.pathname);
  const turnstile = turnstileSurface || shopperLogin ? " https://challenges.cloudflare.com" : "";
  const supabase = supabaseOrigin();
  const media = mediaOrigin(request.nextUrl.origin);
  // Only the worker fetches readable cross-origin copies of approved photos.
  // Keep the shop page's own connect-src limited to the application.
  const workerMedia =
    request.nextUrl.pathname === "/shop-worker.js" &&
    media &&
    /^https:\/\/[\w.:-]+(?:\/[\w.-]+)*$/.test(publicMediaBase())
      ? " " + publicMediaBase() + "/"
      : "";

  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${turnstile}${dev ? " 'unsafe-eval'" : ""}`,
    `style-src 'self' ${dev ? "'unsafe-inline'" : `'nonce-${nonce}'`}`,
    `img-src 'self' blob: data:${media ? ` ${media}` : ""}`,
    "font-src 'self'",
    `connect-src 'self'${workerMedia}${authSurface && supabase ? ` ${supabase}` : ""}${turnstile}${dev ? " ws:" : ""}`,
    "worker-src 'self'",
    "object-src 'none'",
    `frame-src https://www.google.com${turnstile}`,
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(https ? ["upgrade-insecure-requests"] : []),
  ].join("; ");

  const requestHeaders = new Headers(request.headers);
  requestHeaders.delete("x-bb-requested-path");
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);
  if (gate.kind === "launch-page") {
    // Show "Launching soon" at the requested address; the page links back here after the code.
    requestHeaders.set(
      "x-bb-requested-path",
      `${request.nextUrl.pathname}${request.nextUrl.search}`.slice(0, 512),
    );
    const rewritten = NextResponse.rewrite(
      new URL("/launching-soon", request.url),
      { request: { headers: requestHeaders } },
    );
    for (const [name, value] of Object.entries(PRIVATE_HEADERS))
      rewritten.headers.set(name, value);
    rewritten.headers.set("X-BeautyBOX-Access", "locked");
    rewritten.headers.set("Content-Security-Policy", csp);
    return rewritten;
  }
  // A page load of a missing product or help topic, or of an account page while shopper accounts
  // are off (DR-199): answer before any loading screen streams. Router fetches and prefetches skip
  // the lookup and still reach the page's own not-found boundary.
  const document = isDocumentRequest(request.headers, request.method);
  const accountOff = document ? await accountPageWhileOff(request.nextUrl.pathname) : null;
  if (accountOff === "order-access")
    return NextResponse.redirect(new URL("/order-access", request.url), {
      status: 307,
      headers: PRIVATE_HEADERS,
    });
  if (
    accountOff === "missing" ||
    (document && (await isMissingShopItem(request.nextUrl.pathname)))
  ) {
    const missing = NextResponse.rewrite(new URL("/404", request.url), {
      request: { headers: requestHeaders },
    });
    missing.headers.set("Content-Security-Policy", csp);
    return missing;
  }
  let response = NextResponse.next({ request: { headers: requestHeaders } });

  // Forward rotated cookies to the page as well as the browser.
  if (
    authSurface &&
    process.env.STAFF_AUTH_PROVIDER !== "test" &&
    supabase &&
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
  ) {
    const client = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
      {
        cookies: {
          getAll: () => request.cookies.getAll(),
          setAll: (cookies) => {
            for (const c of cookies) request.cookies.set(c.name, c.value);
            requestHeaders.set("cookie", request.cookies.toString());
            response = NextResponse.next({
              request: { headers: requestHeaders },
            });
            for (const c of cookies)
              response.cookies.set(c.name, c.value, c.options);
          },
        },
      },
    );
    await client.auth.getClaims().catch(() => null);
  }
  if (authSurface || shopperSurface) {
    response.headers.set("Cache-Control", "private, no-store");
    response.headers.set("X-Robots-Tag", "noindex, nofollow");
  }

  response.headers.set("Content-Security-Policy", csp);
  const reqHost = normalizeHost(request.headers.get("host") ?? request.nextUrl.host);
  let appHost = "";
  try {
    appHost = process.env.APP_ORIGIN ? normalizeHost(new URL(process.env.APP_ORIGIN).hostname) : "";
  } catch {
    appHost = "";
  }
  if (reqHost && appHost && reqHost !== appHost) {
    response.headers.set("X-Robots-Tag", "noindex, nofollow");
  }
  return response;
}

export const config = {
  matcher: [
    {
      // Every request, prefetches and API routes included, so nothing skips the access wall
      // (DR-044); API routes keep their own CSP.
      source: "/((?!_next/static|_next/image|icon.svg|favicon.ico).*)",
    },
  ],
};
