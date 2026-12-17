import "server-only";

/**
 * The client address of a request, from route handlers (`request.headers`) and server pages
 * (`await headers()`) alike. Behind the hosting proxy the first X-Forwarded-For entry is the client.
 * Used only as a hashed rate-limit or binding key, never stored raw.
 */
export function clientAddressFrom(headers: { get(name: string): string | null }): string {
  return headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
}
