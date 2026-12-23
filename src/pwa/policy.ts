// Never match a prefix such as /api or arbitrary Next page data.
export function storefront(path: string) {
  return (
    ["/", "/shop", "/shops", "/cart", "/app-settings"].includes(path) ||
    /^\/products\/[\w-]+$/.test(path) ||
    // The shop directory and one shop's page (Phase 2 M3c), never anything below a shop.
    /^\/shops\/[\w-]+$/.test(path)
  );
}
export function staticAsset(url: URL, origin: string) {
  return (
    url.origin === origin &&
    !url.search &&
    (/^\/_next\/static\/(?:chunks|media)\/[\w./-]+\.(?:js|css|woff2)$/.test(
      url.pathname,
    ) ||
      /^\/pwa\/(?:icon-192|icon-512|apple-touch-icon|maskable)\.png$/.test(
        url.pathname,
      ))
  );
}

export function publicPhoto(url: URL, origin: string, mediaBase: string) {
  if (url.search || url.hash || url.username || url.password) return false;
  if (
    url.origin === origin &&
    /^\/images\/(marketplace|editorial|responsive)\/[\w./-]+\.(webp|avif|png|jpe?g)$/i.test(
      url.pathname,
    )
  )
    return true;
  if (!mediaBase || !url.href.startsWith(mediaBase + "/")) return false;
  return (
    (url.origin === origin || url.protocol === "https:") &&
    /^[a-z0-9/_.-]+$/i.test(url.href.slice(mediaBase.length + 1))
  );
}

export function shareable(response: Response) {
  return (
    response.status === 200 &&
    !response.redirected &&
    !/private|no-store/i.test(response.headers.get("cache-control") ?? "")
  );
}
