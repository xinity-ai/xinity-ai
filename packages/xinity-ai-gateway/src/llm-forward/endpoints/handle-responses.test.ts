import { describe, test, expect, beforeAll, afterAll, afterEach, spyOn } from "bun:test";
import { makeChatSseResponse, makeChatJsonResponse, makeChatSseResponseWithInterleavedReasoning, makeChatJsonResponseWithToolCalls, makeChatSseResponseWithToolCalls, makeChatJsonResponseWithReasoning, makeChatSseResponseWithReasoning, MOCK_REASONING_TOKENS, mockBackendFetch, setupResponseTestMocks, waitForResponseStatus, requestWithParams, modelFound } from "./test-helpers";

const mocks = setupResponseTestMocks();
const { checkAuth, getModelInfo, responseStore, saveResponse, logChatSync } = mocks;

mockBackendFetch();

const { handleCreateResponseRequest, handleGetOrDeleteResponseRequest } = await import("./handle-responses");
const { setSearchProvider } = await import("../tools/response-tools");
const { getSearchProvider } = await import("../tools/search-providers");
const { withMetrics } = await import("../../metrics");
const { config } = await import("../../config");

let server: any;
let lastUpstreamBody: Record<string, unknown> | undefined;
/** The message list the backend was last asked to complete. */
let lastChatMessages: Array<{ role: string; content: unknown }> = [];
let backendAnswers: Promise<void> = Promise.resolve();

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/chat/completions") {
        await backendAnswers;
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
});

afterAll(() => {
  server.stop();
});

function modelTagged(tags: string[], release: () => void = () => {}) {
  return modelFound({
    target: { type: "daemon", nodeId: "node-1", host: `localhost:${server.port}`, installationId: "inst-1", driver: "vllm", authToken: null, tls: false },
    specifier: "test-model",
    model: "test-model",
    tags,
    maxContextLength: 131072,
    release,
  });
}

function modelReleasingTo(release: () => void) {
  return modelTagged([], release);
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
    const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
    setSearchProvider(getSearchProvider({ provider: "parallel", credential: "https://mcp.parallel.ai/mcp?tools=web_search" }));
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
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(lastUpstreamBody).toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
      setSearchProvider(null);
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

  test("runs background requests that opt out of storage without storing them", async () => {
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
    expect(res.status).toBe(202);
    const body = (await res.json()) as any;
    const completed = await waitForResponseStatus(responseStore, body.id, "completed");
    expect(completed?.store).toBe(false);
  });

  describe("call logging", () => {
    const cases: Array<[store: boolean | undefined, collectData: boolean, enforceCollectData: boolean, logged: boolean]> = [
      [undefined, true, false, true],
      [undefined, false, false, false],
      [false, true, false, false],
      [true, false, false, true],
      [false, true, true, true],
      [true, false, true, false],
      [undefined, false, true, false],
    ];

    test.each(cases)("store %p with collectData %p, enforced %p, logs and stores %p", async (store, collectData, enforceCollectData, logged) => {
      checkAuth.mockImplementationOnce(async () => ({
        orgId: "org-1",
        keyId: "key-1",
        applicationId: "app-1",
        collectData,
        enforceCollectData,
      }));

      const req = new Request("http://localhost:4000/v1/responses", {
        method: "POST",
        headers: { "Authorization": "Bearer test" },
        body: JSON.stringify({ model: "test-model", input: "Hi", store }),
      });

      const res = await handleCreateResponseRequest(req);
      expect(res.status).toBe(200);
      expect(logChatSync).toHaveBeenCalledTimes(logged ? 1 : 0);
      const body = (await res.json()) as any;
      expect(body.store).toBe(logged);
    });
  });

  describe("key that enforces no logging", () => {
    const keepsNoData = async () => ({
      orgId: "org-1",
      keyId: "key-1",
      applicationId: "app-1",
      collectData: false,
      enforceCollectData: true,
    });

    test("does not store the response even when the request asks for it", async () => {
      checkAuth.mockImplementationOnce(keepsNoData);
      const req = new Request("http://localhost:4000/v1/responses", {
        method: "POST",
        headers: { "Authorization": "Bearer test" },
        body: JSON.stringify({ model: "test-model", input: "Hi", store: true }),
      });

      const res = await handleCreateResponseRequest(req);
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.store).toBe(false);
    });

    test("runs background requests without storing them", async () => {
      checkAuth.mockImplementationOnce(keepsNoData);
      const req = new Request("http://localhost:4000/v1/responses", {
        method: "POST",
        headers: { "Authorization": "Bearer test" },
        body: JSON.stringify({ model: "test-model", input: "Hi", background: true, store: true }),
      });

      const res = await handleCreateResponseRequest(req);
      expect(res.status).toBe(202);
      const body = (await res.json()) as any;
      const completed = await waitForResponseStatus(responseStore, body.id, "completed");
      expect(completed?.store).toBe(false);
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

  test("refuses to continue a response that was not stored", async () => {
    const first = await handleCreateResponseRequest(new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "test-model", input: "Hi", store: false }),
    }));
    const { id } = (await first.json()) as any;

    const res = await handleCreateResponseRequest(chainedRequest(id));
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe("previous_response_not_found");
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

  test("accepts a replayed assistant message whose only text is empty", async () => {
    const res = await handleCreateResponseRequest(new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        store: false,
        input: [
          { role: "user", content: "Weather in Berlin?" },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "" }] },
          { type: "function_call", call_id: "call_berlin", name: "get_weather", arguments: '{"city":"Berlin"}' },
          { type: "function_call_output", call_id: "call_berlin", output: '{"temp":20}' },
        ],
      }),
    }));

    expect(res.status).toBe(200);
    expect(lastChatMessages.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
  });

  test("streams a turn that only calls a tool without a message item", async () => {
    const res = await handleCreateResponseRequest(new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        input: "What is the weather?",
        stream: true,
        tools: [{
          type: "function",
          name: "get_weather",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        }],
      }),
    }));

    const text = await res.text();
    expect(text).not.toContain('"type":"message"');
    expect(text).not.toContain("response.output_text");
    const responseId = saveResponse.mock.calls[0]?.[1] as string;
    expect(responseStore.get(responseId)?.output.map((item: { type: string }) => item.type)).toEqual(["function_call"]);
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
    getModelInfo.mockImplementationOnce(async () => modelTagged(["vision"]));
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

  test("refuses an input_image for a model the catalog lists without vision", async () => {
    const res = await handleCreateResponseRequest(new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        store: false,
        input: [{ role: "user", content: [{ type: "input_image", image_url: "https://example.com/cat.png" }] }],
      }),
    }));

    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toBe("Model does not accept images");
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

  async function respondFrom(port: number, specifier: string, body: Record<string, unknown> = {}): Promise<Response> {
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
      body: JSON.stringify({ model: "test-model", input: "Hi", ...body }),
    }));
  }

  /** What each mode told the caller, which has to be what it stored too. */
  const failureMessageOf: Record<string, (status: number) => Promise<string>> = {
    blocking: async (status) => {
      const res = await respondFrom(failing.port!, `status-${status}`);
      const { message } = ((await res.json()) as any).error;
      expect(saveResponse.mock.calls.at(-1)?.[2]).toMatchObject({ status: "failed", error: { message } });
      return message;
    },
    streaming: async (status) => {
      const res = await respondFrom(failing.port!, `status-${status}`, { stream: true });
      const events = (await res.text()).split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
      const { message } = events.find((event) => event.type === "response.failed").response.error;
      expect(saveResponse.mock.calls.at(-1)?.[2]).toMatchObject({ status: "failed", error: { message } });
      return message;
    },
    background: async (status) => {
      const res = await respondFrom(failing.port!, `status-${status}`, { background: true });
      const { id } = (await res.json()) as { id: string };
      const stored = await waitForResponseStatus(responseStore, id, "failed");
      return (stored as any).error.message;
    },
  };

  test.each(Object.keys(failureMessageOf))("%s hides a backend 5xx and 401 behind a reference and passes a 4xx on", async (mode) => {
    const messageFor = failureMessageOf[mode]!;
    for (const status of [500, 401]) {
      const message = await messageFor(status);
      expect(message).not.toContain("backend says");
      expect(message).toMatch(/reference [0-9a-f-]{36}/);
    }
    expect(await messageFor(400)).toContain("backend says 400");
  });

  test("reports a backend 401 as 502, since the caller's own key is fine", async () => {
    const res = await respondFrom(failing.port!, "status-401");
    expect(res.status).toBe(502);
  });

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

describe("handleResponses, request defaults", () => {
  function responseRequest(body: Record<string, unknown>): Request {
    return new Request("http://localhost:4000/v1/responses", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "test-model", input: "Hi", ...body }),
    });
  }

  function withDefaults() {
    getModelInfo.mockImplementationOnce(async () => modelFound({
      target: { type: "daemon", nodeId: "node-1", host: `localhost:${server.port}`, installationId: "inst-1", driver: "vllm", authToken: null, tls: false },
      specifier: "test-model",
      model: "test-model",
      tags: [],
      requestParams: { top_k: "number" },
      requestDefaults: { top_k: 20, "mm_processor_kwargs.base_size": 2048 },
      maxContextLength: 131072,
      release: () => {},
    }));
  }

  test("sends the model's defaults when the client sends nothing", async () => {
    withDefaults();

    const res = await handleCreateResponseRequest(responseRequest({}));

    expect(res.status).toBe(200);
    expect(lastUpstreamBody).toMatchObject({ top_k: 20, mm_processor_kwargs: { base_size: 2048 } });
  });

  test("lets an allowlisted client value replace a default and keeps the fixed one, alongside reasoning effort", async () => {
    withDefaults();

    const res = await handleCreateResponseRequest(responseRequest({ top_k: 5, mm_processor_kwargs: { base_size: 1024 }, reasoning: { effort: "high" } }));

    expect(res.status).toBe(200);
    expect(lastUpstreamBody).toMatchObject({ top_k: 5, mm_processor_kwargs: { base_size: 2048 }, reasoning_effort: "high" });
  });
});
