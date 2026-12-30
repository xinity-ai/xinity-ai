import { describe, test, expect, mock, beforeAll, afterAll, beforeEach, jest, afterEach } from "bun:test";
import { makeHoldingBackend, mockBackendFetch, modelFound } from "./test-helpers";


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
const getModelInfo = jest.fn<typeof getModelInfoT>(async () => modelFound({
  target: { type: "daemon", nodeId: "node-1", host: `localhost:${mockPort}`, installationId: "inst-1", driver: "vllm", authToken: null, tls: false },
  specifier: "test-model",
  model: "test-model",
  tags: [],
  requestParams: {},
  maxContextLength: 131072,
  release: () => {},
}));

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
mock.module("../../usageRecorder", () => ({
  recordUsageEvent,
}));

const { handleCompletion } = await import("./handle-completions");

// Helpers for completions-format responses
const MOCK_ID = "cmpl-test";
const MOCK_CREATED = 123;

function makeCompletionSseResponse(model: string, textChunks: string[]): Response {
  const chunks = [
    ...textChunks.map((t) =>
      "data: " + JSON.stringify({
        id: MOCK_ID, object: "text_completion", created: MOCK_CREATED, model,
        choices: [{ index: 0, text: t, logprobs: null, finish_reason: null }],
      }) + "\n\n"
    ),
    "data: " + JSON.stringify({
      id: MOCK_ID, object: "text_completion", created: MOCK_CREATED, model,
      choices: [{ index: 0, text: "", logprobs: null, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
    }) + "\n\n",
    "data: [DONE]\n\n",
  ];
  return new Response(chunks.join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });
}

function makeCompletionJsonResponse(model: string, text: string): Response {
  return Response.json({
    id: MOCK_ID, object: "text_completion", created: MOCK_CREATED, model,
    choices: [{ index: 0, text, logprobs: null, finish_reason: "stop" }],
    usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
  });
}

let server: ReturnType<typeof Bun.serve>;
let nextUpstreamResponse: Response | null = null;
let lastUpstreamBody: Record<string, unknown> | null = null;
let nextUpstreamHandler: ((req: Request) => Promise<Response>) | null = null;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/completions") {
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
        const body = (await req.json()) as Record<string, unknown>;
        lastUpstreamBody = body;
        if (body.stream) return makeCompletionSseResponse("test-model", ["Hello"]);
        return makeCompletionJsonResponse("test-model", "Hello");
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  mockPort = server.port!;
});

afterEach(() => {
  checkAuth.mockClear();
  getModelInfo.mockClear();
  mockLogChatStream.mockClear();
  mockLogChatSync.mockClear();
  recordUsageEvent.mockClear();
  nextUpstreamResponse = null;
  lastUpstreamBody = null;
  nextUpstreamHandler = null;
});

afterAll(() => {
  server.stop();
});

describe("handleCompletion", () => {
  test("should handle streaming completion", async () => {
    const req = new Request("http://localhost:4000/v1/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        prompt: "Hi",
        stream: true,
      }),
    });

    const res = await handleCompletion(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");

    const text = await res.text();
    expect(text).toContain('"object":"text_completion"');
    expect(text).toContain('"text":"Hello"');
    expect(text).toContain("data: [DONE]");
  });

  test("forwards logprobs to the backend", async () => {
    const req = new Request("http://localhost:4000/v1/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "test-model", prompt: "Hi", logprobs: 5 }),
    });

    const res = await handleCompletion(req);
    expect(res.status).toBe(200);
    expect(lastUpstreamBody?.logprobs).toBe(5);
  });

  test("passes backend logprobs through to the client", async () => {
    nextUpstreamResponse = Response.json({
      id: "test-id", object: "text_completion", created: 123, model: "test-model",
      choices: [{ index: 0, text: "Hello", finish_reason: "stop", logprobs: { tokens: ["Hello"], token_logprobs: [-0.1] } }],
      usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
    });
    const req = new Request("http://localhost:4000/v1/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "test-model", prompt: "Hi" }),
    });

    const res = await handleCompletion(req);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.choices[0].logprobs).toEqual({ tokens: ["Hello"], token_logprobs: [-0.1] });
  });

  test("should handle non-streaming completion", async () => {
    const req = new Request("http://localhost:4000/v1/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        prompt: "Hi",
        stream: false,
      }),
    });

    const res = await handleCompletion(req);
    expect(res.status).toBe(200);

    const body = (await res.json()) as any;
    expect(body.object).toBe("text_completion");
    expect(body.choices?.[0]?.text).toBe("Hello");
  });

  test("should skip call logging when store is false", async () => {
    const req = new Request("http://localhost:4000/v1/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({
        model: "test-model",
        prompt: "Hi",
        stream: false,
        store: false,
      }),
    });

    const res = await handleCompletion(req);
    expect(res.status).toBe(200);
    expect(mockLogChatSync).not.toHaveBeenCalled();
  });

});

describe("handleCompletion, usage recording", () => {
  function completionRequest(body: Record<string, unknown>, signal?: AbortSignal): Request {
    return new Request("http://localhost:4000/v1/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "test-model", prompt: "Hi", ...body }),
      signal,
    });
  }

  test("asks the backend for per-chunk usage on a streaming call", async () => {
    const res = await handleCompletion(completionRequest({ stream: true }));
    await res.text();

    expect(lastUpstreamBody?.stream_options).toEqual({ include_usage: true, continuous_usage_stats: true });
  });

  for (const stream of [true, false]) {
    test(`a client abort before the backend headers gives 499 and one 0-token row (stream: ${stream})`, async () => {
      const backend = makeHoldingBackend("headers");
      nextUpstreamHandler = backend.handle;
      const client = new AbortController();

      const pending = handleCompletion(completionRequest({ stream }, client.signal));
      await backend.reached;
      client.abort();
      const res = await pending;

      expect(res.status).toBe(499);
      expect(recordUsageEvent).toHaveBeenCalledTimes(1);
      expect(recordUsageEvent.mock.calls[0]![0]).toMatchObject({ success: true, logged: false, inputTokens: 0, outputTokens: 0 });
    });
  }
});

describe("handleCompletion, request defaults", () => {
  function completionRequest(body: Record<string, unknown>): Request {
    return new Request("http://localhost:4000/v1/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "test-model", prompt: "Hi", ...body }),
    });
  }

  beforeEach(() => {
    getModelInfo.mockImplementationOnce(async () => modelFound({
      target: { type: "daemon", nodeId: "node-1", host: `localhost:${mockPort}`, installationId: "inst-1", driver: "vllm", authToken: null, tls: false },
      specifier: "test-model",
      model: "test-model",
      tags: [],
      requestParams: { top_k: "number" },
      requestDefaults: { top_k: 20, "mm_processor_kwargs.base_size": 2048 },
      maxContextLength: 131072,
      release: () => {},
    }));
  });

  test("sends the model's defaults when the client sends nothing", async () => {
    await handleCompletion(completionRequest({}));

    expect(lastUpstreamBody).toMatchObject({ top_k: 20, mm_processor_kwargs: { base_size: 2048 } });
  });

  test("lets an allowlisted client value replace a default and keeps the fixed one", async () => {
    await handleCompletion(completionRequest({ top_k: 5, mm_processor_kwargs: { base_size: 1024 } }));

    expect(lastUpstreamBody).toMatchObject({ top_k: 5, mm_processor_kwargs: { base_size: 2048 } });
  });
});
