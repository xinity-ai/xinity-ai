import { describe, test, expect, beforeAll, afterAll, beforeEach, spyOn } from "bun:test";
import { cache, memoryCache } from "../cache";
import { _deps } from "./credential-cooldown";
import { forwardPostJson, type ExternalTarget } from "./forward-target";

let memory = memoryCache();
const cacheSpies = [
  spyOn(cache, "mget").mockImplementation((keys) => memory.mget(keys)),
  spyOn(cache, "set").mockImplementation((key, value, ttl) => memory.set(key, value, ttl)),
];
const originalWriteLastFailure = _deps.writeLastFailure;
_deps.writeLastFailure = async () => {};

type Received = { path: string; headers: Headers; body: Record<string, any> };
let received: Received[] = [];
let answer: () => Response;
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      received.push({ path: new URL(req.url).pathname, headers: req.headers, body: (await req.json()) as Record<string, any> });
      return answer();
    },
  });
});

afterAll(async () => {
  await server.stop(true);
  cacheSpies.forEach((spy) => spy.mockRestore());
  _deps.writeLastFailure = originalWriteLastFailure;
});

beforeEach(() => {
  memory = memoryCache();
  received = [];
});

function target(): ExternalTarget {
  const credential = { id: "cred-1", label: "team a", headers: { "x-api-key": "sk-ant-test" } };
  return { type: "external", kind: "anthropic", baseUrl: `http://127.0.0.1:${server.port}`, credentials: [credential], served: credential };
}

const chat = (body: Record<string, unknown>) =>
  forwardPostJson(target(), "/v1/chat/completions", { model: "claude-upstream", stream: false, ...body }, AbortSignal.timeout(5_000));

describe("a chat completion for an Anthropic endpoint", () => {
  test("goes out as a Messages request and comes back as a chat completion", async () => {
    answer = () => Response.json({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-upstream",
      content: [
        { type: "thinking", thinking: "Weighing it", signature: "sig" },
        { type: "text", text: "Checking the weather." },
        { type: "tool_use", id: "toolu_2", name: "weather", input: { city: "Paris" } },
      ],
      stop_reason: "tool_use",
      usage: { input_tokens: 10, output_tokens: 7, cache_read_input_tokens: 30, cache_creation_input_tokens: 5 },
    });

    const res = await chat({
      messages: [
        { role: "system", content: "Be brief." },
        { role: "developer", content: [{ type: "text", text: "Use tools." }] },
        { role: "user", content: [{ type: "text", text: "Look" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
        { role: "assistant", content: null, tool_calls: [{ id: "toolu_1", type: "function", function: { name: "weather", arguments: "{\"city\":\"Rome\"}" } }] },
        { role: "tool", tool_call_id: "toolu_1", content: "Sunny" },
        { role: "user", content: "And Paris?" },
      ],
      tools: [{ type: "function", function: { name: "weather", description: "Weather by city", parameters: { type: "object" } } }],
      tool_choice: "required",
      stop: "END",
      reasoning_effort: "high",
    });

    const [sent] = received;
    expect(sent?.path).toBe("/v1/messages");
    expect(sent?.headers.get("x-api-key")).toBe("sk-ant-test");
    expect(sent?.headers.get("anthropic-version")).toBe("2023-06-01");
    expect(sent?.body).toEqual({
      model: "claude-upstream",
      max_tokens: 16000,
      system: "Be brief.\n\nUse tools.",
      messages: [
        { role: "user", content: [{ type: "text", text: "Look" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] },
        { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "weather", input: { city: "Rome" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "Sunny" }, { type: "text", text: "And Paris?" }] },
      ],
      tools: [{ name: "weather", description: "Weather by city", input_schema: { type: "object" } }],
      tool_choice: { type: "any" },
      stop_sequences: ["END"],
      output_config: { effort: "high" },
    });

    expect(res.status).toBe(200);
    const completion = (await res.json()) as Record<string, any>;
    expect(completion.choices[0]).toEqual({
      index: 0,
      message: {
        role: "assistant",
        content: "Checking the weather.",
        reasoning_content: "Weighing it",
        tool_calls: [{ id: "toolu_2", type: "function", function: { name: "weather", arguments: "{\"city\":\"Paris\"}" } }],
      },
      finish_reason: "tool_calls",
      logprobs: null,
    });
    expect(completion.usage).toEqual({ prompt_tokens: 45, completion_tokens: 7, total_tokens: 52, prompt_tokens_details: { cached_tokens: 30 } });
  });

  test("passes an upstream error on in OpenAI's shape, keeping its status and Retry-After", async () => {
    answer = () => Response.json(
      { type: "error", error: { type: "rate_limit_error", message: "Slow down" } },
      { status: 429, headers: { "retry-after": "7" } },
    );

    const res = await chat({ messages: [{ role: "user", content: "Hi" }] });

    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("7");
    expect(await res.json()).toEqual({ error: { message: "Slow down", type: "rate_limit_error", param: null, code: null } });
  });

  const eventStream = (events: Record<string, unknown>[]) => () =>
    new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "Content-Type": "text/event-stream" },
    });

  const dataLines = async (res: Response) =>
    (await res.text()).split("\n\n").filter(Boolean).map((frame) => frame.replace(/^data: /, ""));

  test("streams Anthropic events as chat completion chunks, ending with usage and [DONE]", async () => {
    answer = eventStream([
      { type: "message_start", message: { id: "msg_2", model: "claude-upstream", usage: { input_tokens: 9, output_tokens: 1, cache_read_input_tokens: 4 } } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Hm" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hi" } },
      { type: "ping" },
      { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_3", name: "weather", input: {} } },
      { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{\"city\":" } },
      { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "\"Oslo\"}" } },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } },
      { type: "message_stop" },
    ]);

    const res = await chat({ stream: true, messages: [{ role: "user", content: "Hi" }] });

    expect(received[0]?.body.stream).toBe(true);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const lines = await dataLines(res);
    expect(lines.at(-1)).toBe("[DONE]");
    const chunks = lines.slice(0, -1).map((line) => JSON.parse(line) as Record<string, any>);
    expect(chunks.every((chunk) => chunk.id === "msg_2" && chunk.object === "chat.completion.chunk")).toBe(true);
    expect(chunks.map((chunk) => chunk.choices[0]?.delta ?? null)).toEqual([
      { role: "assistant", content: "" },
      { reasoning_content: "Hm" },
      { content: "Hi" },
      { tool_calls: [{ index: 0, id: "toolu_3", type: "function", function: { name: "weather", arguments: "" } }] },
      { tool_calls: [{ index: 0, function: { arguments: "{\"city\":" } }] },
      { tool_calls: [{ index: 0, function: { arguments: "\"Oslo\"}" } }] },
      {},
      null,
    ]);
    expect(chunks.at(-2)?.choices[0].finish_reason).toBe("tool_calls");
    expect(chunks.at(-1)?.usage).toEqual({ prompt_tokens: 13, completion_tokens: 20, total_tokens: 33, prompt_tokens_details: { cached_tokens: 4 } });
  });

  test("leaves out [DONE] when the upstream stream breaks off before it ends", async () => {
    answer = eventStream([
      { type: "message_start", message: { id: "msg_3", model: "claude-upstream", usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hal" } },
    ]);

    const lines = await dataLines(await chat({ stream: true, messages: [{ role: "user", content: "Hi" }] }));

    expect(lines).not.toContain("[DONE]");
    expect(lines).toHaveLength(2);
  });

  test("refuses what the Messages API cannot take, without sending anything", async () => {
    const res = await chat({ messages: [{ role: "user", content: [{ type: "input_audio", input_audio: { data: "AAAA", format: "wav" } }] }] });

    expect(res.status).toBe(400);
    expect(((await res.json()) as Record<string, any>).error.message).toContain("audio");
    expect(received).toHaveLength(0);
  });
});
