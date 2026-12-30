import { describe, test, expect, mock, beforeAll, afterAll, jest, afterEach } from "bun:test";
import {
  makeChatSseResponse,
  makeChatJsonResponse,
  makeChatJsonResponseWithToolCalls,
  makeChatSseResponseWithToolCalls,
  makeChatSseResponseWithReasoning,
  makeRawJsonResponse,
  makeChatSseChunksWithUsage,
  makeControlledSseStream,
  makeHoldingBackend,
  mockBackendFetch,
  modelFound,
} from "./test-helpers";


import type { checkAuth as checkAuthT } from "../auth";
import type { getModelInfo as getModelInfoT } from "../model-data";

const checkAuth = jest.fn<typeof checkAuthT>(async () => ({
  orgId: "org-1",
  keyId: "key-1",
  applicationId: "app-1",
  collectData: true,
  enforceCollectData: false,
}));
mock.module("../auth", () => ({
  checkAuth,
}));

let mockPort = 0;
function modelTagged(tags: string[]) {
  return modelFound({
    target: { type: "daemon", nodeId: "node-1", host: `localhost:${mockPort}`, installationId: "inst-1", driver: "vllm", authToken: null, tls: false },
    specifier: "test-model",
    model: "test-model",
    tags,
    requestParams: {},
    maxContextLength: 131072,
    release: () => {},
  });
}
const getModelInfo = jest.fn<typeof getModelInfoT>(async () => modelTagged(["tools"]));
mock.module("../model-data", () => ({
  getModelInfo,
}));

mockBackendFetch();

const mockLogChatStream = mock(() => Promise.resolve());
const mockLogChatSync = mock(() => Promise.resolve());

mock.module("../../callLogger", () => ({
  logChatStream: mockLogChatStream,
  logChatSync: mockLogChatSync,
  logImageCall: mock(() => Promise.resolve()),
}));

const recordUsageEvent = mock((_record: Record<string, unknown>) => {});
mock.module("../../usageRecorder", () => ({ recordUsageEvent }));

const { handleChatCompletion } = await import("./handle-chatCompletion");
// Imported after the module mocks above so util's transitive imports see them.
const { readSSEStream } = await import("../sse");

const MOCK_TOOL_CALLS = [{ id: "call_test123", name: "get_weather", arguments: '{"location":"Boston"}' }];

const SAMPLE_TOOLS = [{
  type: "function" as const,
  function: {
    name: "get_weather",
    description: "Get the weather for a location",
    parameters: {
      type: "object",
      properties: { location: { type: "string" } },
      required: ["location"],
    },
  },
}];

// Captures the last request body sent to the mock upstream
let lastUpstreamBody: Record<string, unknown> | null = null;

// Mock upstream server that returns tool call responses when tools are in the request
let server: any;
let nextUpstreamResponse: Response | null = null;
let nextUpstreamHandler: ((req: Request) => Promise<Response>) | null = null;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/chat/completions") {
        if (nextUpstreamHandler) {
          const handle = nextUpstreamHandler;
          nextUpstreamHandler = null;
          return handle(req);
        }
        if (nextUpstreamResponse) {
          const r = nextUpstreamResponse;
          nextUpstreamResponse = null;
          return r;
        }
        const body = (await req.json()) as {
          stream?: boolean;
          response_format?: { type?: string };
          tools?: unknown[];
          tool_choice?: unknown;
          messages?: unknown[];
        };
        lastUpstreamBody = body;

        // If tools are present and tool_choice is not "none", return tool calls
        if (body.tools && Array.isArray(body.tools) && body.tools.length > 0 && body.tool_choice !== "none") {
          if (body.stream) return makeChatSseResponseWithToolCalls("test-model", MOCK_TOOL_CALLS);
          return makeChatJsonResponseWithToolCalls("test-model", MOCK_TOOL_CALLS);
        }

        const wantsJson = body.response_format?.type === "json_schema" || body.response_format?.type === "json_object";
        const content = wantsJson ? JSON.stringify({ greeting: "Hello" }) : "Hello";
        if (body.stream) return makeChatSseResponse("test-model", [content]);
        return makeChatJsonResponse("test-model", content);
      }
      return new Response("Not Found", { status: 404 });
    }
  });
  mockPort = server.port;
});
afterEach(() => {
  checkAuth.mockClear();
  getModelInfo.mockClear();
  mockLogChatStream.mockClear();
  mockLogChatSync.mockClear();
  recordUsageEvent.mockClear();
  lastUpstreamBody = null;
  nextUpstreamResponse = null;
  nextUpstreamHandler = null;
});

afterAll(() => {
  server.stop();
});

describe("handleChatCompletion", () => {
  test("should handle streaming request with role chunk, content, finish with usage", async () => {
    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "Hi" }],
        stream: true,
        stream_options: { include_usage: true },
      })
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");

    const text = await res.text();
    // Role announcement chunk
    expect(text).toContain('"role":"assistant"');
    // Content delta
    expect(text).toContain('"content":"Hello"');
    // Finish chunk with usage
    expect(text).toContain('"finish_reason":"stop"');
    expect(text).toContain('"usage"');
    // Terminator
    expect(text).toContain('data: [DONE]');
    expect(checkAuth).toHaveBeenCalledWith("Bearer test");
    expect(getModelInfo).toHaveBeenCalledWith("org-1", "test-model", expect.any(Array));
  });

  test("should handle non-streaming request", async () => {
    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test2" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "Hi" }],
        stream: false
      })
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/json");

    const body = await res.json() as any;
    expect(body.object).toBe("chat.completion");
    expect(body.model).toBe("test-model");
    expect(body.choices?.[0]?.message?.content).toBe("Hello");
    expect(body.choices?.[0]?.finish_reason).toBe("stop");
    expect(checkAuth).toHaveBeenCalledWith("Bearer test2");
    expect(getModelInfo).toHaveBeenCalledWith("org-1", "test-model", expect.any(Array));
  });

  test("should skip call logging when store is false", async () => {
    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test3" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "Hi" }],
        stream: false,
        store: false
      })
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(200);
    expect(mockLogChatSync).not.toHaveBeenCalled();
  });

  test("logs despite store false when the key enforces logging", async () => {
    checkAuth.mockImplementationOnce(async () => ({
      orgId: "org-1",
      keyId: "key-1",
      applicationId: "app-1",
      collectData: true,
      enforceCollectData: true,
    }));
    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "Hi" }], store: false }),
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(200);
    expect(mockLogChatSync).toHaveBeenCalledTimes(1);
  });

  test("should support response_format json_schema", async () => {
    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "Hi" }],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "TestSchema",
            schema: { type: "object", properties: { greeting: { type: "string" } } },
          },
        },
      })
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(200);

    const body = await res.json() as any;
    expect(body.object).toBe("chat.completion");
    const content = body.choices?.[0]?.message?.content;
    expect(content).toBeDefined();
    const parsed = JSON.parse(content);
    expect(parsed).toHaveProperty("greeting");
  });

  test("should support response_format json_schema with streaming", async () => {
    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "Hi" }],
        stream: true,
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "TestSchema",
            schema: { type: "object", properties: { greeting: { type: "string" } } },
          },
        },
      })
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");

    const text = await res.text();
    expect(text).toContain("greeting");
    expect(text).toContain("data: [DONE]");
  });

  test("should accept structured_outputs for vLLM driver", async () => {
    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "Hi" }],
        structured_outputs: { regex: "\\d{3}-\\d{4}" },
      })
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(200);
  });

  test("should reject structured_outputs for non-vLLM driver", async () => {
    getModelInfo.mockImplementationOnce(async () => modelFound({
      target: { type: "daemon", nodeId: "node-1", host: `localhost:${mockPort}`, installationId: "inst-1", driver: "ollama", authToken: null, tls: false },
      specifier: "test-model",
      model: "test-model",
      tags: [],
      requestParams: {},
      maxContextLength: 131072,
      release: () => {},
    }));

    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "Hi" }],
        structured_outputs: { regex: "\\d+" },
      })
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.error?.message).toContain("structured_outputs");
  });

  test("forwards tools and structured_outputs to an external endpoint, whose capabilities are unknown", async () => {
    getModelInfo.mockImplementationOnce(async () => modelFound({
      target: {
        type: "external",
        kind: "openai-compatible",
        baseUrl: `http://localhost:${mockPort}/v1`,
        credentials: [{ id: "cred-1", label: "team-a", headers: { authorization: "Bearer sk-test" } }],
        served: { id: "cred-1", label: "team-a", headers: { authorization: "Bearer sk-test" } },
      },
      specifier: "upstream-model",
      model: "upstream-model",
      type: "chat",
      maxContextLength: 131072,
      release: () => {},
    }));

    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "Hi" }],
        tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
        structured_outputs: { regex: "\\d+" },
      })
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(200);
    expect(lastUpstreamBody?.structured_outputs).toEqual({ regex: "\\d+" });
    expect(lastUpstreamBody?.tools).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// reasoning_effort
// ---------------------------------------------------------------------------

describe("handleChatCompletion, reasoning_effort", () => {
  function reasoningRequest(body: Record<string, unknown>): Request {
    return new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "Hi" }],
        ...body,
      }),
    });
  }

  test("forwards reasoning_effort to the backend", async () => {
    const res = await handleChatCompletion(reasoningRequest({ reasoning_effort: "high" }));
    expect(res.status).toBe(200);
    expect(lastUpstreamBody?.reasoning_effort).toBe("high");
  });

  test("forwards a value outside OpenAI's enum verbatim, leaving the backend to judge it", async () => {
    const res = await handleChatCompletion(reasoningRequest({ reasoning_effort: "minimal" }));
    expect(res.status).toBe(200);
    expect(lastUpstreamBody?.reasoning_effort).toBe("minimal");
  });

  test("omits reasoning_effort from the upstream body when the client sends none", async () => {
    const res = await handleChatCompletion(reasoningRequest({}));
    expect(res.status).toBe(200);
    expect(lastUpstreamBody).not.toHaveProperty("reasoning_effort");
  });

  test("rejects a non-string reasoning_effort", async () => {
    const res = await handleChatCompletion(reasoningRequest({ reasoning_effort: 3 }));
    expect(res.status).toBe(400);
  });

  test("rejects a null reasoning_effort rather than forwarding the null", async () => {
    const res = await handleChatCompletion(reasoningRequest({ reasoning_effort: null }));
    expect(res.status).toBe(400);
    expect(lastUpstreamBody).toBeNull();
  });

  test("lets a model's requestParams allowlist override the top-level field", async () => {
    getModelInfo.mockImplementationOnce(async () => modelFound({
      target: { type: "daemon", nodeId: "node-1", host: `localhost:${mockPort}`, installationId: "inst-1", driver: "vllm", authToken: null, tls: false },
      specifier: "test-model",
      model: "test-model",
      tags: ["tools"],
      requestParams: { reasoning_effort: "string" },
      maxContextLength: 131072,
      release: () => {},
    }));

    const res = await handleChatCompletion(reasoningRequest({ reasoning_effort: "low" }));
    expect(res.status).toBe(200);
    expect(lastUpstreamBody?.reasoning_effort).toBe("low");
  });
});

describe("handleChatCompletion, request defaults", () => {
  function withDefaults(requestParams: Record<string, string>, requestDefaults: Record<string, boolean | number | string>) {
    getModelInfo.mockImplementationOnce(async () => modelFound({
      target: { type: "daemon", nodeId: "node-1", host: `localhost:${mockPort}`, installationId: "inst-1", driver: "vllm", authToken: null, tls: false },
      specifier: "test-model",
      model: "test-model",
      tags: ["tools"],
      requestParams,
      requestDefaults,
      maxContextLength: 131072,
      release: () => {},
    }));
  }

  function chatRequest(body: Record<string, unknown>): Request {
    return new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "Hi" }], ...body }),
    });
  }

  test("sends a default when the client sends nothing", async () => {
    withDefaults({}, { "mm_processor_kwargs.base_size": 2048 });

    const res = await handleChatCompletion(chatRequest({}));

    expect(res.status).toBe(200);
    expect(lastUpstreamBody?.mm_processor_kwargs).toEqual({ base_size: 2048 });
  });

  test("lets an allowlisted client value replace the default", async () => {
    withDefaults({ top_k: "number" }, { top_k: 20 });

    await handleChatCompletion(chatRequest({ top_k: 5 }));

    expect(lastUpstreamBody?.top_k).toBe(5);
  });

  test("keeps a default the allowlist does not name, whatever the client sends", async () => {
    withDefaults({}, { "mm_processor_kwargs.base_size": 2048 });

    await handleChatCompletion(chatRequest({ mm_processor_kwargs: { base_size: 1024 } }));

    expect(lastUpstreamBody?.mm_processor_kwargs).toEqual({ base_size: 2048 });
  });

  test("merges defaults and client values under one parent key by key", async () => {
    withDefaults({ "mm_processor_kwargs.crop_mode": "boolean" }, { "mm_processor_kwargs.base_size": 2048 });

    await handleChatCompletion(chatRequest({ mm_processor_kwargs: { crop_mode: true } }));

    expect(lastUpstreamBody?.mm_processor_kwargs).toEqual({ base_size: 2048, crop_mode: true });
  });
});

// ---------------------------------------------------------------------------
// reasoning output
// ---------------------------------------------------------------------------

describe("handleChatCompletion, reasoning output", () => {
  function streamRequest(): Request {
    return new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "Hi" }], stream: true }),
    });
  }

  test("hands the accumulated reasoning to the logger", async () => {
    nextUpstreamResponse = makeChatSseResponseWithReasoning("test-model", ["Hello"], ["Let me ", "think."]);

    const res = await handleChatCompletion(streamRequest());
    await res.text();

    const [logged] = mockLogChatStream.mock.calls[0] as unknown as [{ data: any[] }];
    expect(logged.data[0].choices[0].delta.reasoning_content).toBe("Let me think.");
    expect(logged.data[0].choices[0].delta.content).toBe("Hello");
  });

  test("hands over no reasoning key when the model sent none", async () => {
    const res = await handleChatCompletion(streamRequest());
    await res.text();

    const [logged] = mockLogChatStream.mock.calls[0] as unknown as [{ data: any[] }];
    expect(logged.data[0].choices[0].delta).not.toHaveProperty("reasoning_content");
  });
});

// ---------------------------------------------------------------------------
// generation limits
// ---------------------------------------------------------------------------

describe("handleChatCompletion, generation limits", () => {
  function limitsRequest(body: Record<string, unknown>): Request {
    return new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "Hi" }],
        ...body,
      }),
    });
  }

  test("forwards max_completion_tokens as max_tokens, ahead of a max_tokens also sent", async () => {
    const res = await handleChatCompletion(limitsRequest({ max_completion_tokens: 16, max_tokens: 512 }));
    expect(res.status).toBe(200);
    expect(lastUpstreamBody?.max_tokens).toBe(16);
    expect(lastUpstreamBody).not.toHaveProperty("max_completion_tokens");
  });

  test("forwards stop and n to the backend", async () => {
    const res = await handleChatCompletion(limitsRequest({ stop: ["\n\n", "END"], n: 3 }));
    expect(res.status).toBe(200);
    expect(lastUpstreamBody?.stop).toEqual(["\n\n", "END"]);
    expect(lastUpstreamBody?.n).toBe(3);
  });

  test("rejects an n below 1", async () => {
    const res = await handleChatCompletion(limitsRequest({ n: 0 }));
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// logprobs
// ---------------------------------------------------------------------------

describe("handleChatCompletion, logprobs", () => {
  test("forwards logprobs and top_logprobs to the backend", async () => {
    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "Hi" }],
        logprobs: true,
        top_logprobs: 5,
      }),
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(200);
    expect(lastUpstreamBody?.logprobs).toBe(true);
    expect(lastUpstreamBody?.top_logprobs).toBe(5);
  });

  test("passes backend logprobs through to the client", async () => {
    nextUpstreamResponse = makeRawJsonResponse({
      id: "test-id", object: "chat.completion", created: 123, model: "test-model",
      choices: [{
        index: 0,
        message: { role: "assistant", content: "Hello" },
        finish_reason: "stop",
        logprobs: { content: [{ token: "Hello", logprob: -0.1 }] },
      }],
      usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
    });

    const res = await handleChatCompletion(makeRequest());
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.choices[0].logprobs).toEqual({ content: [{ token: "Hello", logprob: -0.1 }] });
  });
});

// ---------------------------------------------------------------------------
// Tool calling tests
// ---------------------------------------------------------------------------

describe("handleChatCompletion, tool calling", () => {
  test("should return tool calls in non-streaming response", async () => {
    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "What is the weather in Boston?" }],
        tools: SAMPLE_TOOLS,
      }),
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(200);

    const body = await res.json() as any;
    expect(body.object).toBe("chat.completion");
    expect(body.choices[0].finish_reason).toBe("tool_calls");
    expect(body.choices[0].message.content).toBeNull();

    const toolCalls = body.choices[0].message.tool_calls;
    expect(toolCalls).toBeArray();
    expect(toolCalls.length).toBe(1);
    expect(toolCalls[0].id).toBe("call_test123");
    expect(toolCalls[0].type).toBe("function");
    expect(toolCalls[0].function.name).toBe("get_weather");
    expect(JSON.parse(toolCalls[0].function.arguments)).toEqual({ location: "Boston" });
  });

  test("should return tool calls in streaming response", async () => {
    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "What is the weather in Boston?" }],
        tools: SAMPLE_TOOLS,
        stream: true,
      }),
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");

    const text = await res.text();
    expect(text).toContain("data: [DONE]");
    // Should contain tool_calls in the SSE chunks
    expect(text).toContain("tool_calls");
    expect(text).toContain("get_weather");
    // Should contain the finish reason for tool calls
    expect(text).toContain('"finish_reason":"tool_calls"');
  });

  test("should forward tool_choice 'required' and tools to upstream", async () => {
    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "Hello" }],
        tools: SAMPLE_TOOLS,
        tool_choice: "required",
      }),
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(200);

    const body = await res.json() as any;
    expect(body.choices[0].finish_reason).toBe("tool_calls");
    expect(body.choices[0].message.tool_calls).toBeArray();
    expect(body.choices[0].message.tool_calls.length).toBeGreaterThan(0);

    // Verify tools and tool_choice are forwarded to the upstream
    expect(lastUpstreamBody?.tools).toBeDefined();
    const forwardedTools = lastUpstreamBody!.tools as any[];
    expect(forwardedTools.length).toBe(1);
    expect(forwardedTools[0].function.name).toBe("get_weather");
    expect(lastUpstreamBody?.tool_choice).toBe("required");
  });

  test("should forward specific function tool_choice to upstream", async () => {
    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "Hello" }],
        tools: SAMPLE_TOOLS,
        tool_choice: { type: "function", function: { name: "get_weather" } },
      }),
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(200);

    const body = await res.json() as any;
    expect(body.choices[0].finish_reason).toBe("tool_calls");
    expect(body.choices[0].message.tool_calls[0].function.name).toBe("get_weather");

    // Verify the specific function tool_choice is sent to upstream
    expect(lastUpstreamBody?.tool_choice).toEqual({ type: "function", function: { name: "get_weather" } });
  });

  test("should reject tools when catalog explicitly says model does not support them", async () => {
    getModelInfo.mockImplementationOnce(async () => modelFound({
      target: { type: "daemon", nodeId: "node-1", host: `localhost:${mockPort}`, installationId: "inst-1", driver: "vllm", authToken: null, tls: false },
      specifier: "test-model",
      model: "test-model",
      tags: [],
      requestParams: {},
      maxContextLength: 131072,
      release: () => {},
    }));

    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "Hello" }],
        tools: SAMPLE_TOOLS,
      }),
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(400);

    const body = await res.json() as any;
    expect(body.error.message).toContain("tool use");
  });

  test("should allow tools when catalog entry is missing (legacy fallback, tags undefined)", async () => {
    getModelInfo.mockImplementationOnce(async () => modelFound({
      target: { type: "daemon", nodeId: "node-1", host: `localhost:${mockPort}`, installationId: "inst-1", driver: "vllm", authToken: null, tls: false },
      specifier: "test-model",
      model: "test-model",
      tags: undefined,
      requestParams: undefined,
      maxContextLength: 131072,
      release: () => {},
    }));

    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "Hello" }],
        tools: SAMPLE_TOOLS,
      }),
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(200);
    expect(lastUpstreamBody?.tools).toEqual(SAMPLE_TOOLS);
  });

  test("should forward tool result messages to upstream in OpenAI format", async () => {
    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [
          { role: "user", content: "What is the weather in Boston?" },
          {
            role: "assistant",
            content: null,
            tool_calls: [{
              id: "call_prev123",
              type: "function",
              function: { name: "get_weather", arguments: '{"location":"Boston"}' },
            }],
          },
          {
            role: "tool",
            tool_call_id: "call_prev123",
            content: '{"temperature": 72, "condition": "sunny"}',
          },
          { role: "user", content: "And in New York?" },
        ],
        tools: SAMPLE_TOOLS,
      }),
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(200);

    const body = await res.json() as any;
    expect(body.choices[0].message.tool_calls).toBeArray();

    // Verify the upstream received all messages including the tool result
    const upstreamMessages = lastUpstreamBody?.messages as any[];
    expect(upstreamMessages).toBeDefined();

    // Find the tool result message in the upstream request
    const toolMsg = upstreamMessages.find((m: any) => m.role === "tool");
    expect(toolMsg).toBeDefined();
    expect(toolMsg.tool_call_id).toBe("call_prev123");
    expect(toolMsg.content).toBe('{"temperature": 72, "condition": "sunny"}');

    // Find the assistant message with tool_calls
    const assistantMsg = upstreamMessages.find((m: any) => m.role === "assistant" && m.tool_calls);
    expect(assistantMsg).toBeDefined();
    expect(assistantMsg.tool_calls[0].id).toBe("call_prev123");
    expect(assistantMsg.tool_calls[0].function.name).toBe("get_weather");
  });

  test("should accept assistant tool-call messages that omit content entirely", async () => {
    // The OpenAI Go/Python/Node clients drop `content` from the JSON rather
    // than sending null when an assistant turn is nothing but tool calls.
    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [
          { role: "user", content: "What is the weather in Boston?" },
          {
            role: "assistant",
            tool_calls: [{
              id: "call_prev123",
              type: "function",
              function: { name: "get_weather", arguments: '{"location":"Boston"}' },
            }],
          },
          {
            role: "tool",
            tool_call_id: "call_prev123",
            content: '{"temperature": 72, "condition": "sunny"}',
          },
        ],
        tools: SAMPLE_TOOLS,
      }),
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(200);

    const upstreamMessages = lastUpstreamBody?.messages as any[];
    const assistantMsg = upstreamMessages.find((m: any) => m.role === "assistant" && m.tool_calls);
    expect(assistantMsg).toBeDefined();
    expect(assistantMsg.content).toBeUndefined();
  });

  test("should reject a message that omits content without carrying tool calls", async () => {
    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user" }],
      }),
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(400);

    const body = await res.json() as any;
    expect(body.error.message).toContain("content is required");
  });

  test("should reject tool calls that are missing their function arguments", async () => {
    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [
          { role: "user", content: "What is the weather in Boston?" },
          {
            role: "assistant",
            tool_calls: [{ id: "call_prev123", type: "function", function: { name: "get_weather" } }],
          },
        ],
      }),
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Upstream & auth error handling
// ---------------------------------------------------------------------------

describe("handleChatCompletion, error handling", () => {
  test("should forward 4xx from upstream as-is", async () => {
    nextUpstreamResponse = new Response(
      JSON.stringify({ error: { message: "Context length exceeded", type: "invalid_request_error" } }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );

    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "Hi" }],
      }),
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error.message).toContain("Context length exceeded");
  });

  test("should map 5xx from upstream to 502", async () => {
    nextUpstreamResponse = new Response("Internal Server Error", { status: 500 });

    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "Hi" }],
      }),
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(502);
  });

  test("should return 404 when model is not found", async () => {
    getModelInfo.mockImplementationOnce(async () => ({ status: "unknown" }));

    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "nonexistent",
        messages: [{ role: "user", content: "Hi" }],
      }),
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(404);
  });

  test("should return 503 when the model has no ready hosts", async () => {
    getModelInfo.mockImplementationOnce(async () => ({ status: "unavailable" }));

    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "Hi" }],
      }),
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(503);
  });

  test("should return 401 when auth fails", async () => {
    checkAuth.mockImplementationOnce(async () =>
      new Response(JSON.stringify({ error: { message: "Unauthorized" } }), { status: 401 }),
    );

    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer bad" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "Hi" }],
      }),
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(401);
  });

  test("should return 400 for invalid JSON body", async () => {
    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test", "Content-Type": "application/json" },
      body: "not json",
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(400);
  });

  test("should return 400 when model field is missing", async () => {
    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "Hi" }],
      }),
    });

    const res = await handleChatCompletion(req);
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Backend response resilience tests
// ---------------------------------------------------------------------------

const makeRequest = () => new Request("http://localhost:4000/v1/chat/completions", {
  method: "POST",
  headers: { "Authorization": "Bearer test" },
  body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "Hi" }] }),
});

describe("handleChatCompletion, backend response resilience", () => {
  test("should forward extra fields from backend response", async () => {
    nextUpstreamResponse = makeRawJsonResponse({
      id: "test-id", object: "chat.completion", created: 123, model: "test-model",
      choices: [{ index: 0, message: { role: "assistant", content: "Hello" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
      x_custom: true, extra_info: { foo: "bar" },
    });

    const res = await handleChatCompletion(makeRequest());
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.choices[0].message.content).toBe("Hello");
    expect(body.x_custom).toBe(true);
    expect(body.extra_info.foo).toBe("bar");
    expect(mockLogChatSync).toHaveBeenCalled();
  });

  test("should forward, log and count a response whose usage is missing", async () => {
    nextUpstreamResponse = makeRawJsonResponse({
      id: "test-id", object: "chat.completion", created: 123, model: "test-model",
      choices: [{ index: 0, message: { role: "assistant", content: "Hello" }, finish_reason: "stop" }],
    });

    const res = await handleChatCompletion(makeRequest());
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.choices[0].message.content).toBe("Hello");
    expect(mockLogChatSync).toHaveBeenCalled();
    expect(recordUsageEvent).toHaveBeenCalledTimes(1);
    expect(recordUsageEvent.mock.calls[0]![0]).toMatchObject({ inputTokens: 0, outputTokens: 0, success: true });
  });

  test("should forward response when usage is malformed", async () => {
    nextUpstreamResponse = makeRawJsonResponse({
      id: "test-id", object: "chat.completion", created: 123, model: "test-model",
      choices: [{ index: 0, message: { role: "assistant", content: "Hello" }, finish_reason: "stop" }],
      usage: { prompt_tokens: "five", completion_tokens: "ten", total_tokens: "fifteen" },
    });

    const res = await handleChatCompletion(makeRequest());
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.choices[0].message.content).toBe("Hello");
  });

  test("should forward response when created is a string instead of number", async () => {
    nextUpstreamResponse = makeRawJsonResponse({
      id: "test-id", object: "chat.completion", created: "1234567890", model: "test-model",
      choices: [{ index: 0, message: { role: "assistant", content: "Hello" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
    });

    const res = await handleChatCompletion(makeRequest());
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.choices[0].message.content).toBe("Hello");
    expect(body.created).toBe("1234567890");
    expect(mockLogChatSync).toHaveBeenCalled();
  });

  test("should forward and count a response but skip logging when choices are malformed", async () => {
    nextUpstreamResponse = makeRawJsonResponse({
      id: "test-id", object: "chat.completion", created: 123, model: "test-model",
      choices: "not an array",
      usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
    });

    const res = await handleChatCompletion(makeRequest());
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.choices).toBe("not an array");
    expect(mockLogChatSync).not.toHaveBeenCalled();
    expect(recordUsageEvent).toHaveBeenCalledTimes(1);
    expect(recordUsageEvent.mock.calls[0]![0]).toMatchObject({ inputTokens: 5, outputTokens: 5, logged: false, success: true });
  });

  test("should return 502 when backend returns non-JSON body", async () => {
    nextUpstreamResponse = new Response("not json", {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

    const res = await handleChatCompletion(makeRequest());
    expect(res.status).toBe(502);
  });
});

// ---------------------------------------------------------------------------
// Usage event attribution tests
// ---------------------------------------------------------------------------

describe("handleChatCompletion, usage event attribution", () => {
  function lastUsageEvent(): Record<string, unknown> {
    expect(recordUsageEvent).toHaveBeenCalledTimes(1);
    return recordUsageEvent.mock.calls[0]![0] as Record<string, unknown>;
  }

  test("successful non-stream request records nodeId and success", async () => {
    const res = await handleChatCompletion(makeRequest());
    expect(res.status).toBe(200);
    await res.text();

    const event = lastUsageEvent();
    expect(event.nodeId).toBe("node-1");
    expect(event.success).toBe(true);
    expect(event.inputTokens).toBe(5);
    expect(event.outputTokens).toBe(5);
  });

  test("successful stream request records nodeId and success", async () => {
    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer test" },
      body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "Hi" }], stream: true }),
    });
    const res = await handleChatCompletion(req);
    expect(res.status).toBe(200);
    await res.text();

    const event = lastUsageEvent();
    expect(event.nodeId).toBe("node-1");
    expect(event.success).toBe(true);
  });

  test("backend error records a failed event with node attribution", async () => {
    nextUpstreamResponse = new Response("boom", { status: 500 });
    const res = await handleChatCompletion(makeRequest());
    expect(res.status).toBe(502);

    const event = lastUsageEvent();
    expect(event.nodeId).toBe("node-1");
    expect(event.success).toBe(false);
    expect(event.inputTokens).toBe(0);
    expect(event.outputTokens).toBe(0);
  });

  test("validation error after node selection records a failed event", async () => {
    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer test" },
      body: JSON.stringify({ model: "test-model", messages: "not-an-array" }),
    });
    const res = await handleChatCompletion(req);
    expect(res.status).toBe(400);

    const event = lastUsageEvent();
    expect(event.nodeId).toBe("node-1");
    expect(event.success).toBe(false);
  });

  test("mid-stream backend failure reaches the client as an error and records a failed event", async () => {
    // A dying backend shows up to the gateway as a stream that ends without the
    // [DONE] sentinel. Closing (not erroring) the mock stream models that
    // deterministically across platforms; controller.error() escapes Bun.serve
    // as an unhandled error on Linux.
    nextUpstreamResponse = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"test-model","choices":[{"index":0,"delta":{"role":"assistant","content":"Hi"},"finish_reason":null}]}\n\n'));
          controller.close();
        },
      }),
      { headers: { "Content-Type": "text/event-stream" } },
    );

    const req = new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer test" },
      body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "Hi" }], stream: true }),
    });
    const res = await handleChatCompletion(req);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toEndWith(`data: ${JSON.stringify({ error: { message: "Backend stream ended before the response was complete", type: "server_error" } })}\n\ndata: [DONE]\n\n`);

    const event = lastUsageEvent();
    expect(event.nodeId).toBe("node-1");
    expect(event.success).toBe(false);
  });

  test("no usage event when the model is not found (no node selected)", async () => {
    getModelInfo.mockImplementationOnce(async () => ({ status: "unknown" }));
    const res = await handleChatCompletion(makeRequest());
    expect(res.status).toBe(404);
    expect(recordUsageEvent).not.toHaveBeenCalled();
  });
});

// Streaming tool-call resilience: the gateway must not corrupt a tool call
// (drop its closing `}` or its finish_reason) on the way to the client.

const MODEL = "test-model";

const OPEN_TOOL = { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: "" } }] };
const argFragment = (args: string, withIndex = true) =>
  ({ tool_calls: [{ ...(withIndex ? { index: 0 } : {}), function: { arguments: args } }] });

const event = (delta: Record<string, unknown>, finishReason: string | null = null, term = "\n\n") =>
  `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta, finish_reason: finishReason }] })}${term}`;
const sseResponse = (lines: string[]) =>
  new Response(lines.join(""), { headers: { "Content-Type": "text/event-stream" } });

const clientChunks = (text: string): any[] =>
  text.split("\n\n").map((b) => b.replace(/^data: /, "").trim())
    .filter((d) => d && d !== "[DONE]")
    .flatMap((d) => { try { return [JSON.parse(d)]; } catch { return []; } });
const toolArgs = (chunks: any[]): string =>
  chunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? []).map((tc: any) => tc.function?.arguments ?? "").join("");
const finishReasons = (chunks: any[]): string[] =>
  chunks.map((c) => c.choices?.[0]?.finish_reason).filter(Boolean);

const toolStreamRequest = () => new Request("http://localhost:4000/v1/chat/completions", {
  method: "POST",
  headers: { Authorization: "Bearer test" },
  body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "list files" }], tools: SAMPLE_TOOLS, stream: true }),
});

describe("streaming tool-call resilience", () => {
  test("preserves tool-call arguments when the closing fragment omits its index", async () => {
    nextUpstreamResponse = sseResponse([
      event({ role: "assistant", content: null }),
      event(OPEN_TOOL),
      event(argFragment('{"command":"ls -la"')),
      event(argFragment("}", false)),
      event({}, "tool_calls"),
      "data: [DONE]\n\n",
    ]);

    const res = await handleChatCompletion(toolStreamRequest());
    const chunks = clientChunks(await res.text());

    expect(JSON.parse(toolArgs(chunks))).toEqual({ command: "ls -la" });
  });

  test("forwards the final events when the upstream stream omits the trailing blank line", async () => {
    nextUpstreamResponse = sseResponse([
      event({ role: "assistant", content: null }),
      event(OPEN_TOOL),
      event(argFragment('{"command":"ls -la"')),
      event(argFragment("}")),
      event({}, "tool_calls"),
      "data: [DONE]",
    ]);

    const res = await handleChatCompletion(toolStreamRequest());
    const text = await res.text();
    const chunks = clientChunks(text);

    expect(JSON.parse(toolArgs(chunks))).toEqual({ command: "ls -la" });
    expect(finishReasons(chunks)).toContain("tool_calls");
    expect(text).toContain("data: [DONE]");
  });

  test("readSSEStream yields the final event when the stream ends without a trailing blank line", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(enc.encode("data: first\n\n"));
        controller.enqueue(enc.encode("data: second"));
        controller.close();
      },
    });

    const events: string[] = [];
    for await (const e of readSSEStream(new Response(body))) events.push(e.data);

    expect(events).toEqual(["first", "second"]);
  });

  test("emits a terminal finish_reason when the upstream tool-call stream omits it", async () => {
    nextUpstreamResponse = sseResponse([
      event({ role: "assistant", content: null }),
      event({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } }] }),
      "data: [DONE]\n\n",
    ]);

    const res = await handleChatCompletion(toolStreamRequest());
    const chunks = clientChunks(await res.text());

    expect(finishReasons(chunks)).toContain("tool_calls");
  });
});

describe("handleChatCompletion, audio input", () => {
  const WAV_BASE64 = Buffer.from([...Buffer.from("RIFF"), 0x24, 0, 0, 0, ...Buffer.from("WAVEfmt ")]).toString("base64");
  const audioRequest = (inputAudio: Record<string, unknown>) => new Request("http://localhost:4000/v1/chat/completions", {
    method: "POST",
    headers: { "Authorization": "Bearer test" },
    body: JSON.stringify({
      model: "test-model",
      store: false,
      messages: [{ role: "user", content: [{ type: "text", text: "transcribe" }, { type: "input_audio", input_audio: inputAudio }] }],
    }),
  });

  test("forwards the part to the backend exactly as OpenAI defines it", async () => {
    const res = await handleChatCompletion(audioRequest({ data: WAV_BASE64, format: "wav" }));

    expect(res.status).toBe(200);
    const [message] = lastUpstreamBody!.messages as Array<{ content: unknown[] }>;
    expect(message!.content[1]).toEqual({ type: "input_audio", input_audio: { data: WAV_BASE64, format: "wav" } });
  });

  test.each([
    ["a format OpenAI does not accept", { data: WAV_BASE64, format: "flac" }],
    ["bytes that contradict the declared format", { data: WAV_BASE64, format: "mp3" }],
    ["a part without data", { format: "wav" }],
  ])("answers %s with a 400, without reaching the backend", async (_label, inputAudio) => {
    const res = await handleChatCompletion(audioRequest(inputAudio));

    expect(res.status).toBe(400);
    expect(lastUpstreamBody).toBeNull();
  });
});

describe("handleChatCompletion, malformed image input", () => {
  test.each([
    ["no image_url at all", { type: "image_url" }],
    ["an image_url without a url", { type: "image_url", image_url: {} }],
    ["a url that is not a string", { type: "image_url", image_url: { url: 42 } }],
  ])("answers %s with a 400, without reaching the backend", async (_label, part) => {
    getModelInfo.mockImplementationOnce(async () => modelTagged(["vision"]));
    const res = await handleChatCompletion(new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "test-model", store: false, messages: [{ role: "user", content: [part] }] }),
    }));

    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).not.toBe("Model does not accept images");
    expect(lastUpstreamBody).toBeNull();
  });

  test("refuses an image for a model the catalog lists without vision, before fetching it", async () => {
    const res = await handleChatCompletion(new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        store: false,
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/cat.png" } }] }],
      }),
    }));

    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toBe("Model does not accept images");
    expect(lastUpstreamBody).toBeNull();
  });
});

describe("handleChatCompletion, malformed content parts", () => {
  test("answers a null part with a 400 naming where it was lost, without reaching the backend", async () => {
    const res = await handleChatCompletion(new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        store: false,
        messages: [
          { role: "system", content: "be brief" },
          { role: "user", content: [{ type: "text", text: "hi" }, null] },
        ],
      }),
    }));

    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toBe("messages[1].content[1] is null, expected a content part object");
    expect(lastUpstreamBody).toBeNull();
  });
});

describe("handleChatCompletion, developer messages", () => {
  test("reach the backend as developer messages", async () => {
    const res = await handleChatCompletion(new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        store: false,
        messages: [{ role: "developer", content: "answer in French" }, { role: "user", content: "hi" }],
      }),
    }));

    expect(res.status).toBe(200);
    expect((lastUpstreamBody!.messages as unknown[])[0]).toEqual({ role: "developer", content: "answer in French" });
  });
});

// ---------------------------------------------------------------------------
// usage recording for streams and client aborts
// ---------------------------------------------------------------------------

describe("handleChatCompletion, usage recording", () => {
  function chatRequest(body: Record<string, unknown>, signal?: AbortSignal): Request {
    return new Request("http://localhost:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "Hi" }], ...body }),
      signal,
    });
  }

  function rows(): Record<string, unknown>[] {
    return recordUsageEvent.mock.calls.map(([row]) => row);
  }

  test("asks the backend for per-chunk usage on a streaming call", async () => {
    const res = await handleChatCompletion(chatRequest({ stream: true }));
    await res.text();

    expect(lastUpstreamBody?.stream_options).toEqual({ include_usage: true, continuous_usage_stats: true });
  });

  test("asks an external endpoint only for the standard final usage on a streaming call", async () => {
    getModelInfo.mockImplementationOnce(async () => modelFound({
      target: {
        type: "external",
        kind: "openai-compatible",
        baseUrl: `http://localhost:${mockPort}/v1`,
        credentials: [{ id: "cred-1", label: "team-a", headers: { authorization: "Bearer sk-test" } }],
        served: { id: "cred-1", label: "team-a", headers: { authorization: "Bearer sk-test" } },
      },
      specifier: "upstream-model",
      model: "upstream-model",
      type: "chat",
      maxContextLength: 131072,
      release: () => {},
    }));

    const res = await handleChatCompletion(chatRequest({ stream: true }));
    await res.text();

    expect(lastUpstreamBody?.stream_options).toEqual({ include_usage: true });
  });

  test("a model's requestParams cannot turn off continuous_usage_stats", async () => {
    getModelInfo.mockImplementationOnce(async () => modelFound({
      target: { type: "daemon", nodeId: "node-1", host: `localhost:${mockPort}`, installationId: "inst-1", driver: "vllm", authToken: null, tls: false },
      specifier: "test-model",
      model: "test-model",
      tags: ["tools"],
      requestParams: { "stream_options.continuous_usage_stats": "boolean" },
      maxContextLength: 131072,
      release: () => {},
    }));

    const res = await handleChatCompletion(chatRequest({ stream: true, stream_options: { continuous_usage_stats: false } }));
    await res.text();

    expect(lastUpstreamBody?.stream_options).toEqual({ include_usage: true, continuous_usage_stats: true });
  });

  for (const stream of [true, false]) {
    test(`a client abort before the backend headers gives 499 and one 0-token row (stream: ${stream})`, async () => {
      const backend = makeHoldingBackend("headers");
      nextUpstreamHandler = backend.handle;
      const client = new AbortController();

      const pending = handleChatCompletion(chatRequest({ stream }, client.signal));
      await backend.reached;
      client.abort();
      const res = await pending;

      expect(res.status).toBe(499);
      expect(rows()).toHaveLength(1);
      expect(rows()[0]).toMatchObject({ success: true, logged: false, inputTokens: 0, outputTokens: 0 });
    });
  }

  test("a client abort while the non-stream body arrives gives 499 and one 0-token row", async () => {
    const backend = makeHoldingBackend("body");
    nextUpstreamHandler = backend.handle;
    const client = new AbortController();

    const pending = handleChatCompletion(chatRequest({ stream: false }, client.signal));
    await backend.reached;
    client.abort();
    const res = await pending;

    expect(res.status).toBe(499);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ success: true, inputTokens: 0, outputTokens: 0 });
  });

  test("a client abort after the 200 gives exactly one row, with the usage seen so far", async () => {
    const chunks = makeChatSseChunksWithUsage("test-model", ["a", "b", "c", "d"]).slice(0, 2);
    nextUpstreamHandler = async () => new Response(makeControlledSseStream(chunks, "hold").stream, {
      headers: { "Content-Type": "text/event-stream" },
    });
    const client = new AbortController();

    const res = await handleChatCompletion(chatRequest({ stream: true }, client.signal));
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    await reader.read();
    await reader.read();
    client.abort();
    while (!(await reader.read()).done) {}

    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ success: true, logged: false, inputTokens: 5, outputTokens: 2 });
  });
});
