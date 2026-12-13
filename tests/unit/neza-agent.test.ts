import { describe, expect, it } from "vitest";
import { openAiChatModel } from "@/adapters/neza/agent";
import { checkReply, numbers, tidy } from "@/modules/neza/checks";
import { TOOLS } from "@/modules/neza/chat";
import { nezaReadiness } from "@/modules/neza/surface";

// DR-114: the chat-completions adapter, the reply checks and the launcher's readiness.

const config = { baseUrl: "https://router.test/api/v1/", apiKey: "test-key", model: "m", maxOutputTokens: 500, extraBody: { provider: { zdr: true } } };

function transport(status: number, body: unknown) {
  const sent: { url: string; init: RequestInit }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    sent.push({ url, init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { fetcher, sent };
}

const signal = new AbortController().signal;

describe("openAiChatModel", () => {
  it("sends the system prefix for caching, the tools and the history in chat-completions form", async () => {
    const { fetcher, sent } = transport(200, { choices: [{ message: { content: "Hi" } }], usage: { prompt_tokens: 120, completion_tokens: 4 } });
    const out = await openAiChatModel(config, fetcher)(
      {
        system: "SYSTEM",
        tools: TOOLS,
        allowTools: false,
        messages: [
          { role: "user", content: "lipstick" },
          { role: "assistant", content: null, toolCalls: [{ id: "c1", name: "search_products", arguments: "{\"query\":\"lipstick\"}" }] },
          { role: "tool", toolCallId: "c1", content: "{\"found\":0}" },
        ],
      },
      signal,
    );
    expect(out).toEqual({ text: "Hi", toolCalls: [], usage: { inputUnits: 120, outputUnits: 4 } });
    expect(sent[0]!.url).toBe("https://router.test/api/v1/chat/completions");
    expect((sent[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer test-key");
    const body = JSON.parse(String(sent[0]!.init.body));
    expect(body).toMatchObject({ model: "m", max_tokens: 500, tool_choice: "none", stream: false, provider: { zdr: true } });
    expect(body.messages[0]).toEqual({ role: "system", content: [{ type: "text", text: "SYSTEM", cache_control: { type: "ephemeral" } }] });
    expect(body.messages[2]).toEqual({
      role: "assistant",
      content: "",
      tool_calls: [{ id: "c1", type: "function", function: { name: "search_products", arguments: "{\"query\":\"lipstick\"}" } }],
    });
    expect(body.messages[3]).toEqual({ role: "tool", tool_call_id: "c1", content: "{\"found\":0}" });
    expect(body.tools.map((t: { function: { name: string } }) => t.function.name)).toEqual(TOOLS.map((t) => t.name));
  });

  it("reads tool calls, including object arguments and a missing id", async () => {
    const { fetcher } = transport(200, {
      choices: [{ message: { content: null, tool_calls: [{ function: { name: "decline", arguments: { reason: "health" } } }, { id: "x" }] } }],
    });
    const out = await openAiChatModel(config, fetcher)({ system: "", tools: TOOLS, allowTools: true, messages: [{ role: "user", content: "q" }] }, signal);
    expect(out.toolCalls).toEqual([{ id: "call_0", name: "decline", arguments: "{\"reason\":\"health\"}" }]);
    expect(out.usage).toBeNull();
  });

  it("throws fixed codes only, never the provider's text", async () => {
    const run = (status: number, body: unknown) =>
      openAiChatModel(config, transport(status, body).fetcher)({ system: "", tools: [], allowTools: true, messages: [{ role: "user", content: "q" }] }, signal);
    await expect(run(429, { error: { message: "your text: q" } })).rejects.toThrow(/^CHAT_HTTP_429$/);
    await expect(run(200, "<html>")).rejects.toThrow(/^CHAT_BAD_RESPONSE$/);
    await expect(run(200, { choices: [] })).rejects.toThrow(/^CHAT_BAD_RESPONSE$/);
  });
});

describe("reply checks", () => {
  it("joins thousands separators when reading numbers", () => {
    expect(numbers("RWF 1,500 or 1 500 or 1.500 and 24 hours")).toEqual(["1500", "1500", "1500", "24"]);
  });

  it("tidies markdown into plain chat text and keeps bullets", () => {
    expect(tidy("## Delivery\n**Fast**   and `easy`\n* one\n• two\n\n\n\nend")).toBe("Delivery\nFast and easy\n- one\n- two\n\nend");
    expect(tidy("   ")).toBeNull();
    expect(tidy("x".repeat(1201))).toBeNull();
    expect(tidy("[Help](/help)")).toBeNull();
    expect(tidy("visit beautybox.rw/help")).toBeNull();
  });

  it("allows only numbers and e-mail addresses from the shop's information", () => {
    const allowed = "Delivery from RWF 1,500. E-mail hello@beautybox.rw. Open 24 hours.";
    expect(checkReply("Delivery starts at RWF 1500, and you can write to hello@beautybox.rw any time, 24 hours a day.", allowed)).not.toBeNull();
    expect(checkReply("Delivery is RWF 2,000.", allowed)).toBeNull();
    expect(checkReply("Write to sales@beautybox.rw.", allowed)).toBeNull();
  });
});

describe("nezaReadiness", () => {
  const ready = { nezaEnabled: true, nezaProfile: "openrouter-v1", nezaCurrency: "USD", nezaAllowanceMicros: 10_000_000n };
  const hasKey = () => true;

  it("is READY only when every condition holds", () => {
    expect(nezaReadiness(ready, hasKey)).toBe("READY");
    expect(nezaReadiness({ ...ready, nezaEnabled: false }, hasKey)).toBe("OFF");
    expect(nezaReadiness({ ...ready, nezaProfile: "unknown" }, hasKey)).toBe("NO_PROFILE");
    expect(nezaReadiness({ ...ready, nezaProfile: null }, hasKey)).toBe("NO_PROFILE");
    expect(nezaReadiness(ready, () => false)).toBe("NO_KEY");
    expect(nezaReadiness({ ...ready, nezaAllowanceMicros: null }, hasKey)).toBe("NO_ALLOWANCE");
    expect(nezaReadiness({ ...ready, nezaAllowanceMicros: 0 }, hasKey)).toBe("NO_ALLOWANCE");
    expect(nezaReadiness({ ...ready, nezaCurrency: "RWF" }, hasKey)).toBe("NO_ALLOWANCE");
  });
});
