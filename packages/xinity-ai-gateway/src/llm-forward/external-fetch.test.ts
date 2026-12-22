import { describe, test, expect, beforeAll, afterAll, beforeEach, spyOn } from "bun:test";
import { cache, memoryCache } from "../cache";
import { _deps } from "./credential-cooldown";
import { forwardPostJson, usageAttribution, type ExternalCredential, type ExternalTarget } from "./forward-target";

let memory = memoryCache();
const cacheSpies = [
  spyOn(cache, "mget").mockImplementation((keys) => memory.mget(keys)),
  spyOn(cache, "set").mockImplementation((key, value, ttl) => memory.set(key, value, ttl)),
];
const originalWriteLastFailure = _deps.writeLastFailure;
_deps.writeLastFailure = async () => {};

const answers = new Map<string, number>();
const received: { path: string; authorization: string | null }[] = [];
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch: (req) => {
      const authorization = req.headers.get("authorization");
      received.push({ path: new URL(req.url).pathname, authorization });
      const status = answers.get(authorization ?? "") ?? 200;
      return status === 307
        ? new Response(null, { status, headers: { Location: "/v1/elsewhere" } })
        : Response.json({}, { status });
    },
  });
});

afterAll(async () => {
  await server.stop(true);
  cacheSpies.forEach((spy) => spy.mockRestore());
  _deps.writeLastFailure = originalWriteLastFailure;
});

beforeEach(() => {
  memory = memoryCache();
  answers.clear();
  received.length = 0;
});

const credential = (id: string): ExternalCredential => ({ id, label: `label-${id}`, headers: { authorization: `Bearer ${id}` } });

function target(...credentials: ExternalCredential[]): ExternalTarget {
  return { type: "external", kind: "openai-compatible", baseUrl: `http://127.0.0.1:${server.port}/v1/`, credentials, served: credentials[0]! };
}

const post = (to: ExternalTarget) => forwardPostJson(to, "/v1/embeddings", { input: "hi" }, AbortSignal.timeout(5_000));

describe("an external target", () => {
  test("receives the OpenAI path under its base URL, with the credential's headers", async () => {
    const res = await post(target(credential("sk-a")));

    expect(res.status).toBe(200);
    expect(received).toEqual([{ path: "/v1/embeddings", authorization: "Bearer sk-a" }]);
  });

  test("retries with the next credential when the upstream refuses one, and attributes the request to it", async () => {
    answers.set("Bearer sk-a", 429);
    const to = target(credential("sk-a"), credential("sk-b"));

    const res = await post(to);

    expect(res.status).toBe(200);
    expect(received.map((request) => request.authorization)).toEqual(["Bearer sk-a", "Bearer sk-b"]);
    expect(usageAttribution(to).credentialId).toBe("sk-b");
  });

  test("hands the last refusal to the client once every credential was refused", async () => {
    answers.set("Bearer sk-a", 401);
    answers.set("Bearer sk-b", 402);

    const res = await post(target(credential("sk-a"), credential("sk-b")));

    expect(res.status).toBe(402);
    expect(received).toHaveLength(2);
  });

  test("does not retry an endpoint failure on another credential", async () => {
    answers.set("Bearer sk-a", 500);

    const res = await post(target(credential("sk-a"), credential("sk-b")));

    expect(res.status).toBe(500);
    expect(received).toHaveLength(1);
  });

  test.each(["openai-compatible", "anthropic"] as const)("refuses a redirect from an endpoint of kind %s instead of following it", async (kind) => {
    answers.set("Bearer sk-a", 307);

    const res = await post({ ...target(credential("sk-a"), credential("sk-b")), kind });

    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain("redirect");
    expect(received).toHaveLength(1);
  });
});
