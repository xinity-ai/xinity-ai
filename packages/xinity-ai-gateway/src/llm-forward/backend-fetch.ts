import { createOpenAICompatible, type OpenAICompatibleProvider } from "@ai-sdk/openai-compatible";
import { signRequest } from "common-env";
import { config } from "../config";
import type { DaemonTarget } from "./forward-target";
import { addStreamUsageOptions } from "./stream-usage-options";

const customCa = config.inference.ca;
const tlsOptions = customCa ? { ca: customCa } : undefined;

export function backendUrl(host: string, installationId: string, path: string, tls: boolean): string {
  const protocol = tls ? "https" : "http";
  return `${protocol}://${host}/proxy/${encodeURIComponent(installationId)}${path}`;
}

/** Perform a fetch to a daemon inference proxy, proving the node token without sending it. */
export function backendFetch(url: string | URL | Request, init?: RequestInit & { authToken?: string }): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (init?.authToken) {
    const { pathname, search } = new URL(url instanceof Request ? url.url : url);
    headers.set("authorization", signRequest(init.authToken, {
      method: init.method ?? "GET",
      path: `${pathname}${search}`,
    }));
  }
  // A non-streaming completion stays silent until done, so Bun's idle timer would cut it before BACKEND_TIMEOUT_MS.
  return fetch(url, { ...init, headers, timeout: false, ...(tlsOptions ? { tls: tlsOptions } : {}) });
}

type BackendTarget = Omit<DaemonTarget, "type" | "nodeId" | "driver">;

export type BackendSocketHandlers = {
  onMessage: (data: string) => void;
  onClose: (code: number, reason: string) => void;
};

export type BackendSocket = { send: (data: string) => void; close: () => void };

/** Open a WebSocket to a daemon inference proxy. */
export function backendSocket(target: BackendTarget, path: string, handlers: BackendSocketHandlers): BackendSocket {
  const url = new URL(backendUrl(target.host, target.installationId, path, target.tls));
  url.protocol = target.tls ? "wss:" : "ws:";
  const headers = target.authToken
    ? { authorization: signRequest(target.authToken, { method: "GET", path: `${url.pathname}${url.search}` }) }
    : undefined;
  return queuedSocket(new WebSocket(url, { headers, ...(tlsOptions ? { tls: tlsOptions } : {}) }), handlers);
}

/** Frames sent before the socket connects are queued. */
export function queuedSocket(socket: WebSocket, handlers: BackendSocketHandlers): BackendSocket {
  const pending: string[] = [];

  socket.addEventListener("open", () => {
    for (const data of pending.splice(0)) {
      socket.send(data);
    }
  });
  socket.addEventListener("message", (event) => handlers.onMessage(String(event.data)));
  socket.addEventListener("close", (event) => handlers.onClose(event.code, event.reason));

  return {
    send: (data) => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(data);
      } else if (socket.readyState === WebSocket.CONNECTING) {
        pending.push(data);
      }
    },
    close: () => socket.close(),
  };
}

export function nodeProvider(target: DaemonTarget): OpenAICompatibleProvider {
  const authToken = target.authToken ?? undefined;
  return createOpenAICompatible({
    name: target.driver,
    baseURL: backendUrl(target.host, target.installationId, "/v1", target.tls),
    includeUsage: true,
    supportsStructuredOutputs: target.driver === "vllm",
    transformRequestBody: addStreamUsageOptions,
    fetch: ((url, init) => backendFetch(url, { ...init, authToken })) as typeof globalThis.fetch,
  });
}

export type IdleTimeout = { signal: AbortSignal; reset: () => void; clear: () => void };

/**
 * Create a resettable idle timeout. Each call to `reset()` restarts the
 * countdown. If the timer fires, the returned signal aborts with a
 * TimeoutError identical to AbortSignal.timeout().
 */
export function createIdleTimeout(): IdleTimeout {
  const ms = config.inference.backendTimeoutMs();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function reset() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
    }, ms);
  }

  function clear() {
    clearTimeout(timer);
  }

  reset();
  return { signal: controller.signal, reset, clear };
}

/** Post a JSON body to a daemon-proxied backend endpoint with the standard timeout. */
export function backendPostJson(
  target: BackendTarget,
  path: string,
  body: unknown,
  signal: AbortSignal,
): Promise<Response> {
  return backendFetch(backendUrl(target.host, target.installationId, path, target.tls), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
    authToken: target.authToken ?? undefined,
  });
}

/**
 * Post a multipart form to a daemon-proxied backend endpoint.
 * No Content-Type is set so fetch derives the multipart boundary.
 */
export function backendPostForm(
  target: BackendTarget,
  path: string,
  form: FormData,
  signal: AbortSignal,
): Promise<Response> {
  return backendFetch(backendUrl(target.host, target.installationId, path, target.tls), {
    method: "POST",
    body: form,
    signal,
    authToken: target.authToken ?? undefined,
  });
}
