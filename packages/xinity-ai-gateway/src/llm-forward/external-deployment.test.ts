import { describe, test, expect, beforeEach, afterEach, afterAll, spyOn, jest } from "bun:test";
import { createSecretKeyring, type CredentialFailure, type EgressMode } from "common-env";
import { config } from "../config";
import { cache, memoryCache } from "../cache";
import { TEST_ENV } from "./mock-env";
import { resolveExternal, type ExternalPayload } from "./external-deployment";
import { _deps, noteUpstreamResponse } from "./credential-cooldown";
import type { ExternalTarget } from "./forward-target";
import type { ModelLookup } from "./model-data";

let memory = memoryCache();
const cacheSpies = [
  spyOn(cache, "mget").mockImplementation((keys) => memory.mget(keys)),
  spyOn(cache, "set").mockImplementation((key, value, ttl) => memory.set(key, value, ttl)),
];
const originalWriteLastFailure = _deps.writeLastFailure;
const writeLastFailure = jest.fn(async (_credentialId: string, _failure: CredentialFailure) => {});
_deps.writeLastFailure = writeLastFailure;

afterAll(() => {
  cacheSpies.forEach((spy) => spy.mockRestore());
  _deps.writeLastFailure = originalWriteLastFailure;
});

beforeEach(() => {
  memory = memoryCache();
  writeLastFailure.mockClear();
});

const ring = createSecretKeyring({ current: TEST_ENV.XINITY_SECRET_KEY });
const BASE_URL = "http://llm.internal:8000/v1";

function credential(id: string, key: string, sealedUnder = id) {
  return { id, label: `label-${id}`, sealedKey: ring.seal(key, sealedUnder), auth: { type: "bearer" as const, version: 1 as const } };
}

function payload(id: string, credentials: ExternalPayload["credentials"]): ExternalPayload {
  return {
    id,
    connection: { kind: "openai-compatible", version: 1, baseUrl: BASE_URL },
    model: "upstream-model",
    metadata: { version: 1, modelType: "chat", maxContextLength: 32_768 },
    credentials,
  };
}

function headersOf(lookup: ModelLookup): Record<string, string> | undefined {
  return lookup.status === "found" && lookup.info.target.type === "external" ? lookup.info.target.served.headers : undefined;
}

describe("resolveExternal", () => {
  const original = { mode: config.egress.mode, allowedOrigins: config.egress.allowedOrigins };
  const allow = (mode: EgressMode, origins: string[]) => {
    config.egress.mode = () => mode;
    config.egress.allowedOrigins = () => origins;
  };

  beforeEach(() => allow("allowlist", ["http://llm.internal:8000"]));
  afterEach(() => {
    config.egress.mode = original.mode;
    config.egress.allowedOrigins = original.allowedOrigins;
  });

  test("sends requests to the endpoint with each credential in turn", async () => {
    const both = payload("ext-turns", [credential("cred-a", "sk-a"), credential("cred-b", "sk-b")]);

    const keys = [];
    for (let i = 0; i < 3; i++) {
      keys.push(headersOf(await resolveExternal(both))?.authorization);
    }
    expect(keys).toEqual(["Bearer sk-a", "Bearer sk-b", "Bearer sk-a"]);
  });

  test("refuses an endpoint the egress policy does not allow", async () => {
    allow("allowlist", ["http://other.internal:8000"]);
    expect(await resolveExternal(payload("ext-blocked", [credential("cred-a", "sk-a")]))).toEqual({ status: "blocked" });

    allow("off", ["http://llm.internal:8000"]);
    expect(await resolveExternal(payload("ext-off", [credential("cred-a", "sk-a")]))).toEqual({ status: "blocked" });
  });

  test("skips a key sealed for another credential", async () => {
    const moved = payload("ext-moved", [credential("cred-a", "sk-a", "cred-x"), credential("cred-b", "sk-b")]);
    expect(headersOf(await resolveExternal(moved))?.authorization).toBe("Bearer sk-b");

    const none = payload("ext-none", [credential("cred-a", "sk-a", "cred-x")]);
    expect(await resolveExternal(none)).toEqual({ status: "unavailable" });
  });

  describe("after the upstream refuses a credential", () => {
    const targetOf = (lookup: ModelLookup) => (lookup.status === "found" ? lookup.info.target as ExternalTarget : undefined);
    const refuse = (target: ExternalTarget | undefined, status: number, headers: Record<string, string> = {}) =>
      noteUpstreamResponse(target!.served, new Response(null, { status, headers }));

    test("moves on to the next credential while the refused one cools down", async () => {
      const both = payload("ext-cool", [credential("cred-a", "sk-a"), credential("cred-b", "sk-b")]);
      await refuse(targetOf(await resolveExternal(both)), 429, { "retry-after": "120" });

      const keys = [];
      for (let i = 0; i < 2; i++) {
        keys.push(headersOf(await resolveExternal(both))?.authorization);
      }
      expect(keys).toEqual(["Bearer sk-b", "Bearer sk-b"]);
    });

    test("answers with the shortest wait once every credential cools down", async () => {
      const both = payload("ext-all-cool", [credential("cred-a", "sk-a"), credential("cred-b", "sk-b")]);
      await refuse(targetOf(await resolveExternal(both)), 429, { "retry-after": "120" });
      await refuse(targetOf(await resolveExternal(both)), 401);

      expect(await resolveExternal(both)).toEqual({ status: "cooling", retryAfterSeconds: 120 });
    });

    test("records why a credential stopped once, not on every refusal", async () => {
      const one = payload("ext-once", [credential("cred-a", "sk-a")]);
      const target = targetOf(await resolveExternal(one));
      await refuse(target, 402);
      await refuse(target, 402);

      expect(writeLastFailure).toHaveBeenCalledTimes(1);
      expect(writeLastFailure.mock.calls[0]![1]).toMatchObject({ reason: "exhausted", status: 402 });
    });

    test("keeps sending requests without authentication to an endpoint that takes no credentials", async () => {
      const open = payload("ext-open", []);
      const target = targetOf(await resolveExternal(open));
      expect(target?.served.headers).toEqual({});

      await refuse(target, 401);

      expect(writeLastFailure).not.toHaveBeenCalled();
      expect(headersOf(await resolveExternal(open))).toEqual({});
    });

    test("keeps using a credential after an endpoint failure", async () => {
      const one = payload("ext-5xx", [credential("cred-a", "sk-a")]);
      await refuse(targetOf(await resolveExternal(one)), 500);

      expect(headersOf(await resolveExternal(one))?.authorization).toBe("Bearer sk-a");
    });
  });
});
