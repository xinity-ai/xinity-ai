import { describe, test, expect, mock, jest, beforeEach, afterEach, spyOn } from "bun:test";
import { cache } from "../cache";

// --- Mocks (hoisted by bun:test) ---


const mockQueryResult: any[] = [];
/** When set, DB lookups block until resolved, so verifications can be held open. */
let dbGate: Promise<void> | null = null;
const mockGetDB = jest.fn(() => ({
  select: () => ({
    from: () => ({
      where: () => ({
        limit: async () => {
          await dbGate;
          return mockQueryResult;
        },
      }),
    }),
  }),
}));
mock.module("../db", () => ({ getDB: mockGetDB }));

// --- Import under test ---

import type { AuthResult } from "./auth";
import type { ApiKeySettings } from "common-db";
const { checkAuth } = await import("./auth");

// --- Test data ---

const FIXED_PREFIX = "test_prefix______________"; // exactly 25 chars
const FULL_KEY = `${FIXED_PREFIX}SECRETSUFFIX`;
const FULL_KEY_HASH = new Bun.CryptoHasher("sha256").update(FULL_KEY).digest("hex");
const FULL_KEY_VERIFIER = `$sha256$${FULL_KEY_HASH}`;

const fakeApiKey = {
  id: "key-123",
  organizationId: "org-456",
  applicationId: "app-789",
  collectData: true,
  settings: {} as ApiKeySettings,
  expiresAt: null as Date | null,
  enabled: true,
  deletedAt: null,
  hash: "$argon2id$v=19$m=65536,t=2,p=1$fakesalt$fakehash",
  specifier: FIXED_PREFIX,
  name: "Test Key",
  createdAt: new Date(),
  updatedAt: new Date(),
};

function makeBearerHeader(prefix?: string): string {
  return `Bearer ${prefix ?? FIXED_PREFIX}SECRETSUFFIX`;
}

// --- Cache spies ---

let mockCacheGet: ReturnType<typeof spyOn>;
let mockCacheSet: ReturnType<typeof spyOn>;

// --- Helpers ---

async function expectUnauthorized(result: Response | AuthResult, detail?: string) {
  expect(result).toBeInstanceOf(Response);
  const res = result as Response;
  expect(res.status).toBe(401);
  const body = await res.json() as { error: { type: string; message: string } };
  expect(body.error.type).toBe("authentication_error");
  if (detail) {
    expect(body.error.message).toBe(detail);
  }
}

// --- Tests ---

describe("checkAuth", () => {
  beforeEach(() => {
    mockGetDB.mockClear();
    mockQueryResult.length = 0;
    dbGate = null;

    // Default: cache miss, set succeeds
    mockCacheGet = spyOn(cache, "get").mockResolvedValue(null);
    mockCacheSet = spyOn(cache, "set").mockResolvedValue();
  });

  afterEach(() => {
    mockCacheGet.mockRestore();
    mockCacheSet.mockRestore();
  });

  test("returns 401 when auth header doesn't start with 'Bearer '", async () => {
    const result = await checkAuth("Basic abc123");
    await expectUnauthorized(result, "Missing API Key");
  });

  test("returns AuthResult from cache when key is cached", async () => {
    const cached = {
      id: "cached-key",
      organizationId: "cached-org",
      applicationId: "cached-app",
      collectData: false,
    };
    mockCacheGet.mockResolvedValue(JSON.stringify(cached));

    const result = await checkAuth(makeBearerHeader());

    expect(result).not.toBeInstanceOf(Response);
    const auth = result as AuthResult;
    expect(auth.keyId).toBe("cached-key");
    expect(auth.orgId).toBe("cached-org");
    expect(auth.applicationId).toBe("cached-app");
    expect(auth.collectData).toBe(false);
    // Should not hit DB
    expect(mockGetDB).not.toHaveBeenCalled();
  });

  test("returns collectData true by default from cache when field is missing", async () => {
    const cached = {
      id: "cached-key",
      organizationId: "cached-org",
      applicationId: null,
      // collectData intentionally omitted
    };
    mockCacheGet.mockResolvedValue(JSON.stringify(cached));

    const result = await checkAuth(makeBearerHeader());

    expect(result).not.toBeInstanceOf(Response);
    const auth = result as AuthResult;
    expect(auth.collectData).toBe(true);
  });

  test("defaults the newer fields of a cache entry written by an older gateway", async () => {
    mockCacheGet.mockResolvedValue(JSON.stringify({ id: "cached-key", organizationId: "cached-org", applicationId: null, collectData: false }));

    const result = await checkAuth(makeBearerHeader());

    expect(result).not.toBeInstanceOf(Response);
    expect((result as AuthResult).enforceCollectData).toBe(false);
  });

  test("rejects a cached key once its expiry has passed, without waiting for the cache TTL", async () => {
    mockCacheGet.mockResolvedValue(JSON.stringify({
      id: "cached-key",
      organizationId: "cached-org",
      applicationId: null,
      collectData: true,
      enforceCollectData: false,
      expiresAtMs: Date.now() - 1,
    }));

    const result = await checkAuth(makeBearerHeader());

    await expectUnauthorized(result, "API Key has expired");
    expect(mockGetDB).not.toHaveBeenCalled();
  });

  test("returns 401 when API key has expired", async () => {
    mockQueryResult.push({ ...fakeApiKey, hash: FULL_KEY_VERIFIER, expiresAt: new Date(Date.now() - 1000) });

    const result = await checkAuth(makeBearerHeader());
    await expectUnauthorized(result, "API Key has expired");
  });

  test("caches a key with a future expiry together with its expiry and logging enforcement", async () => {
    const expiresAt = new Date(Date.now() + 60_000);
    mockQueryResult.push({ ...fakeApiKey, hash: FULL_KEY_VERIFIER, expiresAt, settings: { enforceCollectData: true } });

    const result = await checkAuth(makeBearerHeader());

    expect(result).not.toBeInstanceOf(Response);
    expect((result as AuthResult).enforceCollectData).toBe(true);
    const [, cacheValue] = mockCacheSet.mock.calls[0] as [string, string, number];
    expect(JSON.parse(cacheValue)).toMatchObject({ expiresAtMs: expiresAt.getTime(), enforceCollectData: true });
  });

  test("returns 401 when API key prefix not found in DB", async () => {
    // No cache, no DB result
    mockQueryResult.length = 0;

    const result = await checkAuth(makeBearerHeader());
    await expectUnauthorized(result, "API Key not found");
    expect(mockGetDB).toHaveBeenCalled();
  });

  test("returns 401 from cached failure without hitting DB", async () => {
    mockCacheGet.mockResolvedValue(JSON.stringify({ fail: "API Key not found" }));

    const result = await checkAuth(makeBearerHeader());

    await expectUnauthorized(result, "API Key not found");
    expect(mockGetDB).not.toHaveBeenCalled();
  });

  test("caches the failure when API key prefix not found in DB", async () => {
    mockQueryResult.length = 0;

    await checkAuth(makeBearerHeader());

    const [cacheKey, cacheValue, ttl] = mockCacheSet.mock.calls[0] as [string, string, number];
    expect(cacheKey).toBe(`apikey:${FULL_KEY_HASH}`);
    expect(JSON.parse(cacheValue)).toEqual({ fail: "API Key not found" });
    expect(ttl).toBeLessThan(120);
  });

  test("returns 401 when API key is disabled", async () => {
    mockQueryResult.push({ ...fakeApiKey, enabled: false });

    const result = await checkAuth(makeBearerHeader());
    await expectUnauthorized(result, "API Key is disabled");
  });

  test("returns 401 when API key is deleted", async () => {
    mockQueryResult.push({ ...fakeApiKey, deletedAt: new Date() });

    const result = await checkAuth(makeBearerHeader());
    await expectUnauthorized(result, "API Key has been deleted");
  });

  test("returns 401 when password verification fails", async () => {
    mockQueryResult.push({ ...fakeApiKey });

    const originalVerify = Bun.password.verify;
    Bun.password.verify = jest.fn(() => Promise.resolve(false)) as any;

    try {
      const result = await checkAuth(makeBearerHeader());
      await expectUnauthorized(result);
    } finally {
      Bun.password.verify = originalVerify;
    }
  });

  test("returns 401 when password verification throws", async () => {
    mockQueryResult.push({ ...fakeApiKey });

    const originalVerify = Bun.password.verify;
    Bun.password.verify = jest.fn(() => Promise.reject(new Error("hash error"))) as any;

    try {
      const result = await checkAuth(makeBearerHeader());
      await expectUnauthorized(result);
    } finally {
      Bun.password.verify = originalVerify;
    }
  });

  test("returns AuthResult on successful verification and caches it", async () => {
    mockQueryResult.push({ ...fakeApiKey });

    const originalVerify = Bun.password.verify;
    Bun.password.verify = jest.fn(() => Promise.resolve(true)) as any;

    try {
      const result = await checkAuth(makeBearerHeader());

      expect(result).not.toBeInstanceOf(Response);
      const auth = result as AuthResult;
      expect(auth.keyId).toBe("key-123");
      expect(auth.orgId).toBe("org-456");
      expect(auth.applicationId).toBe("app-789");
      expect(auth.collectData).toBe(true);

      // Verify it was cached
      expect(mockCacheSet).toHaveBeenCalled();
      const [cacheKey, cacheValue] = mockCacheSet.mock.calls[0];
      expect(cacheKey).toBe(`apikey:${FULL_KEY_HASH}`);
      const cached = JSON.parse(cacheValue);
      expect(cached.id).toBe("key-123");
      expect(cached.organizationId).toBe("org-456");
    } finally {
      Bun.password.verify = originalVerify;
    }
  });

  test("verifies a sha256 verifier by digest, without argon2", async () => {
    mockQueryResult.push({ ...fakeApiKey, hash: FULL_KEY_VERIFIER });

    const originalVerify = Bun.password.verify;
    const verifySpy = jest.fn(() => Promise.resolve(true));
    Bun.password.verify = verifySpy as any;

    try {
      const result = await checkAuth(makeBearerHeader());

      expect(result).not.toBeInstanceOf(Response);
      expect((result as AuthResult).keyId).toBe("key-123");
      expect(verifySpy).not.toHaveBeenCalled();
    } finally {
      Bun.password.verify = originalVerify;
    }
  });

  test("rejects a wrong secret against a sha256 verifier, without argon2", async () => {
    mockQueryResult.push({ ...fakeApiKey, hash: FULL_KEY_VERIFIER });

    const originalVerify = Bun.password.verify;
    const verifySpy = jest.fn(() => Promise.resolve(true));
    Bun.password.verify = verifySpy as any;

    try {
      const result = await checkAuth(`Bearer ${FIXED_PREFIX}WRONGSUFFIX`);

      await expectUnauthorized(result);
      expect(verifySpy).not.toHaveBeenCalled();
    } finally {
      Bun.password.verify = originalVerify;
    }
  });

  test("still verifies a legacy argon2 verifier via argon2", async () => {
    mockQueryResult.push({ ...fakeApiKey });

    const originalVerify = Bun.password.verify;
    const verifySpy = jest.fn(() => Promise.resolve(true));
    Bun.password.verify = verifySpy as any;

    try {
      const result = await checkAuth(makeBearerHeader());

      expect(result).not.toBeInstanceOf(Response);
      expect((result as AuthResult).keyId).toBe("key-123");
      expect(verifySpy).toHaveBeenCalledWith(FULL_KEY, fakeApiKey.hash);
    } finally {
      Bun.password.verify = originalVerify;
    }
  });

  test("caps concurrent uncached verifications so the DB pool cannot be flooded", async () => {
    let openGate = () => { };
    dbGate = new Promise<void>(resolve => { openGate = resolve; });

    const attempts = Array.from({ length: 6 }, (_, i) =>
      checkAuth(`Bearer ${FIXED_PREFIX}DISTINCT${i}`));
    await Bun.sleep(5);

    expect(mockGetDB).toHaveBeenCalledTimes(3);

    openGate();
    await Promise.all(attempts);
    expect(mockGetDB).toHaveBeenCalledTimes(6);
  });

  test("sheds with 503 when queued verifications exceed the wait budget", async () => {
    let openGate = () => { };
    dbGate = new Promise<void>(resolve => { openGate = resolve; });

    const held = Array.from({ length: 3 }, (_, i) =>
      checkAuth(`Bearer ${FIXED_PREFIX}HELD${i}`));
    await Bun.sleep(5);

    const shed = await checkAuth(makeBearerHeader());
    expect(shed).toBeInstanceOf(Response);
    expect((shed as Response).status).toBe(503);
    expect((shed as Response).headers.get("Retry-After")).toBe("1");
    // A transient shed must not be remembered as an auth failure
    expect(mockCacheSet).not.toHaveBeenCalled();

    openGate();
    await Promise.all(held);
  }, 10_000);
});
