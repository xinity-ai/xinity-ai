import { inArray, sql, deploymentExternalT, deploymentExternalCredentialT, type Deployment } from "common-db";
import {
  createSecretKeyring,
  egressAllowed,
  type ExternalConnection,
  type ProviderKind,
  type ExternalModelMetadata,
  type SecretKeyring,
} from "common-env";
import { getDB } from "../db";
import { config } from "../config";
import { rootLogger } from "../logger";
import type { ModelLookup } from "./model-data";
import type { GatewayDeploymentType, ModelDescription } from "./deployment-types";
import type { ExternalCredential } from "./forward-target";
import { coolingUntil } from "./credential-cooldown";

const log = rootLogger.child({ name: "external-deployment" });

type SealedCredential = { id: string; label: string; sealedKey: string };

// Cached between requests, so keys stay sealed in it and are opened per request.
export type ExternalPayload = {
  id: string;
  connection: ExternalConnection;
  model: string;
  metadata: ExternalModelMetadata;
  credentials: SealedCredential[];
};

// How each kind of endpoint expects a key.
const KEY_HEADERS: Record<ProviderKind, (key: string) => Record<string, string>> = {
  "openai-compatible": (key) => ({ authorization: `Bearer ${key}` }),
  anthropic: (key) => ({ "x-api-key": key }),
};

// A deployment without credentials talks to an endpoint that takes requests without authentication.
const ANONYMOUS: ExternalCredential = { id: null, label: "none", headers: {} };

let keyring: SecretKeyring | undefined;

function secretKeyring(): SecretKeyring {
  keyring ??= createSecretKeyring({ current: config.secretKey, previous: config.previousSecretKey });
  return keyring;
}

const nextCredential = new Map<string, number>();

export async function loadExternalRow(id: string): Promise<ExternalPayload | undefined> {
  const [row] = await getDB()
    .select({
      id: deploymentExternalT.id,
      connection: deploymentExternalT.connection,
      model: deploymentExternalT.model,
      metadata: deploymentExternalT.metadata,
    })
    .from(deploymentExternalT)
    .where(sql`${deploymentExternalT.id} = ${id}`)
    .limit(1);
  if (!row) {
    return undefined;
  }
  const live = await getDB()
    .select({
      id: deploymentExternalCredentialT.id,
      label: deploymentExternalCredentialT.label,
      sealedKey: deploymentExternalCredentialT.sealedKey,
    })
    .from(deploymentExternalCredentialT)
    .where(sql`${deploymentExternalCredentialT.externalId} = ${id} AND ${deploymentExternalCredentialT.deletedAt} IS NULL`)
    .orderBy(deploymentExternalCredentialT.createdAt);
  const credentials = live.flatMap(({ sealedKey, ...credential }) => (sealedKey === null ? [] : [{ ...credential, sealedKey }]));
  return { ...row, credentials };
}

function openKey(payload: ExternalPayload, credential: SealedCredential): string | undefined {
  try {
    return secretKeyring().open(credential.sealedKey, credential.id);
  } catch (err) {
    log.error({ err, externalId: payload.id, credential: credential.label }, "Skipping a credential whose key cannot be opened");
    return undefined;
  }
}

export async function resolveExternal(payload: ExternalPayload): Promise<ModelLookup> {
  const policy = { mode: config.egress.mode(), allowedOrigins: config.egress.allowedOrigins() };
  if (!egressAllowed(policy, payload.connection.baseUrl)) {
    return { status: "blocked" };
  }

  const cooling = await coolingUntil(payload.credentials.map((credential) => credential.id));
  const start = nextCredential.get(payload.id) ?? 0;
  const rotated = payload.credentials.map((_, offset) => (start + offset) % payload.credentials.length);
  const usable = payload.credentials.length === 0 ? [{ index: 0, credential: ANONYMOUS }] : rotated.flatMap((index) => {
    const credential = payload.credentials[index]!;
    const key = cooling.has(credential.id) ? undefined : openKey(payload, credential);
    return key === undefined
      ? []
      : [{ index, credential: { id: credential.id, label: credential.label, headers: KEY_HEADERS[payload.connection.kind](key) } }];
  });

  const [first] = usable;
  if (first) {
    nextCredential.set(payload.id, first.index + 1);
    return {
      status: "found",
      info: {
        target: {
          type: "external",
          kind: payload.connection.kind,
          baseUrl: payload.connection.baseUrl,
          credentials: usable.map(({ credential }) => credential),
          served: first.credential,
        },
        specifier: payload.model,
        model: payload.model,
        type: payload.metadata.modelType,
        maxContextLength: payload.metadata.maxContextLength,
        release: () => {},
      },
    };
  }
  if (cooling.size > 0) {
    const soonest = Math.min(...cooling.values());
    return { status: "cooling", retryAfterSeconds: Math.max(1, Math.ceil((soonest - Date.now()) / 1000)) };
  }
  return { status: "unavailable" };
}

async function describeExternal(entries: Deployment[]): Promise<Map<string, ModelDescription>> {
  const ids = entries.flatMap((entry) => entry.externalId ?? []);
  if (ids.length === 0) {
    return new Map();
  }
  const rows = await getDB()
    .select({ id: deploymentExternalT.id, metadata: deploymentExternalT.metadata })
    .from(deploymentExternalT)
    .where(inArray(deploymentExternalT.id, ids));
  const contextLengths = new Map(rows.map((row) => [row.id, row.metadata.maxContextLength]));
  return new Map(entries.flatMap((entry) => {
    const maxModelLen = entry.externalId ? contextLengths.get(entry.externalId) : undefined;
    return maxModelLen === undefined ? [] : [[entry.id, { status: "ready", canary: false, maxModelLen }] as const];
  }));
}

export const externalDeployment: GatewayDeploymentType<ExternalPayload> = {
  load: (entry) => (entry.externalId ? loadExternalRow(entry.externalId) : Promise.resolve(undefined)),
  resolve: (payload) => resolveExternal(payload),
  describe: describeExternal,
};
