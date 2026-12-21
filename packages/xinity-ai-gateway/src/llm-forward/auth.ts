import { aiApiKeyT, sql, hashApiKey, apiKeyVerifier, SHA256_VERIFIER_PREFIX, DEFAULT_API_KEY_SETTINGS, type AiApiKey } from "common-db";
import { getDB } from "../db";
import { cache } from "../cache";
import { timingSafeEqual } from "node:crypto";
import { rootLogger } from "../logger";
import { config } from "../config";
import { createSemaphore } from "../semaphore";
import { errorResponse } from "./util";

const log = rootLogger.child({ name: "auth" });


function genericUnauthorized(detail?: string) {
  return new Response(JSON.stringify({
    error: {
      message: detail ?? "Unauthorized",
      type: "authentication_error",
      param: null,
      code: null,
    },
  }), {
    status: 401,
    headers: { 'Content-Type': 'application/json' },
  });
}

export type AuthResult = {
  keyId: string;
  orgId: string;
  applicationId: string | null;
  collectData: boolean;
  enforceCollectData: boolean;
}

function toAuthResult(key: CachedKey): AuthResult {
  return {
    keyId: key.id,
    orgId: key.organizationId,
    applicationId: key.applicationId,
    collectData: key.collectData,
    enforceCollectData: key.enforceCollectData,
  };
}

function hasExpired(expiresAtMs: number | null): boolean {
  return expiresAtMs !== null && expiresAtMs <= Date.now();
}

/** map to keep track of ongoing auth checks, to deal with sudden bursts of requests from the same key */
const inflightAuth = new Map<string, Promise<Response | AuthResult>>();

const EXPIRED = "API Key has expired";
const BEARER_PREFIX = "Bearer ";
const API_KEY_SPECIFIER_LENGTH = 25;

/** Leaves most of the (default 10) Postgres connections for everything else. */
const MAX_CONCURRENT_VERIFICATIONS = 3;
const VERIFY_QUEUE_TIMEOUT_MS = 2_000;
const verifyLimiter = createSemaphore(MAX_CONCURRENT_VERIFICATIONS);

export async function checkAuth(authHeader: string): Promise<Response | AuthResult> {
  if (!authHeader.startsWith(BEARER_PREFIX)) {
    return genericUnauthorized("Missing API Key");
  }
  const key = authHeader.substring(BEARER_PREFIX.length);
  const keyHash = hashApiKey(key);
  const cached = await getApiKeyCache(keyHash);
  if (cached) {
    if ("fail" in cached) {
      return genericUnauthorized(cached.fail);
    }
    if (hasExpired(cached.expiresAtMs)) {
      return genericUnauthorized(EXPIRED);
    }
    return toAuthResult(cached);
  }

  const inflight = inflightAuth.get(key);
  if (inflight) return inflight;
  const promise = verifyWithinLimit(key, keyHash).finally(() => inflightAuth.delete(key));
  inflightAuth.set(key, promise);
  return promise;
}

async function verifyWithinLimit(key: string, keyHash: string): Promise<Response | AuthResult> {
  if (!await verifyLimiter.acquire(VERIFY_QUEUE_TIMEOUT_MS)) {
    log.warn({ waiting: verifyLimiter.waiting() }, "Auth verification capacity exhausted");
    return errorResponse("Server busy, please retry", 503, { "Retry-After": "1" });
  }
  try {
    return await verifyKeyAgainstDb(key, keyHash);
  } finally {
    verifyLimiter.release();
  }
}

async function verifyKeyAgainstDb(key: string, keyHash: string): Promise<Response | AuthResult> {
  const prefix = key.substring(0, API_KEY_SPECIFIER_LENGTH);
  const [apiKeyObj] = await getDB()
    .select()
    .from(aiApiKeyT)
    .where(sql`${aiApiKeyT.specifier} = ${prefix}`).limit(1);
  if (!apiKeyObj) {
    return rejectAndCache(keyHash, "API Key not found");
  }

  if (!apiKeyObj.enabled) {
    return rejectAndCache(keyHash, "API Key is disabled");
  }

  if (apiKeyObj.deletedAt) {
    return rejectAndCache(keyHash, "API Key has been deleted");
  }

  const cacheEntry = toCacheEntry(apiKeyObj);
  if (hasExpired(cacheEntry.expiresAtMs)) {
    return rejectAndCache(keyHash, EXPIRED);
  }

  if (!await keyMatches(key, apiKeyObj)) {
    return rejectAndCache(keyHash, "Unauthorized");
  }
  setApiKeyCache(keyHash, cacheEntry, config.cache.apiKeyTtlSeconds());
  return toAuthResult(cacheEntry);
}

async function keyMatches(key: string, apiKeyObj: AiApiKey): Promise<boolean> {
  if (apiKeyObj.hash.startsWith(SHA256_VERIFIER_PREFIX)) {
    return verifiersEqual(apiKeyVerifier(key), apiKeyObj.hash);
  }
  try {
    return await Bun.password.verify(key, apiKeyObj.hash);
  } catch (error) {
    log.error({ err: error }, "Auth verification failed");
    return false;
  }
}

function verifiersEqual(presented: string, stored: string): boolean {
  if (presented.length !== stored.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(presented), Buffer.from(stored));
}

/** Caching the rejection keeps a flood of bad keys off the DB and out of argon2. */
function rejectAndCache(keyHash: string, detail: string): Response {
  setApiKeyCache(keyHash, { fail: detail }, config.cache.authFailureTtlSeconds());
  return genericUnauthorized(detail);
}

type CachedKey = Pick<AiApiKey, "organizationId" | "id" | "applicationId" | "collectData"> & {
  enforceCollectData: boolean;
  expiresAtMs: number | null;
};
type CachedAuth = CachedKey | { fail: string };

function toCacheEntry(key: AiApiKey): CachedKey {
  return {
    organizationId: key.organizationId,
    id: key.id,
    applicationId: key.applicationId,
    collectData: key.collectData,
    enforceCollectData: { ...DEFAULT_API_KEY_SETTINGS, ...key.settings }.enforceCollectData,
    expiresAtMs: key.expiresAt?.getTime() ?? null,
  };
}

const apiKeyCacheKey = (identifier: string) => `apikey:${identifier}`;

function setApiKeyCache(
  identifier: string,
  data: CachedAuth,
  ttlSeconds: number,
): void {
  void cache.set(apiKeyCacheKey(identifier), JSON.stringify(data), ttlSeconds)
    .catch((err: unknown) => log.warn({ err }, "Cache error in setApiKeyCache"));
}

async function getApiKeyCache(identifier: string): Promise<CachedAuth | null> {
  try {
    const result = await cache.get(apiKeyCacheKey(identifier));
    if (!result) return null;
    const parsed = JSON.parse(result);
    if (typeof parsed.fail === "string") return parsed as { fail: string };
    // Entries written by an older gateway lack the newer fields during a rolling deploy.
    return { collectData: true, enforceCollectData: false, expiresAtMs: null, ...parsed };
  } catch (err) {
    log.warn({ err }, "Cache error in getApiKeyCache");
    return null;
  }
}