import { sql, deploymentT } from "common-db";
import type { ModelType, RequestDefaultValue } from "common-env/model-catalog";
import { getDB } from "../db";
import { config } from "../config";
import { cache } from "../cache";
import { rootLogger } from "../logger";
import { loadOfType, resolveLoaded, type LoadedDeployment } from "./deployment-types";
import type { ForwardTarget } from "./forward-target";

const log = rootLogger.child({ name: "model-data" });

export type ModelInfo = {
  /** Where the request is sent. */
  target: ForwardTarget;
  specifier: string;
  /** Driver-side provider model name (e.g. gemma3:latest); used as the OpenAI body's `model` field. */
  model: string;
  /** Model type from the catalog. Undefined if catalog entry is unavailable. */
  type?: ModelType;
  tags?: string[];
  maxContextLength: number;
  audioPositionsPerSecond?: number;
  defaultInferenceSteps?: number;
  defaultGuidanceScale?: number;
  requestParams?: Record<string, string>;
  requestDefaults?: Record<string, RequestDefaultValue>;
  /** Call when the request completes to release load-balancer resources. */
  release: () => void;
}

export type ModelLookup =
  | { status: "found"; info: ModelInfo }
  | { status: "unknown" }
  | { status: "unavailable" }
  | { status: "busy" }
  | { status: "blocked" }
  | { status: "cooling"; retryAfterSeconds: number };

export type FailedLookup = Exclude<ModelLookup, { status: "found" }>;
export type ModelLookupFailure = FailedLookup["status"];

const DEPLOYMENT_CACHE_PREFIX = "gateway:deployment-entry:";

/** The notified deployment id cannot be mapped back to the org and specifier keying this cache. */
export async function invalidateDeployments(): Promise<void> {
  try {
    await cache.delPrefix(DEPLOYMENT_CACHE_PREFIX);
  } catch (err) {
    log.warn({ err }, "Cache error clearing deployment cache");
  }
}

async function loadDeployment(orgId: string, publicSpecifier: string): Promise<LoadedDeployment | undefined> {
  const cacheKey = `${DEPLOYMENT_CACHE_PREFIX}${orgId}:${publicSpecifier}`;
  try {
    const cached = await cache.get(cacheKey);
    if (cached) {
      return JSON.parse(cached) as LoadedDeployment;
    }
  } catch (err) {
    log.warn({ err }, "Cache error reading deployment cache");
  }

  const [entry] = await getDB().select().from(deploymentT).where(sql`
    ${deploymentT.organizationId} = ${orgId}
    AND
    ${deploymentT.publicSpecifier} = ${publicSpecifier}
    AND
    ${deploymentT.enabled}
    AND
    ${deploymentT.deletedAt} IS NULL
  `).limit(1);
  if (!entry) {
    return undefined;
  }

  const loaded: LoadedDeployment | undefined = await loadOfType(entry.type, entry);
  if (!loaded) {
    return undefined;
  }

  void cache.set(cacheKey, JSON.stringify(loaded), config.cache.modelTtlSeconds())
    .catch((err: unknown) => log.warn({ err }, "Cache error in set deployment cache"));

  return loaded;
}

export async function getModelInfo(orgId: string, publicSpecifier: string, prefixHashes?: string[]): Promise<ModelLookup> {
  const deployment = await loadDeployment(orgId, publicSpecifier);
  if (!deployment) {
    return { status: "unknown" };
  }
  return resolveLoaded(deployment, publicSpecifier, prefixHashes);
}
