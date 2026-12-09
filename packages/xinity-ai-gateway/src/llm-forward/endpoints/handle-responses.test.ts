import { describe, test, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { makeChatSseResponse, makeChatJsonResponse, makeChatSseResponseWithInterleavedReasoning, makeChatJsonResponseWithToolCalls, makeChatSseResponseWithToolCalls, makeChatJsonResponseWithReasoning, makeChatSseResponseWithReasoning, MOCK_REASONING_TOKENS, mockBackendFetch, setupResponseTestMocks, waitForResponseStatus, requestWithParams, modelFound, makeChatSseChunksWithUsage, makeControlledSseStream, makeHoldingBackend, fireIdleTimeout, SSE_PROMPT_TOKENS, type SseStreamEnd } from "./test-helpers";

const mocks = setupResponseTestMocks();
const { checkAuth, getModelInfo, responseStore, saveResponse, logChatSync, recordUsageEvent } = mocks;

mockBackendFetch();

const { setSearchProvider } = await import("../tools/response-tools");
const { handleCreateResponseRequest, handleGetOrDeleteResponseRequest, handleCancelResponseRequest } = await import("./handle-responses");
const { withMetrics } = await import("../../metrics");
const { config } = await import("../../config");

let server: any;
let lastUpstreamBody: Record<string, unknown> | undefined;
/** The message list the backend was last asked to complete. */
let lastChatMessages: Array<{ role: string; content: unknown }> = [];
let backendAnswers: Promise<void> = Promise.resolve();
/** Answers for the next backend calls, in order. When it is empty, the default answers apply. */
let upstreamQueue: Array<(req: Request) => Response | Promise<Response>> = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/chat/completions") {
        await backendAnswers;
        const queued = upstreamQueue.shift();
        if (queued) {
          return queued(req);
        }
        const body = (await req.json()) as {
          stream?: boolean;
          reasoning_effort?: string;
          response_format?: { type?: string };
          tools?: Array<{ type: string; function?: { name: string } }>;
          messages?: Array<{ role: string; content: unknown }>;
        };
        lastUpstreamBody = body as Record<string, unknown>;
        lastChatMessages = body.messages ?? [];

        if (body.reasoning_effort === "interleave") {
          return makeChatSseResponseWithInterleavedReasoning("test-model");
        }
        if (body.reasoning_effort) {
          if (body.stream) return makeChatSseResponseWithReasoning("test-model", ["Hello"], ["Let me ", "think."]);
          return makeChatJsonResponseWithReasoning("test-model", "Hello", "Let me think.");
        }

        const userFunctionTool = body.tools?.find((t) =>
          t.type === "function" && t.function?.name !== "web_search" && t.function?.name !== "web_fetch"
        );
        if (userFunctionTool) {
          const firstFn = userFunctionTool;
          const toolCall = { id: "call_mock_1", name: firstFn.function!.name, arguments: '{"city":"Berlin"}' };
          if (body.stream) return makeChatSseResponseWithToolCalls("test-model", [toolCall]);
          return makeChatJsonResponseWithToolCalls("test-model", [toolCall]);
        }

        const wantsJson = body.response_format?.type === "json_schema" || body.response_format?.type === "json_object";
        const content = wantsJson ? JSON.stringify({ greeting: "Hello" }) : "Hello";
        if (body.stream) return makeChatSseResponse("test-model", [content]);
        return makeChatJsonResponse("test-model", content);
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  mocks.setMockPort(server.port);
});

afterEach(() => {
  mocks.clearAll();
  lastUpstreamBody = undefined;
  backendAnswers = Promise.resolve();
  upstreamQueue = [];
});

afterAll(() => {
  server.stop();
});

function modelReleasingTo(release: () => void) {
  return modelFound({
    target: { type: "daemon", nodeId: "node-1", host: `localhost:${server.port}`, installationId: "inst-1", driver: "vllm", authToken: null, tls: false },
    specifier: "test-model",
    model: "test-model",
    tags: [],
    maxContextLength: 131072,
    release,
  });
}

describe("handleResponses", () => {
  test("should create a non-streaming response", async () => {
    const req = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        input: "Hi",
      }),
    });

    const res = await handleCreateResponseRequest(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toStartWith("application/json");

    const body = (await res.json()) as any;
    expect(body.id).toContain("resp_");
    expect(body.object).toBe("response");
    expect(body.status).toBe("completed");
    expect(body.output?.[0]?.content?.[0]?.text).toBe("Hello");
    expect(checkAuth).toHaveBeenCalledWith("Bearer test");
    expect(getModelInfo).toHaveBeenCalledWith("org-1", "test-model", expect.any(Array));
    expect(responseStore.get(body.id)?.status).toBe("completed");
  });

  test("should accept the messages alias in place of input", async () => {
    const req = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "Hi" }],
      }),
    });

    const res = await handleCreateResponseRequest(req);
    expect(res.status).toBe(200);

    const body = (await res.json()) as any;
    expect(body.status).toBe("completed");
    expect(lastChatMessages).toEqual([{ role: "user", content: "Hi" }]);
  });

  test("should reject a request carrying neither input nor an alias", async () => {
    const req = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "test-model" }),
    });

    const res = await handleCreateResponseRequest(req);
    expect(res.status).toBe(400);

    const body = (await res.json()) as any;
    expect(body.error.message).toContain("input is required");
  });

  test("should create a streaming response", async () => {
    const req = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        input: "Hi",
        stream: true,
      }),
    });

    const res = await handleCreateResponseRequest(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");

    const text = await res.text();
    expect(text).toContain("event: response.created");
    expect(text).toContain("response.output_text.delta");
    expect(text).toContain("response.completed");
    expect(text).toContain("response.completed");

    expect(saveResponse.mock.calls.length).toBeGreaterThan(0);
    const responseId = saveResponse.mock.calls[0]?.[1] as string;
    expect(responseId).toContain("resp_");
    expect(responseStore.get(responseId)?.status).toBe("completed");
  });

  test("should create a background response", async () => {
    const req = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        input: "Hi",
        background: true,
      }),
    });

    const res = await handleCreateResponseRequest(req);
    expect(res.status).toBe(202);

    const body = (await res.json()) as any;
    expect(body.status).toBe("in_progress");
    expect(body.id).toContain("resp_");

    const stored = await waitForResponseStatus(responseStore, body.id, "completed");
    expect(stored?.status).toBe("completed");
    expect(stored?.output?.[0]?.content?.[0]?.text).toBe("Hello");
  });

  test("does not write a deleted background response back when generation finishes", async () => {
    let answerBackend = () => {};
    backendAnswers = new Promise((resolve) => { answerBackend = resolve; });
    let generationEnded = () => {};
    const ended = new Promise<void>((resolve) => { generationEnded = resolve; });
    getModelInfo.mockImplementationOnce(async () => modelReleasingTo(generationEnded));

    const handler = withMetrics("responses", handleCreateResponseRequest);
    const res = await handler(new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "test-model", input: "Hi", background: true }),
    }), server);
    expect(res.status).toBe(202);
    const { id } = (await res.json()) as { id: string };

    const deleteRes = await handleGetOrDeleteResponseRequest(requestWithParams(
      new Request(`http://localhost:4000/v1/responses/${id}`, {
        method: "DELETE",
        headers: { "Authorization": "Bearer test" },
      }),
      { responseId: id },
    ));
    expect(deleteRes.status).toBe(200);
    const writesBeforeDelete = saveResponse.mock.calls.length;

    answerBackend();
    await ended;

    expect(saveResponse.mock.calls.slice(writesBeforeDelete)).toEqual([]);
  });

  test("keeps the backend slot of a background response until generation ends, not until the 202", async () => {
    let answerBackend = () => {};
    backendAnswers = new Promise((resolve) => { answerBackend = resolve; });
    let releases = 0;
    getModelInfo.mockImplementationOnce(async () => modelReleasingTo(() => { releases++; }));

    const handler = withMetrics("responses", handleCreateResponseRequest);
    const res = await handler(new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "test-model", input: "Hi", background: true }),
    }), server);
    expect(res.status).toBe(202);
    expect(releases).toBe(0);

    answerBackend();
    const { id } = (await res.json()) as { id: string };
    await waitForResponseStatus(responseStore, id, "completed");
    await Bun.sleep(0);
    expect(releases).toBe(1);
  });

  test("should get a stored response", async () => {
    responseStore.set("resp_test", {
      id: "resp_test",
      object: "response",
      status: "completed",
    });

    const res = await handleGetOrDeleteResponseRequest(requestWithParams(
      new Request("http://localhost:4000/v1/responses/resp_test", {
        method: "GET",
        headers: { "Authorization": "Bearer test" },
      }),
      { responseId: "resp_test" },
    ));
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.id).toBe("resp_test");
    expect(checkAuth).toHaveBeenCalledWith("Bearer test");
  });

  test("should delete a stored response", async () => {
    responseStore.set("resp_delete", {
      id: "resp_delete",
      object: "response",
      status: "completed",
    });

    const res = await handleGetOrDeleteResponseRequest(requestWithParams(
      new Request("http://localhost:4000/v1/responses/resp_delete", {
        method: "DELETE",
        headers: { "Authorization": "Bearer test" },
      }),
      { responseId: "resp_delete" },
    ));
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.deleted).toBe(true);
    expect(responseStore.has("resp_delete")).toBe(false);
  });

  test("should accept tools parameter", async () => {
    const req = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        input: "Hi",
        tools: [{ type: "web_search" }],
      }),
    });

    const res = await handleCreateResponseRequest(req);
    expect(res.status).toBe(200);
    
    const body = (await res.json()) as any;
    expect(body.id).toContain("resp_");
    expect(body.object).toBe("response");
    expect(body.status).toBe("completed");
  });

  test("refuses web search while the egress policy is off", async () => {
    const originalMode = config.egress.mode;
    config.egress.mode = () => "off";
    try {
      const res = await handleCreateResponseRequest(new Request("http://localhost:4000/v1/responses", {
        method: "POST",
        headers: { "Authorization": "Bearer test" },
        body: JSON.stringify({ model: "test-model", input: "Hi", tools: [{ type: "web_search" }] }),
      }));

      expect(res.status).toBe(403);
      const body = (await res.json()) as any;
      expect(body.error.message).toContain("egress policy");
      expect(lastUpstreamBody).toBeUndefined();
    } finally {
      config.egress.mode = originalMode;
    }
  });

  test("should accept text config for structured output", async () => {
    const req = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        input: "Hi",
        text: {
          format: {
            type: "json_schema",
            json_schema: {
              name: "TestSchema",
              schema: { type: "object", properties: { greeting: { type: "string" } } },
            },
          },
        },
      }),
    });

    const res = await handleCreateResponseRequest(req);
    expect(res.status).toBe(200);

    const body = (await res.json()) as any;
    expect(body.id).toContain("resp_");
    expect(body.object).toBe("response");
    expect(body.status).toBe("completed");
    expect(body.output?.[0]?.content?.[0]?.text).toBe(JSON.stringify({ greeting: "Hello" }));
  });

  test("should cache response when store is false", async () => {
    const req = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        input: "Hi",
        store: false,
      }),
    });

    const res = await handleCreateResponseRequest(req);
    expect(res.status).toBe(200);

    const body = (await res.json()) as any;
    expect(responseStore.has(body.id)).toBe(true);
  });

  test("should reject background requests that opt out of storage", async () => {
    const req = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        input: "Hi",
        background: true,
        store: false,
      }),
    });

    const res = await handleCreateResponseRequest(req);
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error.message).toContain("'background' requires 'store' to be true");
  });

  describe("call logging", () => {
    const cases: Array<[store: boolean | undefined, collectData: boolean, logged: boolean]> = [
      [undefined, true, true],
      [undefined, false, false],
      [false, true, false],
      [true, false, true],
    ];

    test.each(cases)("store %p with collectData %p logs %p", async (store, collectData, logged) => {
      checkAuth.mockImplementationOnce(async () => ({
        orgId: "org-1",
        keyId: "key-1",
        applicationId: "app-1",
        collectData,
      }));

      const req = new Request("http://localhost:4000/v1/responses", {
        method: "POST",
        headers: { "Authorization": "Bearer test" },
        body: JSON.stringify({ model: "test-model", input: "Hi", store }),
      });

      const res = await handleCreateResponseRequest(req);
      expect(res.status).toBe(200);
      expect(logChatSync).toHaveBeenCalledTimes(logged ? 1 : 0);
    });
  });

  test("should include metadata in response", async () => {
    const req = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        input: "Hi",
        metadata: { trace_id: "trace-123" },
      }),
    });

    const res = await handleCreateResponseRequest(req);
    expect(res.status).toBe(200);

    const body = (await res.json()) as any;
    expect(body.metadata).toEqual({ trace_id: "trace-123" });
  });

  function chainedRequest(previousResponseId: string): Request {
    return new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "test-model", input: "Hi", previous_response_id: previousResponseId }),
    });
  }

  test("should return 404 for unknown previous_response_id", async () => {
    const res = await handleCreateResponseRequest(chainedRequest("resp_99999999-9999-4999-8999-999999999999"));
    expect(res.status).toBe(404);
  });

  test("rejects a malformed previous_response_id rather than looking it up", async () => {
    const res = await handleCreateResponseRequest(chainedRequest("resp_missing"));
    expect(res.status).toBe(400);
  });

  test("should return function_call output items when model calls a function tool", async () => {
    const req = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        input: "What is the weather in Berlin?",
        tools: [{
          type: "function",
          name: "get_weather",
          description: "Get weather for a city",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        }],
      }),
    });

    const res = await handleCreateResponseRequest(req);
    expect(res.status).toBe(200);

    const body = (await res.json()) as any;
    expect(body.status).toBe("completed");

    const functionCallItem = body.output?.find((item: any) => item.type === "function_call");
    expect(functionCallItem).toBeDefined();
    expect(functionCallItem.name).toBe("get_weather");
    expect(functionCallItem.status).toBe("completed");
    expect(functionCallItem.call_id).toBeDefined();
    expect(functionCallItem.arguments).toBe('{"city":"Berlin"}');
  });

  test("should reject function tools when catalog explicitly says model does not support them", async () => {
    getModelInfo.mockImplementationOnce(async () => modelFound({
      target: { type: "daemon", nodeId: "node-1", host: `localhost:${server.port}`, installationId: "inst-1", driver: "vllm", authToken: null, tls: false },
      specifier: "test-model",
      model: "test-model",
      tags: [],
      maxContextLength: 131072,
      release: () => {},
    }));

    const req = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        input: "Hi",
        tools: [{
          type: "function",
          name: "get_weather",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        }],
      }),
    });

    const res = await handleCreateResponseRequest(req);
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error.message).toContain("tool use");
  });

  test("should allow function tools when catalog entry is missing (legacy fallback, tags undefined)", async () => {
    getModelInfo.mockImplementationOnce(async () => modelFound({
      target: { type: "daemon", nodeId: "node-1", host: `localhost:${server.port}`, installationId: "inst-1", driver: "vllm", authToken: null, tls: false },
      specifier: "test-model",
      model: "test-model",
      tags: undefined,
      maxContextLength: 131072,
      release: () => {},
    }));

    const req = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        input: "What is the weather in Berlin?",
        tools: [{
          type: "function",
          name: "get_weather",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        }],
      }),
    });

    const res = await handleCreateResponseRequest(req);
    expect(res.status).toBe(200);
  });

  test("should reject structured output when catalog explicitly says model does not support tools", async () => {
    getModelInfo.mockImplementationOnce(async () => modelFound({
      target: { type: "daemon", nodeId: "node-1", host: `localhost:${server.port}`, installationId: "inst-1", driver: "vllm", authToken: null, tls: false },
      specifier: "test-model",
      model: "test-model",
      tags: [],
      maxContextLength: 131072,
      release: () => {},
    }));

    const req = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        input: "Hi",
        text: {
          format: {
            type: "json_schema",
            json_schema: {
              name: "TestSchema",
              schema: { type: "object", properties: { greeting: { type: "string" } } },
            },
          },
        },
      }),
    });

    const res = await handleCreateResponseRequest(req);
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error.message).toContain("structured output");
  });

  test("should allow structured output when catalog entry is missing (legacy fallback, tags undefined)", async () => {
    getModelInfo.mockImplementationOnce(async () => modelFound({
      target: { type: "daemon", nodeId: "node-1", host: `localhost:${server.port}`, installationId: "inst-1", driver: "vllm", authToken: null, tls: false },
      specifier: "test-model",
      model: "test-model",
      tags: undefined,
      maxContextLength: 131072,
      release: () => {},
    }));

    const req = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        input: "Hi",
        text: {
          format: {
            type: "json_schema",
            json_schema: {
              name: "TestSchema",
              schema: { type: "object", properties: { greeting: { type: "string" } } },
            },
          },
        },
      }),
    });

    const res = await handleCreateResponseRequest(req);
    expect(res.status).toBe(200);
  });

  test("should accept function_call_output in input for multi-turn tool use", async () => {
    // First, create a response that ends with a function_call
    const req1 = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        input: "What is the weather?",
        tools: [{
          type: "function",
          name: "get_weather",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        }],
      }),
    });

    const res1 = await handleCreateResponseRequest(req1);
    const body1 = (await res1.json()) as any;
    const responseId = body1.id;

    // Now send a follow-up with function_call_output
    const functionCallItem = body1.output?.find((item: any) => item.type === "function_call");
    const req2 = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        input: [
          { type: "function_call_output", call_id: functionCallItem.call_id, output: '{"temp": 20}' },
        ],
        previous_response_id: responseId,
      }),
    });

    const res2 = await handleCreateResponseRequest(req2);
    expect(res2.status).toBe(200);

    const body2 = (await res2.json()) as any;
    expect(body2.status).toBe("completed");
    expect(body2.previous_response_id).toBe(responseId);
  });

  test("accepts a client-kept tool round trip with reasoning items, without a stored response", async () => {
    const res = await handleCreateResponseRequest(new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        store: false,
        input: [
          { role: "user", content: "Weather in Berlin and Paris?" },
          { type: "reasoning", id: "rs_1", summary: [] },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "Checking both." }] },
          { type: "function_call", call_id: "call_berlin", name: "get_weather", arguments: '{"city":"Berlin"}' },
          { type: "function_call", call_id: "call_paris", name: "get_weather", arguments: '{"city":"Paris"}' },
          { type: "function_call_output", call_id: "call_berlin", output: '{"temp":20}' },
          { type: "function_call_output", call_id: "call_paris", output: '{"temp":18}' },
        ],
      }),
    }));

    expect(res.status).toBe(200);
    expect(lastChatMessages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool"]);
    expect(lastChatMessages[1]).toMatchObject({
      tool_calls: [
        { id: "call_berlin", function: { name: "get_weather", arguments: '{"city":"Berlin"}' } },
        { id: "call_paris", function: { name: "get_weather", arguments: '{"city":"Paris"}' } },
      ],
    });
  });

  test("should forward reasoning.effort upstream as reasoning_effort", async () => {
    const req = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        input: "Hi",
        reasoning: { effort: "high" },
      }),
    });

    const res = await handleCreateResponseRequest(req);
    expect(res.status).toBe(200);
    expect(lastUpstreamBody?.reasoning_effort).toBe("high");
  });

  test("should forward an effort value outside OpenAI's enum verbatim", async () => {
    const req = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        input: "Hi",
        reasoning: { effort: "minimal" },
      }),
    });

    const res = await handleCreateResponseRequest(req);
    expect(res.status).toBe(200);
    expect(lastUpstreamBody?.reasoning_effort).toBe("minimal");
  });

  test("should omit reasoning_effort upstream when the client sends no effort", async () => {
    const req = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "test-model", input: "Hi" }),
    });

    await handleCreateResponseRequest(req);
    expect(lastUpstreamBody).toBeDefined();
    expect(lastUpstreamBody).not.toHaveProperty("reasoning_effort");
  });

  test("should omit reasoning_effort upstream when the client sends no reasoning block at all", async () => {
    const req = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "test-model", input: "Hi", reasoning: {} }),
    });

    await handleCreateResponseRequest(req);
    expect(lastUpstreamBody).toBeDefined();
    expect(lastUpstreamBody).not.toHaveProperty("reasoning_effort");
  });

  test("should not forward an explicit null effort to the backend", async () => {
    const req = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        input: "Hi",
        reasoning: { effort: null },
      }),
    });

    const res = await handleCreateResponseRequest(req);
    expect(res.status).toBe(200);
    expect(lastUpstreamBody).toBeDefined();
    expect(lastUpstreamBody).not.toHaveProperty("reasoning_effort");
  });

  test("should return a reasoning output item ahead of the message and real reasoning_tokens", async () => {
    const req = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        input: "Hi",
        reasoning: { effort: "high" },
      }),
    });

    const res = await handleCreateResponseRequest(req);
    const body = (await res.json()) as any;

    expect(body.output?.[0]?.type).toBe("reasoning");
    expect(body.output?.[0]?.summary?.[0]).toEqual({ type: "summary_text", text: "Let me think." });
    expect(body.output?.[1]?.type).toBe("message");
    expect(body.output?.[1]?.content?.[0]?.text).toBe("Hello");
    expect(body.usage?.output_tokens_details?.reasoning_tokens).toBe(MOCK_REASONING_TOKENS);
    expect(body.reasoning).toEqual({ effort: "high", summary: null });
  });

  test("should emit the reasoning event sequence when streaming", async () => {
    const req = new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        input: "Hi",
        stream: true,
        reasoning: { effort: "high" },
      }),
    });

    const res = await handleCreateResponseRequest(req);
    expect(res.status).toBe(200);
    const text = await res.text();

    expect(text).toContain("response.reasoning_summary_part.added");
    expect(text).toContain("response.reasoning_summary_text.delta");
    expect(text).toContain("response.reasoning_summary_text.done");
    expect(text).toContain("response.reasoning_summary_part.done");

    const events = text.split("\n\n").filter(Boolean).map((block) => {
      const dataLine = block.split("\n").find((l) => l.startsWith("data: "))!;
      return JSON.parse(dataLine.slice(6));
    });

    // Reasoning precedes the message, so it takes output_index 0 and pushes the message to 1
    const reasoningDeltas = events.filter((e) => e.type === "response.reasoning_summary_text.delta");
    expect(reasoningDeltas.map((e) => e.delta).join("")).toBe("Let me think.");
    expect(reasoningDeltas.every((e) => e.output_index === 0)).toBe(true);

    const textDeltas = events.filter((e) => e.type === "response.output_text.delta");
    expect(textDeltas.length).toBeGreaterThan(0);
    expect(textDeltas.every((e) => e.output_index === 1)).toBe(true);

    const sequenceNumbers = events.map((e) => e.sequence_number);
    expect(sequenceNumbers).toEqual([...sequenceNumbers].sort((a, b) => a - b));

    const completed = events.find((e) => e.type === "response.completed");
    expect(completed.response.output[0].type).toBe("reasoning");
    expect(completed.response.output[0].summary[0].text).toBe("Let me think.");
    expect(completed.response.usage.output_tokens_details.reasoning_tokens).toBe(MOCK_REASONING_TOKENS);
  });

  test("should complete every reasoning item when reasoning resumes after content", async () => {
    const res = await handleCreateResponseRequest(new Request("http://x/v1/responses", {
      method: "POST",
      headers: { authorization: "Bearer k", "content-type": "application/json" },
      body: JSON.stringify({ model: "test-model", input: "Hi", stream: true, reasoning: { effort: "interleave" } }),
    }));
    const events = (await res.text()).split("\n\n").filter(Boolean).flatMap((block) => {
      const line = block.split("\n").find((l) => l.startsWith("data: "));
      try { return [JSON.parse(line!.slice(6))]; } catch { return []; }
    });

    const added = events.filter((e) => e.type === "response.output_item.added");
    const done = events.filter((e) => e.type === "response.output_item.done");
    expect(added.map((e) => e.item.type)).toEqual(["reasoning", "message", "reasoning"]);
    // Completion order follows finish time, not add order: the message item is finalized last.
    expect(done.map((e) => e.output_index).sort()).toEqual(added.map((e) => e.output_index).sort());

    const reasoningIds = added.filter((e) => e.item.type === "reasoning").map((e) => e.item.id);
    expect(new Set(reasoningIds).size).toBe(2);

    const completed = events.find((e) => e.type === "response.completed");
    expect(completed.response.output.map((o: { type: string }) => o.type)).toEqual(["reasoning", "reasoning", "message"]);
    expect(completed.response.output[0].summary[0].text).toBe("first block");
    expect(completed.response.output[1].summary[0].text).toBe("second block");
  });

  // A chained request sends only the new turn, so everything before it has to come from
  // storage. Reading back only the previous answer left the model unable to see the question
  // it had answered.
  describe("conversation state", () => {
    async function turn(input: unknown, previousResponseId?: string) {
      const req = new Request("http://localhost:4000/v1/responses", {
        method: "POST",
        headers: { "Authorization": "Bearer test" },
        body: JSON.stringify({
          model: "test-model",
          input,
          ...(previousResponseId ? { previous_response_id: previousResponseId } : {}),
        }),
      });
      const res = await handleCreateResponseRequest(req);
      expect(res.status).toBe(200);
      return (await res.json()) as any;
    }

    test("carries the earlier question and answer into the next turn", async () => {
      const first = await turn("u1");
      await turn("u2", first.id);

      expect(lastChatMessages.map((m) => [m.role, m.content])).toEqual([
        ["user", "u1"],
        ["assistant", "Hello"],
        ["user", "u2"],
      ]);
    });

    test("keeps carrying it as the conversation grows", async () => {
      const first = await turn("u1");
      const second = await turn("u2", first.id);
      await turn("u3", second.id);

      expect(lastChatMessages.map((m) => m.content)).toEqual([
        "u1", "Hello", "u2", "Hello", "u3",
      ]);
    });

    test("stores its own answer alongside the question, so the next turn can read both back", async () => {
      const first = await turn("u1");
      const second = await turn("u2", first.id);

      expect(mocks.responseMessages.get(second.id)?.map((m: any) => m.content))
        .toEqual(["u1", "Hello", "u2", "Hello"]);
    });

    test("stores the first turn's answer without needing a second turn to derive it", async () => {
      const first = await turn("u1");

      expect(mocks.responseMessages.get(first.id)?.map((m: any) => m.content))
        .toEqual(["u1", "Hello"]);
    });

    test("sends only the new turn when nothing is chained", async () => {
      await turn("u1");
      expect(lastChatMessages.map((m) => m.content)).toEqual(["u1"]);
    });
  });
});

describe("handleResponses, audio input", () => {
  const audioPart = { type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } };
  const responsesRequest = (payload: Record<string, unknown>) => new Request("http://localhost:4000/v1/responses", {
    method: "POST",
    headers: { "Authorization": "Bearer test" },
    body: JSON.stringify({ model: "test-model", ...payload }),
  });

  test.each([
    ["an input list", { input: [{ role: "user", content: [{ type: "input_text", text: "hi" }, audioPart] }] }],
    ["a single input message", { input: { role: "user", content: [audioPart] } }],
    ["the messages alias", { messages: [{ role: "user", content: [audioPart] }] }],
  ])("refuses audio in %s rather than dropping it", async (_label, payload) => {
    const res = await handleCreateResponseRequest(responsesRequest(payload));

    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toContain("input_audio is not supported by /v1/responses");
    expect(lastUpstreamBody).toBeUndefined();
  });
});

describe("handleResponses, image input", () => {
  const PNG_DATA_URI = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwADhQGAWjR9awAAAABJRU5ErkJggg==";

  test("forwards an input_image part in OpenAI's shape to the model", async () => {
    const res = await handleCreateResponseRequest(new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        store: false,
        input: [{ role: "user", content: [{ type: "input_text", text: "what is this" }, { type: "input_image", image_url: PNG_DATA_URI }] }],
      }),
    }));

    expect(res.status).toBe(200);
    const [message] = lastChatMessages;
    expect(message!.content).toEqual([
      { type: "text", text: "what is this" },
      { type: "image_url", image_url: { url: PNG_DATA_URI } },
    ]);
  });

  test("refuses an input_image that names an uploaded file, since there is no file store to read it from", async () => {
    const res = await handleCreateResponseRequest(new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        input: [{ role: "user", content: [{ type: "input_text", text: "hi" }, { type: "input_image", file_id: "file-abc" }] }],
      }),
    }));

    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toContain("input_image requires an image_url string");
    expect(lastUpstreamBody).toBeUndefined();
  });
});

describe("handleResponses, content parts OpenAI does not define", () => {
  const responsesRequest = (input: unknown) => new Request("http://localhost:4000/v1/responses", {
    method: "POST",
    headers: { "Authorization": "Bearer test" },
    body: JSON.stringify({ model: "test-model", store: false, input }),
  });

  test.each([
    ["an input_file part", [{ role: "user", content: [{ type: "input_file", file_data: "JVBERi0=" }] }], "input[0].content[0]: input_file parts are not supported by the inference backends"],
    ["chat's image_url shape", [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }], "input[0].content[0]: image_url is not allowed in user messages. Allowed: input_text, input_image"],
    ["output_text outside an assistant message", [{ role: "user", content: [{ type: "output_text", text: "hi" }] }], "input[0].content[0]: output_text is not allowed in user messages. Allowed: input_text, input_image"],
    ["a bare string part", [{ role: "user", content: ["hi"] }], "input[0].content[0] is string, expected a content part object"],
  ])("refuses %s with a 400, without reaching the backend", async (_label, input, message) => {
    const res = await handleCreateResponseRequest(responsesRequest(input));

    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toBe(message);
    expect(lastUpstreamBody).toBeUndefined();
  });

  test("replays earlier assistant output and refusals as text", async () => {
    const res = await handleCreateResponseRequest(responsesRequest([
      { role: "user", content: [{ type: "input_text", text: "hi" }] },
      { role: "assistant", content: [{ type: "output_text", text: "hello" }] },
      { role: "user", content: [{ type: "input_text", text: "do something bad" }] },
      { role: "assistant", content: [{ type: "refusal", refusal: "I can't help with that." }] },
      { role: "user", content: [{ type: "input_text", text: "why not?" }] },
    ]));

    expect(res.status).toBe(200);
    expect(lastChatMessages.map((m) => m.content)).toEqual(["hi", "hello", "do something bad", "I can't help with that.", "why not?"]);
  });
});

describe("handleResponses, instruction messages", () => {
  const responsesRequest = (input: unknown) => new Request("http://localhost:4000/v1/responses", {
    method: "POST",
    headers: { "Authorization": "Bearer test" },
    body: JSON.stringify({ model: "test-model", store: false, input }),
  });

  test("passes a developer message to the backend as a developer message", async () => {
    const res = await handleCreateResponseRequest(responsesRequest([
      { role: "developer", content: [{ type: "input_text", text: "answer in French" }] },
      { role: "user", content: "hi" },
    ]));

    expect(res.status).toBe(200);
    expect(lastChatMessages[0]).toEqual({ role: "developer", content: "answer in French" });
  });

  test("joins a system message's text parts into the single string a system turn holds", async () => {
    const res = await handleCreateResponseRequest(responsesRequest([
      { role: "system", content: [{ type: "input_text", text: "be brief" }, { type: "input_text", text: "be kind" }] },
      { role: "user", content: "hi" },
    ]));

    expect(res.status).toBe(200);
    expect(lastChatMessages[0]).toEqual({ role: "system", content: "be brief\nbe kind" });
  });

  test("refuses an image in a developer message", async () => {
    const res = await handleCreateResponseRequest(responsesRequest([
      { role: "developer", content: [{ type: "input_image", image_url: "https://example.com/a.png" }] },
      { role: "user", content: "hi" },
    ]));

    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toBe("input[0].content[0]: input_image is not allowed in developer messages. Allowed: input_text");
  });
});

// ---------------------------------------------------------------------------
// Usage recording of aborted, failed and cancelled runs
// ---------------------------------------------------------------------------

describe("handleResponses, usage recording", () => {
  const STEP1_USAGE = { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 };
  const webSearchCall = [{ id: "call_ws1", name: "web_search", arguments: '{"query":"Berlin"}' }];

  beforeAll(() => {
    setSearchProvider({
      search: async () => [{ title: "Berlin", url: "https://example.com/berlin", content: "Berlin is a city." }],
    });
  });

  afterAll(() => {
    setSearchProvider(null);
  });

  function rows() {
    return recordUsageEvent.mock.calls.map(([row]) => row);
  }

  async function waitForRows(count: number, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (rows().length < count && Date.now() < deadline) {
      await Bun.sleep(5);
    }
    // A short extra wait, so that a second row has time to arrive.
    await Bun.sleep(20);
    return rows();
  }

  function sseBackend(chunks: string[], end: SseStreamEnd, options: { gateAfter?: number } = {}) {
    return () => new Response(makeControlledSseStream(chunks, end, options).stream, {
      headers: { "Content-Type": "text/event-stream" },
    });
  }

  /** A status that the AI SDK does not retry, so the run fails at once. */
  const backendError = () => Response.json({ error: { message: "bad request" } }, { status: 400 });

  function responsesRequest(body: Record<string, unknown>, signal?: AbortSignal) {
    return new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "test-model", input: "Hi", ...body }),
      signal,
    });
  }

  /** Reads the client stream until it holds `count` text deltas. */
  async function readTextDeltas(res: Response, count: number) {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (text.split("event: response.output_text.delta").length - 1 < count) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`stream ended after: ${text}`);
      text += decoder.decode(value);
    }
    return reader;
  }

  test("stream, client abort in step 1: one successful row with the tokens of the last chunk", async () => {
    upstreamQueue.push(sseBackend(makeChatSseChunksWithUsage("test-model", ["a", "b", "c"]), "hold", { gateAfter: 2 }));
    const client = new AbortController();

    const res = await handleCreateResponseRequest(responsesRequest({ stream: true }, client.signal));
    const reader = await readTextDeltas(res, 2);
    client.abort();
    await reader.cancel().catch(() => {});

    const recorded = await waitForRows(1);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ success: true, logged: false, inputTokens: SSE_PROMPT_TOKENS, outputTokens: 2 });
  });

  test("stream with a tool, client abort in step 2: the usage of step 1 plus the last chunk of step 2", async () => {
    upstreamQueue.push(() => makeChatSseResponseWithToolCalls("test-model", webSearchCall, STEP1_USAGE));
    upstreamQueue.push(sseBackend(makeChatSseChunksWithUsage("test-model", ["a", "b", "c"]), "hold", { gateAfter: 2 }));
    const client = new AbortController();

    const res = await handleCreateResponseRequest(responsesRequest({ stream: true, tools: [{ type: "web_search" }] }, client.signal));
    const reader = await readTextDeltas(res, 2);
    client.abort();
    await reader.cancel().catch(() => {});

    const recorded = await waitForRows(1);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      success: true,
      inputTokens: STEP1_USAGE.prompt_tokens + SSE_PROMPT_TOKENS,
      outputTokens: STEP1_USAGE.completion_tokens + 2,
    });
  });

  test("stream with a tool, backend error in step 2: one failed row with the usage of step 1", async () => {
    upstreamQueue.push(() => makeChatSseResponseWithToolCalls("test-model", webSearchCall, STEP1_USAGE));
    upstreamQueue.push(backendError);

    const res = await handleCreateResponseRequest(responsesRequest({ stream: true, tools: [{ type: "web_search" }] }));
    expect(await res.text()).toContain("response.failed");

    const recorded = await waitForRows(1);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ success: false, inputTokens: 10, outputTokens: 4 });
  });

  test("stream, idle timeout: one failed row with the tokens of the last chunk", async () => {
    upstreamQueue.push(sseBackend(makeChatSseChunksWithUsage("test-model", ["a", "b"]).slice(0, 2), "hold"));

    const res = await handleCreateResponseRequest(responsesRequest({ stream: true }));
    const reader = await readTextDeltas(res, 2);
    fireIdleTimeout();
    let rest = "";
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      rest += new TextDecoder().decode(chunk.value);
    }
    expect(rest).toContain("response.failed");

    const recorded = await waitForRows(1);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ success: false, inputTokens: SSE_PROMPT_TOKENS, outputTokens: 2 });
  });

  test("blocking run, backend error in step 2: one failed row with the usage of step 1", async () => {
    upstreamQueue.push(() => makeChatJsonResponseWithToolCalls("test-model", webSearchCall, STEP1_USAGE));
    upstreamQueue.push(backendError);

    // A blocking run gives its error to the caller, as before.
    await expect(handleCreateResponseRequest(responsesRequest({ tools: [{ type: "web_search" }] }))).rejects.toThrow("bad request");

    const recorded = await waitForRows(1);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ success: false, inputTokens: 10, outputTokens: 4 });
  });

  test("blocking run, client abort in step 2: one successful row with the usage of step 1", async () => {
    const holding = makeHoldingBackend("headers");
    upstreamQueue.push(() => makeChatJsonResponseWithToolCalls("test-model", webSearchCall, STEP1_USAGE));
    upstreamQueue.push(holding.handle);
    const client = new AbortController();

    const pending = handleCreateResponseRequest(responsesRequest({ tools: [{ type: "web_search" }] }, client.signal));
    await holding.reached;
    client.abort();
    await expect(pending).rejects.toThrow();

    const recorded = await waitForRows(1);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ success: true, logged: false, inputTokens: 10, outputTokens: 4 });
  });

  test("background run, cancelled in step 1: one successful row with the run total", async () => {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    let reached!: () => void;
    const backendReached = new Promise<void>((resolve) => { reached = resolve; });
    upstreamQueue.push(async () => {
      reached();
      await answered;
      return makeChatJsonResponseWithToolCalls("test-model", webSearchCall, STEP1_USAGE);
    });

    const res = await handleCreateResponseRequest(responsesRequest({ background: true, tools: [{ type: "web_search" }] }));
    const { id } = await res.json() as { id: string };
    await backendReached;
    const cancel = await handleCancelResponseRequest(requestWithParams(
      new Request(`http://localhost:4000/v1/responses/${id}/cancel`, { method: "POST", headers: { "Authorization": "Bearer test" } }),
      { responseId: id },
    ));
    expect(cancel.status).toBe(200);
    answer();

    const recorded = await waitForRows(1);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ success: true, logged: false, inputTokens: 10, outputTokens: 4 });
    expect(responseStore.get(id)?.status).toBe("cancelled");
  });

  test("background run, failure in step 2: one failed row with the usage of step 1", async () => {
    upstreamQueue.push(() => makeChatJsonResponseWithToolCalls("test-model", webSearchCall, STEP1_USAGE));
    upstreamQueue.push(backendError);

    const res = await handleCreateResponseRequest(responsesRequest({ background: true, tools: [{ type: "web_search" }] }));
    const { id } = await res.json() as { id: string };
    expect(await waitForResponseStatus(responseStore, id, "failed")).not.toBeNull();

    const recorded = await waitForRows(1);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ success: false, inputTokens: 10, outputTokens: 4 });
  });

  test("background run: an abort of the request signal after the 202 does not stop the run", async () => {
    let answer!: () => void;
    backendAnswers = new Promise((resolve) => { answer = resolve; });
    const client = new AbortController();

    const res = await handleCreateResponseRequest(responsesRequest({ background: true }, client.signal));
    expect(res.status).toBe(202);
    const { id } = await res.json() as { id: string };
    client.abort();
    answer();

    expect(await waitForResponseStatus(responseStore, id, "completed")).not.toBeNull();
    const recorded = await waitForRows(1);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ success: true });
  });
});

describe("handleResponses, backend failures", () => {
  let failing: ReturnType<typeof Bun.serve>;
  let closedPort: number;

  beforeAll(() => {
    failing = Bun.serve({
      port: 0,
      async fetch(req) {
        const { model } = (await req.json()) as { model: string };
        if (model === "slow") {
          await Bun.sleep(2000);
          return makeChatJsonResponse("slow", "too late");
        }
        const status = Number(model.replace("status-", ""));
        return Response.json(
          { error: { message: `backend says ${status}` } },
          { status, headers: { "retry-after-ms": "1" } },
        );
      },
    });
    const probe = Bun.serve({ port: 0, fetch: () => new Response() });
    closedPort = probe.port!;
    probe.stop(true);
  });

  afterAll(() => {
    failing.stop(true);
  });

  async function respondFrom(port: number, specifier: string): Promise<Response> {
    getModelInfo.mockImplementationOnce(async () => modelFound({
      target: { type: "daemon", nodeId: "node-1", host: `localhost:${port}`, installationId: "inst-1", driver: "vllm", authToken: null, tls: false },
      specifier,
      model: specifier,
      tags: [],
      maxContextLength: 131072,
      release: () => {},
    }));
    return handleCreateResponseRequest(new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "test-model", input: "Hi" }),
    }));
  }

  test("passes a backend 4xx through with its message", async () => {
    const res = await respondFrom(failing.port!, "status-400");
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toContain("backend says 400");
  });

  test("reports a backend 500 that persists through retries as 502", async () => {
    const res = await respondFrom(failing.port!, "status-500");
    expect(res.status).toBe(502);
  });

  test("keeps a backend 503 as 503", async () => {
    const res = await respondFrom(failing.port!, "status-503");
    expect(res.status).toBe(503);
  });

  test("reports a backend that exceeds the timeout as 504", async () => {
    const originalTimeout = config.inference.backendTimeoutMs;
    config.inference.backendTimeoutMs = () => 100;
    try {
      const res = await respondFrom(failing.port!, "slow");
      expect(res.status).toBe(504);
    } finally {
      config.inference.backendTimeoutMs = originalTimeout;
    }
  });

  test("reports a refused connection as 503 with Retry-After", async () => {
    const res = await respondFrom(closedPort, "status-200");
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).not.toBeNull();
  }, 15_000);
});
