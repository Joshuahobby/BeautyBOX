import { describe, expect, it } from "vitest";
import { SupabaseAuthAdminAdapter } from "@/adapters/auth/admin";

// The confirmation e-mail must lead the seller back to the seller workspace, not to the provider's
// default page. The adapter is driven through a fake transport: no provider is contacted.

function recorder() {
  const calls: { url: URL; body: Record<string, unknown> }[] = [];
  const transport: typeof fetch = async (input, init) => {
    calls.push({ url: new URL(String(input)), body: JSON.parse(String(init?.body ?? "{}")) });
    return Response.json({});
  };
  return { calls, transport };
}

describe("seller sign-up confirmation link", () => {
  it("asks the provider to return the seller to /vendor", async () => {
    const { calls, transport } = recorder();
    const admin = new SupabaseAuthAdminAdapter("https://auth.example.test", "test-secret", transport, "https://shop.example.test/");
    await admin.sendSignupConfirmation("seller@example.test");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.pathname).toBe("/auth/v1/resend");
    expect(calls[0]!.url.searchParams.get("redirect_to")).toBe("https://shop.example.test/vendor");
    expect(calls[0]!.body).toMatchObject({ type: "signup", email: "seller@example.test" });
  });

  it("leaves the provider default in place when no app address is configured", async () => {
    const { calls, transport } = recorder();
    const admin = new SupabaseAuthAdminAdapter("https://auth.example.test", "test-secret", transport);
    await admin.sendSignupConfirmation("seller@example.test");
    expect(calls[0]!.url.searchParams.has("redirect_to")).toBe(false);
  });
});
