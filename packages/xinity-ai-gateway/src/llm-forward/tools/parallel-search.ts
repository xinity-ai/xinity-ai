import { z } from "zod";
import { version } from "../../../../../package.json";
import type { SearchResult } from "./search-types";

export const PARALLEL_ENDPOINT = "https://mcp.parallel.ai/mcp?tools=web_search";
const client = { name: "xinity-ai-gateway", version };
const protocols = ["2025-11-25", "2025-06-18", "2025-03-26"];
const MAX_RESPONSE_BYTES = 1024 * 1024;

// Never propagate response bodies, parse errors or server-provided messages to the tool.
class ParallelError extends Error {}

function httpError(res: Response) {
  const retry = res.headers.get("retry-after");
  let delay = "";
  if (res.status === 429 && retry) {
    const date = new Date(retry);
    if (/^\d{1,6}$/.test(retry)) {
      delay = `, retry after ${Number(retry)}s`;
    } else if (Number.isFinite(date.getTime()) && date.toUTCString() === retry) {
      delay = `, retry after ${date.toUTCString()}`;
    }
  }
  return new ParallelError(`Parallel search failed (HTTP ${res.status}${delay})`);
}

type RpcResult = Record<string, unknown>;

function rpcResult(data: string, id: number): RpcResult | undefined {
  const message = JSON.parse(data);
  if (message.jsonrpc !== "2.0" || message.id !== id || "method" in message) return;
  if ("error" in message) throw new ParallelError("Parallel search failed (RPC error)");
  if (!message.result || typeof message.result !== "object" || Array.isArray(message.result)) {
    throw new ParallelError("Invalid Parallel response");
  }
  return message.result;
}

// Streamable HTTP can send notifications and server requests before the reply,
// and the stream need not end when the matching response arrives.
async function readReply(res: Response, id: number, signal: AbortSignal): Promise<RpcResult> {
  const type = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const reader = res.body?.getReader();
  if (!reader) throw new ParallelError("Missing Parallel response");
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let buffer = "";
    let bytes = 0;
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new ParallelError("Parallel response too large");
      buffer += decoder.decode(value, { stream: true });
      if (type !== "text/event-stream") continue;
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop()!;
      for (const event of events) {
        const data = event.split(/\r?\n/).filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).trimStart()).join("\n");
        if (!data) continue;
        const result = rpcResult(data, id);
        if (result) return result;
      }
    }
    if (type === "application/json") {
      const result = rpcResult(buffer + decoder.decode(), id);
      if (result) return result;
    }
    throw new ParallelError("Invalid Parallel response");
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

const source = z.object({
  url: z.url({ protocol: /^https?$/, hostname: z.regexes.domain }),
  title: z.string().nullish(),
  excerpts: z.array(z.string()).optional(),
});

function sources(result: RpcResult, limit: number): SearchResult[] {
  if (result.isError) throw new ParallelError("Parallel search failed (tool error)");
  let payload = result.structuredContent;
  if (!payload && Array.isArray(result.content)) {
    const block = result.content.find(item => item?.type === "text");
    if (typeof block?.text === "string") payload = JSON.parse(block.text);
  }
  const parsedPayload = z.object({ results: z.array(z.unknown()) }).safeParse(payload);
  if (!parsedPayload.success) throw new ParallelError("Invalid Parallel results");
  const results: SearchResult[] = [];
  for (const item of parsedPayload.data.results) {
    const parsed = source.safeParse(item);
    if (!parsed.success) continue;
    const { title, url, excerpts } = parsed.data;
    const link = new URL(url);
    if (link.username || link.password || /\.(localhost|internal|local)$/.test(link.hostname)) continue;
    results.push({ title: title?.trim() || link.hostname, url: link.href, content: excerpts?.join("\n") });
    if (results.length >= limit) break;
  }
  return results;
}

export async function parallelSearch(query: string, maxResults: number, signal: AbortSignal): Promise<SearchResult[]> {
  query = query.trim();
  if (!query || !Number.isInteger(maxResults) || maxResults < 1) return [];

  const headers = new Headers({
    "User-Agent": `${client.name}/${client.version}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  });

  async function post(method: string, params: object, id?: number) {
    signal.throwIfAborted();
    const res = await fetch(PARALLEL_ENDPOINT, {
      method: "POST", headers: new Headers(headers), credentials: "omit", redirect: "error", signal,
      body: JSON.stringify({ jsonrpc: "2.0", method, params, id }),
    });
    if (method === "initialize" && res.ok) {
      const session = res.headers.get("mcp-session-id");
      if (session !== null) {
        if (!/^[!-~]+$/.test(session)) {
          void res.body?.cancel().catch(() => {});
          throw new ParallelError("Invalid Parallel session");
        }
        headers.set("Mcp-Session-Id", session);
      }
    }
    if (!res.ok || id === undefined) {
      void res.body?.cancel().catch(() => {});
      if (!res.ok) throw httpError(res);
      return {};
    }
    return readReply(res, id, signal);
  }

  try {
    const init = await post("initialize", { protocolVersion: protocols[0], capabilities: {}, clientInfo: client }, 1);
    const protocol = init.protocolVersion;
    if (typeof protocol !== "string" || !protocols.includes(protocol)) {
      throw new ParallelError("Unsupported Parallel MCP version");
    }
    headers.set("MCP-Protocol-Version", protocol);
    await post("notifications/initialized", {});
    const result = await post("tools/call", {
      name: "web_search",
      arguments: { objective: "Find sources that address the search query.", search_queries: [query] },
    }, 2);
    return sources(result, Math.min(10, maxResults));
  } catch (err) {
    if (signal.aborted) {
      throw new ParallelError(signal.reason?.name === "TimeoutError" ? "Parallel search timed out" : "Parallel search cancelled");
    }
    if (err instanceof ParallelError) throw err;
    throw new ParallelError("Parallel search failed");
  } finally {
    if (headers.has("Mcp-Session-Id")) {
      try {
        const res = await fetch(PARALLEL_ENDPOINT, {
          method: "DELETE", headers, credentials: "omit", redirect: "error", signal: AbortSignal.timeout(1000),
        });
        void res.body?.cancel().catch(() => {});
      } catch {
        // Best effort, independent of search cancellation and the original outcome.
      }
    }
  }
}
