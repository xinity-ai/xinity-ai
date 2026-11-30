import { createOpenAICompatible, type OpenAICompatibleProvider } from "@ai-sdk/openai-compatible";
import type { ExternalTarget } from "./forward-target";

// Endpoints name OpenAI paths with their /v1 prefix, which an external base URL already ends in.
export function externalUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path.replace(/^\/v1(?=\/)/, "")}`;
}

export function externalPostJson(target: ExternalTarget, path: string, body: unknown, signal: AbortSignal): Promise<Response> {
  return fetch(externalUrl(target.baseUrl, path), {
    method: "POST",
    headers: { ...target.headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
}

export function externalPostForm(target: ExternalTarget, path: string, form: FormData, signal: AbortSignal): Promise<Response> {
  return fetch(externalUrl(target.baseUrl, path), { method: "POST", headers: target.headers, body: form, signal });
}

export function externalProvider(target: ExternalTarget): OpenAICompatibleProvider {
  return createOpenAICompatible({
    name: "external",
    baseURL: target.baseUrl,
    headers: target.headers,
    includeUsage: true,
  });
}
