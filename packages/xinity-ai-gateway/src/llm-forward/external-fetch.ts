import { createOpenAICompatible, type OpenAICompatibleProvider } from "@ai-sdk/openai-compatible";
import { queuedSocket, type BackendSocket, type BackendSocketHandlers } from "./backend-fetch";
import { isCredentialFailure, noteUpstreamResponse } from "./credential-cooldown";
import type { ExternalTarget } from "./forward-target";

// Endpoints name OpenAI paths with their /v1 prefix, which an external base URL already ends in.
export function externalUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path.replace(/^\/v1(?=\/)/, "")}`;
}

/** Tries the target's credentials in turn while the upstream refuses them. Nothing has reached the client yet. */
async function upstreamFetch(target: ExternalTarget, url: string | URL | Request, init: RequestInit): Promise<Response> {
  let response: Response | undefined;
  for (const credential of target.credentials) {
    if (response) {
      await response.body?.cancel();
    }
    target.served = credential;
    const headers = new Headers(init.headers);
    for (const [name, value] of Object.entries(credential.headers)) {
      headers.set(name, value);
    }
    response = await fetch(url, { ...init, headers });
    void noteUpstreamResponse(credential, response);
    if (!isCredentialFailure(response.status)) {
      return response;
    }
  }
  return response!;
}

export function externalPostJson(target: ExternalTarget, path: string, body: unknown, signal: AbortSignal): Promise<Response> {
  return upstreamFetch(target, externalUrl(target.baseUrl, path), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
}

export function externalPostForm(target: ExternalTarget, path: string, form: FormData, signal: AbortSignal): Promise<Response> {
  return upstreamFetch(target, externalUrl(target.baseUrl, path), { method: "POST", body: form, signal });
}

export function externalSocket(target: ExternalTarget, path: string, handlers: BackendSocketHandlers): BackendSocket {
  const url = new URL(externalUrl(target.baseUrl, path));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return queuedSocket(new WebSocket(url, { headers: target.served.headers }), handlers);
}

export function externalProvider(target: ExternalTarget): OpenAICompatibleProvider {
  return createOpenAICompatible({
    name: "external",
    baseURL: target.baseUrl,
    includeUsage: true,
    fetch: ((url, init) => upstreamFetch(target, url, init ?? {})) as typeof globalThis.fetch,
  });
}
