import { describe, test, expect } from "bun:test";
import { forwardPostJson, type ExternalTarget } from "./forward-target";

describe("an external target", () => {
  test("receives the OpenAI path under its base URL, with the credential's headers", async () => {
    const received: { path: string; authorization: string | null }[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: (req) => {
        received.push({ path: new URL(req.url).pathname, authorization: req.headers.get("authorization") });
        return Response.json({});
      },
    });

    const target: ExternalTarget = {
      type: "external",
      baseUrl: `http://127.0.0.1:${server.port}/v1/`,
      headers: { authorization: "Bearer sk-test" },
      credentialId: "cred-1",
      credentialLabel: "team-a",
    };

    try {
      const res = await forwardPostJson(target, "/v1/embeddings", { input: "hi" }, AbortSignal.timeout(5_000));
      expect(res.status).toBe(200);
      expect(received).toEqual([{ path: "/v1/embeddings", authorization: "Bearer sk-test" }]);
    } finally {
      await server.stop(true);
    }
  });
});
