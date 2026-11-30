import { createOpenAICompatible, type OpenAICompatibleProvider } from "@ai-sdk/openai-compatible";
import { queuedSocket, type BackendSocket, type BackendSocketHandlers } from "./backend-fetch";
import { noteUpstreamResponse } from "./credential-cooldown";
import type { ExternalTarget } from "./forward-target";

// Endpoints name OpenAI paths with their /v1 prefix, which an external base URL already ends in.
export function externalUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path.replace(/^\/v1(?=\/)/, "")}`;
}

async function upstreamFetch(target: ExternalTarget, url: string | URL | Request, init: RequestInit): Promise<Response> {
  const response = await fetch(url, init);
  void noteUpstreamResponse(target, response);
  return response;
}

export function externalPostJson(target: ExternalTarget, path: string, body: unknown, signal: AbortSignal): Promise<Response> {
  return upstreamFetch(target, externalUrl(target.baseUrl, path), {
    method: "POST",
    headers: { ...target.headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
}

export function externalPostForm(target: ExternalTarget, path: string, form: FormData, signal: AbortSignal): Promise<Response> {
  return upstreamFetch(target, externalUrl(target.baseUrl, path), { method: "POST", headers: target.headers, body: form, signal });
}

export function externalSocket(target: ExternalTarget, path: string, handlers: BackendSocketHandlers): BackendSocket {
  const url = new URL(externalUrl(target.baseUrl, path));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return queuedSocket(new WebSocket(url, { headers: target.headers }), handlers);
}

export function externalProvider(target: ExternalTarget): OpenAICompatibleProvider {
  return createOpenAICompatible({
    name: "external",
    baseURL: target.baseUrl,
    headers: target.headers,
    includeUsage: true,
    fetch: ((url, init) => upstreamFetch(target, url, init ?? {})) as typeof globalThis.fetch,
  });
}
