import { sql, deploymentExternalCredentialT } from "common-db";
import type { CredentialFailure } from "common-env";
import { getDB } from "../db";
import { cache } from "../cache";
import { rootLogger } from "../logger";
import type { ExternalCredential } from "./forward-target";

const log = rootLogger.child({ name: "credential-cooldown" });

const COOLDOWN_PREFIX = "gateway:credential-cooldown:";
const RATE_LIMIT_DEFAULT_SECONDS = 30;
const REFUSED_SECONDS = 5 * 60;

type CooldownRule = { reason: CredentialFailure["reason"]; seconds: (response: Response) => number };

const COOLDOWN_RULES: Partial<Record<number, CooldownRule>> = {
  429: { reason: "rate-limited", seconds: (response) => retryAfterSeconds(response) ?? RATE_LIMIT_DEFAULT_SECONDS },
  402: { reason: "exhausted", seconds: () => REFUSED_SECONDS },
  401: { reason: "rejected", seconds: () => REFUSED_SECONDS },
  403: { reason: "rejected", seconds: () => REFUSED_SECONDS },
};

/** Whether the upstream refused the credential rather than failed itself. */
export function isCredentialFailure(status: number): boolean {
  return COOLDOWN_RULES[status] !== undefined;
}

function retryAfterSeconds(response: Response): number | undefined {
  const header = response.headers.get("retry-after");
  if (header === null) {
    return undefined;
  }
  const seconds = /^\d+$/.test(header.trim()) ? Number(header) : (Date.parse(header) - Date.now()) / 1000;
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : undefined;
}

async function writeLastFailure(credentialId: string, failure: CredentialFailure): Promise<void> {
  await getDB()
    .update(deploymentExternalCredentialT)
    .set({ lastFailure: failure })
    .where(sql`${deploymentExternalCredentialT.id} = ${credentialId}`);
}

export const _deps = { writeLastFailure };

/** When each listed credential may be used again. Credentials not cooling down are left out. */
export async function coolingUntil(credentialIds: string[]): Promise<Map<string, number>> {
  if (credentialIds.length === 0) {
    return new Map();
  }
  try {
    const values = await cache.mget(credentialIds.map((id) => `${COOLDOWN_PREFIX}${id}`));
    const now = Date.now();
    return new Map(credentialIds.flatMap((id, index) => {
      const until = Number(values[index]);
      return values[index] !== null && until > now ? [[id, until] as const] : [];
    }));
  } catch (err) {
    log.warn({ err }, "Cache error reading credential cooldowns, treating every credential as usable");
    return new Map();
  }
}

/** Puts the credential on cooldown when the upstream refused it. */
export async function noteUpstreamResponse(credential: ExternalCredential, response: Response): Promise<void> {
  const rule = COOLDOWN_RULES[response.status];
  if (!rule) {
    return;
  }
  const seconds = rule.seconds(response);
  const now = Date.now();
  const until = now + seconds * 1000;
  try {
    const alreadyCooling = (await coolingUntil([credential.id])).has(credential.id);
    await cache.set(`${COOLDOWN_PREFIX}${credential.id}`, String(until), seconds);
    if (alreadyCooling) {
      return;
    }
    log.warn({ credential: credential.label, status: response.status, seconds }, "Credential cooling down after the upstream refused it");
    await _deps.writeLastFailure(credential.id, {
      version: 1,
      reason: rule.reason,
      status: response.status,
      at: new Date(now).toISOString(),
      until: new Date(until).toISOString(),
    });
  } catch (err) {
    log.error({ err, credential: credential.label }, "Failed to record a credential cooldown");
  }
}
