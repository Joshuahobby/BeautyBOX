import { describe, expect, it } from "vitest";
import { SupabaseAuthAdminAdapter } from "@/adapters/auth/admin";

// Phase 2 M4a, DR-201: removing the provider user behind a deleted shopper account. The adapter is
// driven through a fake transport: no provider is contacted.

const USER = "11111111-1111-4111-8111-111111111111";

function admin(status: number, body: unknown = {}) {
  const calls: string[] = [];
  const transport: typeof fetch = async (input, init) => {
    calls.push(`${init?.method} ${new URL(String(input)).pathname}`);
    return Response.json(body, { status });
  };
  return { calls, adapter: new SupabaseAuthAdminAdapter("https://auth.example.test", "test-secret", transport) };
}

describe("deleting a shopper's provider user", () => {
  it("deletes exactly that user", async () => {
    const { calls, adapter } = admin(200);
    await adapter.deleteShopperUser(USER);
    expect(calls).toEqual([`DELETE /auth/v1/admin/users/${USER}`]);
  });

  it("treats a user who is already gone as done", async () => {
    await expect(admin(404, { code: "user_not_found", message: "User not found" }).adapter.deleteShopperUser(USER)).resolves.toBeUndefined();
  });

  it("reports every other failure", async () => {
    for (const status of [400, 401, 403, 429, 500]) {
      await expect(admin(status, { message: "no" }).adapter.deleteShopperUser(USER), String(status)).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    }
  });
});
