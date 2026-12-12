import { describe, expect, it, vi } from "vitest";
import { chatInterpreter, extractJsonObject } from "@/adapters/neza/chat-interpreter";
import { INTERPRETER_INSTRUCTIONS } from "@/adapters/neza/instructions";

const config = {
  baseUrl: "https://llm.example.test/v1",
  apiKey: "synthetic-key",
  model: "example/model:free",
  maxOutputTokens: 400,
  jsonMode: true,
};
const turn = { locale: "fr" as const, question: "Une huile pour cheveux.", criteria: { brand: "Kivu Botanics" } };

function reply(content: string, usage = { prompt_tokens: 900, completion_tokens: 40 }, status = 200) {
  return new Response(JSON.stringify({ choices: [{ message: { content } }], usage }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("the chat-completions interpreter adapter", () => {
  it("sends one bounded request carrying only the locale, criteria and question", async () => {
    const transport = vi.fn(async () =>
      reply('{"products":true,"topics":[],"unresolved":[],"set":{"type":"hair oil"}}'),
    );
    const interpret = chatInterpreter(config, transport as unknown as typeof fetch);
    const result = await interpret(turn, AbortSignal.timeout(1000));

    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://llm.example.test/v1/chat/completions");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer synthetic-key");
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({
      model: "example/model:free",
      max_tokens: 400,
      temperature: 0,
      stream: false,
      response_format: { type: "json_object" },
    });
    expect(body.messages).toEqual([
      { role: "system", content: INTERPRETER_INSTRUCTIONS },
      { role: "user", content: JSON.stringify(turn) },
    ]);
    expect(Object.keys(body).sort()).toEqual(
      ["max_tokens", "messages", "model", "response_format", "stream", "temperature"].sort(),
    );
    expect(result).toEqual({
      interpretation: { products: true, topics: [], unresolved: [], set: { type: "hair oil" } },
      usage: { inputUnits: 900, outputUnits: 40 },
    });
  });

  it("adds provider routing fields but never lets them replace the request itself", async () => {
    const transport = vi.fn(async () => reply('{"products":false,"topics":["delivery"],"unresolved":[]}'));
    const extraBody = {
      provider: { data_collection: "deny", zdr: true },
      reasoning: { enabled: false },
      model: "other/model",
      messages: [],
      max_tokens: 99_999,
      stream: true,
    };
    await chatInterpreter({ ...config, extraBody }, transport as unknown as typeof fetch)(turn, AbortSignal.timeout(1000));
    const body = JSON.parse(String((transport.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body.provider).toEqual({ data_collection: "deny", zdr: true });
    expect(body.reasoning).toEqual({ enabled: false });
    expect(body).toMatchObject({ model: "example/model:free", max_tokens: 400, stream: false, temperature: 0 });
    expect(body.messages).toHaveLength(2);
  });

  it("omits response_format for providers that do not support JSON mode", async () => {
    const transport = vi.fn(async () => reply('{"products":false,"topics":["delivery"],"unresolved":[]}'));
    await chatInterpreter({ ...config, jsonMode: false }, transport as unknown as typeof fetch)(turn, AbortSignal.timeout(1000));
    const body = JSON.parse(String((transport.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body).not.toHaveProperty("response_format");
  });

  it("reads the final JSON object after reasoning text or a code fence", () => {
    expect(extractJsonObject('<think>maybe {"x":1}</think>\n```json\n{"products":false,"topics":[],"unresolved":[]}\n```')).toEqual({
      products: false, topics: [], unresolved: [],
    });
    expect(extractJsonObject('Here: {"a":{"b":"}"}} done')).toEqual({ a: { b: "}" } });
    expect(extractJsonObject("no json here")).toBeNull();
  });

  it("returns unparsable output as an empty interpretation for the resolver to reject, keeping usage", async () => {
    const transport = vi.fn(async () => reply("I cannot help with that."));
    const result = await chatInterpreter(config, transport as unknown as typeof fetch)(turn, AbortSignal.timeout(1000));
    expect(result.interpretation).toBeNull();
    expect(result.usage).toEqual({ inputUnits: 900, outputUnits: 40 });
  });

  it("throws a fixed error without provider text on HTTP failure, and never retries", async () => {
    const transport = vi.fn(async () =>
      new Response('{"error":{"message":"echo: Une huile pour cheveux."}}', { status: 429 }),
    );
    const interpret = chatInterpreter(config, transport as unknown as typeof fetch);
    const error = await interpret(turn, AbortSignal.timeout(1000)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("INTERPRETER_HTTP_429");
    expect(JSON.stringify(error)).not.toContain("huile");
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("treats missing usage as unknown so the ledger keeps the full reservation", async () => {
    const transport = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: '{"products":false,"topics":[],"unresolved":["x"]}' } }] }), { status: 200 }),
    );
    const result = await chatInterpreter(config, transport as unknown as typeof fetch)(turn, AbortSignal.timeout(1000));
    expect(result.usage).toBeNull();
  });

  it("passes the caller's abort signal to the transport", async () => {
    const transport = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.signal).toBeDefined();
      init.signal!.throwIfAborted();
      return reply("{}");
    });
    const controller = new AbortController();
    controller.abort();
    await expect(
      chatInterpreter(config, transport as unknown as typeof fetch)(turn, controller.signal),
    ).rejects.toThrow();
  });
});

describe("the interpreter instructions", () => {
  it("name every topic and editable field the schema accepts, and forbid invented facts", () => {
    for (const word of [
      "delivery", "payment", "returns", "support-hours", "dispatch-hours", "opening-hours", "order", "health",
      "type", "brand", "size", "shade", "minPrice", "maxPrice", "claims", "exclusions", "inclusive", "unresolved", "remove",
    ]) expect(INTERPRETER_INSTRUCTIONS).toContain(word);
    expect(INTERPRETER_INSTRUCTIONS).toMatch(/never .*price/i);
  });
});
