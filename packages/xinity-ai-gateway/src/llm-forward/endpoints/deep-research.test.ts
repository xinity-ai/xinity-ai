import { describe, test, expect, mock, beforeAll, afterAll, afterEach } from "bun:test";
import { setupResponseTestMocks, waitForResponseStatus, mockBackendFetch, makeChatJsonResponseWithToolCalls, makeChatJsonResponse, requestWithParams, modelFound } from "./test-helpers";

const mocks = setupResponseTestMocks();
const { getModelInfo, responseStore, recordUsageEvent } = mocks;
mockBackendFetch();

mock.module("../tools/url-safety", () => ({
  safeFetch: async (_url: string) => new Response(
    `<html><body><p>Weather data for Berlin showing temperatures and conditions.</p></body></html>`,
    { status: 200, headers: { "Content-Type": "text/html" } },
  ),
}));

const { setSearchProvider } = await import("../tools/response-tools");
const { handleCreateResponseRequest, handleCancelResponseRequest } = await import("./handle-responses");
const { config } = await import("../../config");

let server: any;
let capturedRequests: Array<{ messages: any[]; hasTools: boolean }> = [];
let serverGate: Promise<void> | null = null;
let serverUsageOverride: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null = null;
/** Sum of the usage of every response the mock backend sent. */
let backendUsageTotal = { inputTokens: 0, outputTokens: 0 };

async function countUsage(res: Response): Promise<Response> {
  const { usage } = await res.clone().json() as { usage?: { prompt_tokens: number; completion_tokens: number } };
  backendUsageTotal.inputTokens += usage?.prompt_tokens ?? 0;
  backendUsageTotal.outputTokens += usage?.completion_tokens ?? 0;
  return res;
}

beforeAll(() => {
  setSearchProvider({
    search: async () => [
      { title: "Berlin Weather", url: "https://weather.example.com/berlin", content: "Berlin has a temperate transitional climate." },
    ],
  });

  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/chat/completions") {
        if (serverGate) {
          await serverGate;
        }

        const body = await req.json() as any;
        capturedRequests.push({ messages: body.messages, hasTools: !!body.tools?.length });

        if (!body.tools?.length) {
          return countUsage(makeChatJsonResponse("test-model", "Summary of research findings so far."));
        }

        const toolResultCount = (body.messages as any[]).filter((m: any) => m.role === "tool").length;

        const usage = serverUsageOverride ?? undefined;

        if (toolResultCount === 0) {
          return countUsage(makeChatJsonResponseWithToolCalls("test-model", [
            { id: "call_ws1", name: "web_search", arguments: '{"query":"Berlin weather 2024"}' },
          ], usage));
        }
        if (toolResultCount === 1) {
          return countUsage(makeChatJsonResponseWithToolCalls("test-model", [
            { id: "call_wf1", name: "web_fetch", arguments: '{"url":"https://weather.example.com/berlin"}' },
          ], usage));
        }
        return countUsage(makeChatJsonResponse("test-model", "Berlin is the capital of Germany, with a population of over 3.6 million."));
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  mocks.setMockPort(server.port);
});

afterAll(() => {
  server.stop();
  setSearchProvider(null);
});

afterEach(() => {
  mocks.clearAll();
  capturedRequests = [];
  serverGate = null;
  serverUsageOverride = null;
  backendUsageTotal = { inputTokens: 0, outputTokens: 0 };
});

describe("deep research", () => {
  test("returns 202 and completes with web_search + final text", async () => {
    const res = await handleCreateResponseRequest(new Request("http://localhost:4000/v1/responses", {
      method: "POST", headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "llama-3.1-8b-instruct-deep-research", input: "Tell me about Berlin" }),
    }));

    expect(res.status).toBe(202);
    const body = await res.json() as any;

    const completed = await waitForResponseStatus(responseStore, body.id, "completed");
    expect(completed).not.toBeNull();
    expect(completed!.status).toBe("completed");

    const searchItem = completed!.output?.find((item: any) => item.type === "web_search_call");
    expect(searchItem).toBeDefined();
    expect(searchItem.status).toBe("completed");
    expect(searchItem.action?.query).toBe("Berlin weather 2024");

    const msgItem = completed!.output?.find((item: any) => item.type === "message");
    expect(msgItem).toBeDefined();
    expect(msgItem.role).toBe("assistant");
    expect(msgItem.content?.[0]?.text).toContain("Berlin");

    expect(completed!.usage).toBeDefined();
  });

  test("runs for a key that enforces no logging, without storing the response", async () => {
    mocks.checkAuth.mockImplementationOnce(async () => ({
      orgId: "org-1",
      keyId: "key-1",
      applicationId: "app-1",
      collectData: false,
      enforceCollectData: true,
    }));
    const res = await handleCreateResponseRequest(new Request("http://localhost:4000/v1/responses", {
      method: "POST", headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "llama-3.1-8b-instruct-deep-research", input: "Tell me about Berlin" }),
    }));

    expect(res.status).toBe(202);
    const body = await res.json() as any;
    const completed = await waitForResponseStatus(responseStore, body.id, "completed");
    expect(completed?.store).toBe(false);
  });

  test("appends custom instructions from body", async () => {
    const res = await handleCreateResponseRequest(new Request("http://localhost:4000/v1/responses", {
      method: "POST", headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "llama-3.1-8b-instruct-deep-research", input: "Tell me about Berlin", instructions: "Focus on 2023 data." }),
    }));

    expect(res.status).toBe(202);
    const body = await res.json() as any;
    await waitForResponseStatus(responseStore, body.id, "completed");

    const firstRequest = capturedRequests[0];
    expect(firstRequest).toBeDefined();
    const systemMsg = firstRequest!.messages.find((m: any) => m.role === "system");
    expect(systemMsg?.content).toContain("Focus on 2023 data.");
  });

  test("cancels deep research while running", async () => {
    let resolveGate!: () => void;
    serverGate = new Promise((r) => { resolveGate = r; });

    const res = await handleCreateResponseRequest(new Request("http://localhost:4000/v1/responses", {
      method: "POST", headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "llama-3.1-8b-instruct-deep-research", input: "Tell me about Berlin" }),
    }));

    expect(res.status).toBe(202);
    const body = await res.json() as any;

    const cancelResp = await handleCancelResponseRequest(requestWithParams(
      new Request(`http://localhost:4000/v1/responses/${body.id}/cancel`, {
        method: "POST",
        headers: { "Authorization": "Bearer test" },
      }),
      { responseId: body.id },
    ));
    expect(cancelResp.status).toBe(200);

    resolveGate();
    const stored = await waitForResponseStatus(responseStore, body.id, "cancelled");

    expect(stored?.status).toBe("cancelled");
  });

  test("includes search results when include: ['web_search_call.results']", async () => {
    const res = await handleCreateResponseRequest(new Request("http://localhost:4000/v1/responses", {
      method: "POST", headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "llama-3.1-8b-instruct-deep-research", input: "Tell me about Berlin", include: ["web_search_call.results"] }),
    }));

    expect(res.status).toBe(202);
    const body = await res.json() as any;
    const completed = await waitForResponseStatus(responseStore, body.id, "completed");
    expect(completed).not.toBeNull();

    const searchItem = completed!.output?.find((o: any) => o.type === "web_search_call");
    expect(searchItem).toBeDefined();
    expect(searchItem.results).toBeDefined();
    expect(searchItem.results?.[0]?.url).toBe("https://weather.example.com/berlin");

    const msgItem = completed!.output?.find((item: any) => item.type === "message");
    const textPart = msgItem.content?.[0] as any;
    expect(textPart.annotations?.some((a: any) => a.type === "url_citation")).toBe(true);
  });

  test("rejects streaming deep research", async () => {
    const res = await handleCreateResponseRequest(new Request("http://localhost:4000/v1/responses", {
      method: "POST", headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "llama-3.1-8b-instruct-deep-research", input: "Tell me about Berlin", stream: true }),
    }));

    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.error.message).toContain("Streaming is not supported");
  });

  test("rejects deep research while the egress policy is off", async () => {
    const originalMode = config.egress.mode;
    config.egress.mode = () => "off";
    try {
      const res = await handleCreateResponseRequest(new Request("http://localhost:4000/v1/responses", {
        method: "POST", headers: { "Authorization": "Bearer test" },
        body: JSON.stringify({ model: "llama-3.1-8b-instruct-deep-research", input: "Tell me about Berlin", background: true }),
      }));

      expect(res.status).toBe(403);
      const body = await res.json() as any;
      expect(body.error.message).toContain("egress policy");
      expect(capturedRequests).toHaveLength(0);
    } finally {
      config.egress.mode = originalMode;
    }
  });

  test("rejects when model lacks tool support", async () => {
    getModelInfo.mockImplementationOnce(async () => modelFound({
      target: { type: "daemon", nodeId: "node-1", host: `localhost:${server.port}`, installationId: "inst-1", driver: "vllm", authToken: null, tls: false },
      specifier: "test-model", model: "test-model", tags: [],
      maxContextLength: 131072, release: () => {},
    }));

    const res = await handleCreateResponseRequest(new Request("http://localhost:4000/v1/responses", {
      method: "POST", headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "test-model-deep-research", input: "Tell me about Berlin" }),
    }));

    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.error.message).toContain("does not support tool calling");
  });

  test("triggers context compaction when usage exceeds threshold", async () => {
    serverUsageOverride = { prompt_tokens: 70000, completion_tokens: 5000, total_tokens: 75000 };

    const res = await handleCreateResponseRequest(new Request("http://localhost:4000/v1/responses", {
      method: "POST", headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "llama-3.1-8b-instruct-deep-research", input: "Tell me about Berlin" }),
    }));

    expect(res.status).toBe(202);
    const body = await res.json() as any;
    const completed = await waitForResponseStatus(responseStore, body.id, "completed");
    expect(completed).not.toBeNull();

    const compactionRequests = capturedRequests.filter((r) => !r.hasTools);
    expect(compactionRequests.length).toBeGreaterThan(0);

    const compactionMsg = compactionRequests[0]!.messages.find((m: any) =>
      m.role === "system" && m.content?.includes("summarizing an in-progress research session"),
    );
    expect(compactionMsg).toBeDefined();
  });

  test("records each backend token once when compaction runs", async () => {
    serverUsageOverride = { prompt_tokens: 70000, completion_tokens: 5000, total_tokens: 75000 };

    const res = await handleCreateResponseRequest(new Request("http://localhost:4000/v1/responses", {
      method: "POST", headers: { "Authorization": "Bearer test" },
      body: JSON.stringify({ model: "llama-3.1-8b-instruct-deep-research", input: "Tell me about Berlin" }),
    }));

    expect(res.status).toBe(202);
    const body = await res.json() as any;
    const completed = await waitForResponseStatus(responseStore, body.id, "completed");
    expect(completed).not.toBeNull();
    expect(capturedRequests.some((r) => !r.hasTools)).toBe(true);

    const rows = recordUsageEvent.mock.calls.map(([row]) => row as { inputTokens: number; outputTokens: number });
    const recorded = rows.reduce(
      (sum, row) => ({ inputTokens: sum.inputTokens + row.inputTokens, outputTokens: sum.outputTokens + row.outputTokens }),
      { inputTokens: 0, outputTokens: 0 },
    );
    expect(recorded).toEqual(backendUsageTotal);
    expect(completed!.usage.input_tokens).toBe(backendUsageTotal.inputTokens);
    expect(completed!.usage.output_tokens).toBe(backendUsageTotal.outputTokens);
  });
});
