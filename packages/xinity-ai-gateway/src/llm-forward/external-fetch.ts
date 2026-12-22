import { createOpenAICompatible, type OpenAICompatibleProvider } from "@ai-sdk/openai-compatible";
import type { ProviderKind } from "common-env";
import { queuedSocket, type BackendSocket, type BackendSocketHandlers } from "./backend-fetch";
import { isCredentialFailure, noteUpstreamResponse } from "./credential-cooldown";
import { ANTHROPIC_VERSION, fromMessagesResponse, openAIError, toChatCompletionStream, toMessagesRequest } from "./anthropic-messages";
import type { ExternalTarget } from "./forward-target";
import { rootLogger } from "../logger";

const log = rootLogger.child({ name: "external-fetch" });

// Endpoints name OpenAI paths with their /v1 prefix, which an external base URL already ends in.
export function externalUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path.replace(/^\/v1(?=\/)/, "")}`;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// Following one would send the request body and credential wherever it points, past the egress policy.
async function refuseRedirect(response: Response): Promise<Response> {
  await response.body?.cancel();
  log.warn({ status: response.status, location: response.headers.get("location") }, "External deployment answered with a redirect, which is not followed");
  const message = "The external deployment answered with a redirect, which the gateway does not follow. Its base URL has to name the final address.";
  return Response.json({ error: { message, type: "server_error", param: null, code: null } }, { status: 502 });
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
    // A non-streaming completion stays silent until done, so Bun's idle timer would cut it before BACKEND_TIMEOUT_MS.
    response = await fetch(url, { ...init, headers, timeout: false, redirect: "manual" });
    if (REDIRECT_STATUSES.has(response.status)) {
      return refuseRedirect(response);
    }
    void noteUpstreamResponse(credential, response);
    if (!isCredentialFailure(response.status)) {
      return response;
    }
  }
  return response!;
}

function openAIPostJson(target: ExternalTarget, path: string, body: unknown, signal: AbortSignal): Promise<Response> {
  return upstreamFetch(target, externalUrl(target.baseUrl, path), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
}

const jsonResponse = (body: unknown, status: number, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers });

// Only chat completions reach here: the gateway refuses every other operation for this kind before forwarding.
async function anthropicPostJson(target: ExternalTarget, _path: string, body: unknown, signal: AbortSignal): Promise<Response> {
  const translated = toMessagesRequest(body as Record<string, unknown>);
  if ("refusal" in translated) {
    return jsonResponse(openAIError({ error: { type: "invalid_request_error", message: translated.refusal } }, 400), 400);
  }
  const response = await upstreamFetch(target, `${target.baseUrl.replace(/\/+$/, "")}/v1/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "anthropic-version": ANTHROPIC_VERSION },
    body: JSON.stringify(translated.request),
    signal,
  });
  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => null);
    const retryAfter = response.headers.get("retry-after");
    return jsonResponse(openAIError(payload, response.status), response.status, retryAfter ? { "Retry-After": retryAfter } : {});
  }
  if (translated.request.stream) {
    return toChatCompletionStream(response);
  }
  return jsonResponse(fromMessagesResponse((await response.json()) as Record<string, unknown>), 200);
}

const POST_JSON: Record<ProviderKind, typeof openAIPostJson> = {
  "openai-compatible": openAIPostJson,
  anthropic: anthropicPostJson,
};

export function externalPostJson(target: ExternalTarget, path: string, body: unknown, signal: AbortSignal): Promise<Response> {
  return POST_JSON[target.kind](target, path, body, signal);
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
