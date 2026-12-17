import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { clientAddressFrom } from "@/server/http/client-address";
import { clientAddress } from "@/server/http/api";

// M1 deferred finding: the seller pages read the client address with their own copy of the API
// helper. One helper now serves route handlers and server pages alike.

describe("client address", () => {
  it("uses the first X-Forwarded-For entry, trimmed, and 'local' without one", () => {
    expect(clientAddressFrom(new Headers({ "x-forwarded-for": " 192.0.2.7 , 10.0.0.1" }))).toBe("192.0.2.7");
    expect(clientAddressFrom(new Headers({ "x-forwarded-for": "198.51.100.2" }))).toBe("198.51.100.2");
    expect(clientAddressFrom(new Headers({ "x-forwarded-for": " , 10.0.0.1" }))).toBe("local");
    expect(clientAddressFrom(new Headers())).toBe("local");
  });

  it("gives a route handler the same answer", () => {
    const request = new NextRequest("https://shop.example/api/v1/session", { headers: { "x-forwarded-for": "203.0.113.9, 10.0.0.1" } });
    expect(clientAddress(request)).toBe("203.0.113.9");
    expect(clientAddress(new NextRequest("https://shop.example/api/v1/session"))).toBe("local");
  });

  it("is the only place that reads X-Forwarded-For", () => {
    const root = path.join(process.cwd(), "src");
    const readers: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "generated") walk(full);
        } else if (/\.(ts|tsx)$/.test(entry.name) && /x-forwarded-for/i.test(readFileSync(full, "utf8"))) {
          readers.push(path.relative(root, full).split(path.sep).join("/"));
        }
      }
    };
    walk(root);
    expect(readers).toEqual(["server/http/client-address.ts"]);
  });
});
