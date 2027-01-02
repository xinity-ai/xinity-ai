import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createDynamicConfig } from "common-env";
import { version } from "../../../../../package.json";
import { gatewayConfig } from "../../config-schema";
import { TEST_ENV } from "../mock-env";
import { createSearchProvider, getSearchProvider } from "./search-providers";

const endpoint = "https://mcp.parallel.ai/mcp?tools=web_search";
const provider = createSearchProvider("parallel", endpoint);
const hit = { title: "文書", url: "https://example.org/docs", excerpts: ["one", "two"] };
const reply = (result: unknown, id = 2) => ({ jsonrpc: "2.0", id, result });
const init = (session = true) => Response.json(reply({ protocolVersion: "2025-06-18" }, 1), {
  headers: session ? { "Mcp-Session-Id": "example" } : {},
});
const accepted = () => new Response(null, { status: 202 });

function mockSearch(response: Response, session = true) {
  return spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("Unexpected request"))
    .mockResolvedValueOnce(init(session))
    .mockResolvedValueOnce(accepted())
    .mockResolvedValueOnce(response)
    .mockResolvedValueOnce(accepted());
}

afterEach(() => {
  (globalThis.fetch as ReturnType<typeof spyOn>).mockRestore?.();
});

describe("Parallel web search", () => {
  test("requires explicit selection and the exact public endpoint, even with legacy settings", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
    const configure = (credential?: string) => createDynamicConfig({
      declaration: gatewayConfig,
      rawEnv: { ...TEST_ENV, WEB_SEARCH_PROVIDER: "parallel", WEB_SEARCH_CREDENTIAL: credential },
    }).value.webSearch;
    const settings = configure(endpoint);
    expect(settings.provider()).toBe("parallel");
    expect(settings.credential()).toBe(endpoint);
    expect(getSearchProvider({ credential: endpoint })).toBeNull();
    for (const invalid of [undefined, "", "key", endpoint + "&key=test", " " + endpoint, endpoint.replace("https", "http")]) {
      expect(() => configure(invalid)).toThrow("WEB_SEARCH_CREDENTIAL");
      expect(() => getSearchProvider({ provider: "parallel", credential: invalid, engineUrl: "http://localhost" })).toThrow();
      if (invalid) expect(() => createSearchProvider("parallel", invalid)).toThrow("WEB_SEARCH_CREDENTIAL");
    }
    expect(await provider.search(" ", 1)).toEqual([]);
    expect(await provider.search("test", 0)).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("sends only search intent and caps usable sources after filtering unsafe links", async () => {
    const unsafe = ["javascript:alert(1)", "file:///tmp", "https://user:pass@example.org", "http://127.0.0.1", "https://localhost"];
    const fetchSpy = mockSearch(Response.json(reply({ structuredContent: {
      results: [...unsafe.map(url => ({ ...hit, url })), hit, hit],
    } })));
    const query = "日本の鉄道";
    expect(await provider.search(query, 1)).toEqual([{ title: hit.title, url: hit.url, content: "one\ntwo" }]);
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    for (const [i, [url, options]] of fetchSpy.mock.calls.entries()) {
      expect(url).toBe(endpoint);
      expect(options).toMatchObject({ redirect: "error", credentials: "omit", method: i === 3 ? "DELETE" : "POST" });
      const headers = new Headers(options?.headers);
      expect(headers.get("User-Agent")).toBe(`xinity-ai-gateway/${version}`);
      expect(headers.has("Authorization")).toBe(false);
      expect(headers.has("Cookie")).toBe(false);
      expect(headers.get("MCP-Protocol-Version")).toBe(i ? "2025-06-18" : null);
      expect(headers.get("Mcp-Session-Id")).toBe(i ? "example" : null);
      if (i === 3) continue;
      const body = JSON.parse(String(options?.body));
      expect(body.method).toBe(["initialize", "notifications/initialized", "tools/call"][i]);
      if (i === 2) expect(body.params).toEqual({
        name: "web_search", arguments: { objective: expect.any(String), search_queries: [query] },
      });
    }
  });

  test("preserves long search terms and limits output even when session cleanup fails", async () => {
    const query = "site:example.org " + "日本の鉄道 ".repeat(30).trim();
    const fetchSpy = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(init())
      .mockResolvedValueOnce(accepted())
      .mockResolvedValueOnce(Response.json(reply({ structuredContent: { results: Array(12).fill(hit) } })))
      .mockRejectedValue(new Error("private"));
    expect(await provider.search(query, 12)).toHaveLength(10);
    expect(JSON.parse(String(fetchSpy.mock.calls[2]![1]?.body)).params.arguments.search_queries).toEqual([query]);
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });

  test("reads split SSE until the matching response without waiting for EOF or requiring a session", async () => {
    let closed = false;
    const event = reply({ content: [{ type: "text", text: JSON.stringify({ results: [hit] }) }] });
    const bytes = new TextEncoder().encode([
      ":keepalive", 'data: {"jsonrpc":"2.0","method":"notifications/progress"}',
      'data: {"jsonrpc":"2.0","method":"ping","id":2}', 'data: {"jsonrpc":"2.0","id":7,"result":{}}',
      "data: " + JSON.stringify(event), "",
    ].join("\r\n\r\n"));
    const stream = new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      },
      cancel() { closed = true; },
    });
    const fetchSpy = mockSearch(new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } }), false);
    expect(await provider.search("test", 5)).toHaveLength(1);
    expect(closed).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(new Headers(fetchSpy.mock.calls[2]![1]?.headers).get("MCP-Protocol-Version")).toBe("2025-06-18");
  });

  test("cleans up on errors without disclosing server text or retrying", async () => {
    for (const [response, error] of [
      [new Response("private", { status: 429, headers: { "Retry-After": "23" } }), "(HTTP 429, retry after 23s)"],
      [new Response("private", { status: 429, headers: { "Retry-After": "private" } }), "(HTTP 429)"],
      [new Response("private", { status: 503 }), "(HTTP 503)"],
      [Response.json({ jsonrpc: "2.0", id: 2, error: { message: "private" } }), "(RPC error)"],
      [Response.json(reply({ isError: true, content: [{ type: "text", text: "private" }] })), "(tool error)"],
      [new Response("private", { headers: { "content-type": "application/json" } }), ""],
    ] as const) {
      const fetchSpy = mockSearch(response);
      await expect(provider.search("test", 3)).rejects.toThrow(new Error(("Parallel search failed " + error).trim()));
      expect(fetchSpy).toHaveBeenCalledTimes(4);
      expect(fetchSpy.mock.calls[3]![1]?.method).toBe("DELETE");
      fetchSpy.mockRestore();
    }
  });

  test("rejects oversized responses, mismatched IDs and unsupported protocol versions", async () => {
    const fetchSpy = mockSearch(Response.json(reply({ content: "x".repeat(1024 * 1024) })));
    await expect(provider.search("test", 1)).rejects.toThrow("too large");
    fetchSpy.mockResolvedValueOnce(Response.json(reply({}, 9)));
    await expect(provider.search("test", 1)).rejects.toThrow("Invalid Parallel response");
    fetchSpy.mockResolvedValueOnce(Response.json(reply({ protocolVersion: "unknown" }, 1)));
    await expect(provider.search("test", 1)).rejects.toThrow("Unsupported Parallel MCP version");
    expect(fetchSpy).toHaveBeenCalledTimes(6);
  });

  test("timeout and cancellation stop a pending stream and attempt cleanup with a fresh deadline", async () => {
    for (const reason of ["AbortError", "TimeoutError"]) {
      const controller = new AbortController();
      const stream = new ReadableStream({
        pull() { setTimeout(() => controller.abort(new DOMException("private", reason)), 5); },
      });
      const fetchSpy = mockSearch(new Response(stream, { headers: { "Content-Type": "text/event-stream" } }));
      await expect(provider.search("test", 1, controller.signal)).rejects.toThrow(reason === "AbortError" ? "cancelled" : "timed out");
      const cleanup = fetchSpy.mock.calls[3]![1];
      expect(cleanup?.method).toBe("DELETE");
      expect(cleanup?.signal?.aborted).toBe(false);
      fetchSpy.mockRestore();
    }
  });
});
