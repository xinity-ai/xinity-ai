import { describe, test, expect, afterEach } from "bun:test";
import { verifyRequest } from "common-env";
import { backendFetch, backendUrl, nodeProvider } from "./backend-fetch";
import { addStreamUsageOptions } from "./stream-usage-options";

const TOKEN = "node-auth-token-value";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function capture(): { sent: Request[] } {
  const sent: Request[] = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    sent.push(new Request(String(input), init));
    return Promise.resolve(new Response("{}"));
  }) as typeof fetch;
  return { sent };
}

describe("backendFetch", () => {
  const url = backendUrl("10.0.0.1:4044", "meta-llama/Llama-3.1-8B", "/v1/chat/completions", false);

  test("proves the node token without putting it on the wire", async () => {
    const { sent } = capture();

    await backendFetch(url, { method: "POST", authToken: TOKEN });

    const header = sent[0]!.headers.get("authorization")!;
    expect(header).not.toContain(TOKEN);
    expect(verifyRequest(TOKEN, header, {
      method: "POST",
      path: "/proxy/meta-llama%2FLlama-3.1-8B/v1/chat/completions",
    })).toEqual({ ok: true });
  });

  test("covers the query string, which selects streaming", async () => {
    const { sent } = capture();

    await backendFetch(`${url}?stream=true`, { method: "POST", authToken: TOKEN });

    const header = sent[0]!.headers.get("authorization")!;
    expect(verifyRequest(TOKEN, header, {
      method: "POST",
      path: "/proxy/meta-llama%2FLlama-3.1-8B/v1/chat/completions",
    }).ok).toBe(false);
  });

  test("sends no authorization at all when the node has no token yet", async () => {
    const { sent } = capture();

    await backendFetch(url, { method: "POST" });

    expect(sent[0]!.headers.get("authorization")).toBeNull();
  });
});

// The gateway signs the path it builds and the daemon verifies the one it receives, so the
// path has to cross a real connection unchanged.
describe("across a real connection", () => {
  const daemonVerdictFor = async (installationId: string) => {
    let verdict: unknown;
    const server = Bun.serve({
      port: 0,
      fetch: (req) => {
        const url = new URL(req.url);
        verdict = verifyRequest(TOKEN, req.headers.get("authorization"), {
          method: req.method,
          path: `${url.pathname}${url.search}`,
        });
        return new Response("{}");
      },
    });

    try {
      await backendFetch(
        backendUrl(`127.0.0.1:${server.port}`, installationId, "/v1/chat/completions", false),
        { method: "POST", authToken: TOKEN, body: "{}" },
      );
    } finally {
      server.stop(true);
    }
    return verdict;
  };

  test("the signature matches the path the daemon receives", async () => {
    expect(await daemonVerdictFor("3f1a2b3c-0000-4000-8000-000000000001")).toEqual({ ok: true });
  });

  test("requests the AI SDK makes are signed, never sent with the token as a bearer", async () => {
    let authorization: string | null = null;
    let verdict: unknown;
    const server = Bun.serve({
      port: 0,
      fetch: (req) => {
        const url = new URL(req.url);
        authorization = req.headers.get("authorization");
        verdict = verifyRequest(TOKEN, authorization, { method: req.method, path: `${url.pathname}${url.search}` });
        return new Response("refused", { status: 401 });
      },
    });

    const provider = nodeProvider({
      type: "daemon",
      nodeId: "node-1",
      host: `127.0.0.1:${server.port}`,
      installationId: "inst-1",
      tls: false,
      authToken: TOKEN,
      driver: "ollama",
    });
    try {
      await expect(provider.chatModel("llama3:latest")
        .doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })).rejects.toThrow();
    } finally {
      server.stop(true);
    }

    expect(authorization).not.toContain(TOKEN);
    expect(verdict).toEqual({ ok: true });
  });
});

describe("addStreamUsageOptions", () => {
  test("adds both flags to a streaming body and keeps its other stream_options", () => {
    const body = { model: "m", stream: true, stream_options: { include_usage: false, other: 1 } };
    expect(addStreamUsageOptions(body)).toEqual({
      model: "m",
      stream: true,
      stream_options: { include_usage: true, continuous_usage_stats: true, other: 1 },
    });
  });

  test("returns a non-streaming body without change", () => {
    const body = { model: "m", messages: [] };
    expect(addStreamUsageOptions(body)).toBe(body);
  });
});

// This fails if an AI SDK upgrade stops calling transformRequestBody.
describe("nodeProvider request body", () => {
  const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }];
  const provider = () => nodeProvider({ host: "10.0.0.1:4044", installationId: "inst-1", tls: false, authToken: null, driver: "vllm" });

  test("a streaming call asks for the usage on every chunk", async () => {
    const { sent } = capture();

    await Promise.resolve(provider().chatModel("m").doStream({ prompt })).catch(() => {});

    const body = await sent[0]!.json() as { stream_options?: unknown };
    expect(body.stream_options).toEqual({ include_usage: true, continuous_usage_stats: true });
  });

  test("a non-streaming call sends no stream_options", async () => {
    const { sent } = capture();

    await Promise.resolve(provider().chatModel("m").doGenerate({ prompt })).catch(() => {});

    const body = await sent[0]!.json() as { stream_options?: unknown };
    expect(body.stream_options).toBeUndefined();
  });
});
