import { randomUUID } from "node:crypto";
import { deploymentExternalCredentialT, getTableName, inArray, sql, usageEventT } from "common-db";
import type { SecretKeyring } from "common-env";
import { getDB } from "$lib/server/db";
import { secretKeyring } from "$lib/server/lib/instance/secret-keyring";
import type { ResealOutcome } from "$lib/server/lib/instance/secret-rotation";
import type { Transaction } from "./deployment-types";

// Below this length the last characters give away too much of the key.
const MIN_HINTED_KEY_LENGTH = 12;
const HINT_CHARS = 4;

function keyHintOf(key: string): string {
  return key.length >= MIN_HINTED_KEY_LENGTH ? key.slice(-HINT_CHARS) : "";
}

// Drizzle drops the table prefix of columns in single-table selects and returning clauses,
// which would bind a bare "id" in the subquery to usage_event.id.
const outerCredentialId = sql`${sql.identifier(getTableName(deploymentExternalCredentialT))}.${sql.identifier(deploymentExternalCredentialT.id.name)}`;

const listed = {
  id: deploymentExternalCredentialT.id,
  label: deploymentExternalCredentialT.label,
  keyHint: deploymentExternalCredentialT.keyHint,
  lastFailure: deploymentExternalCredentialT.lastFailure,
  createdAt: deploymentExternalCredentialT.createdAt,
  // Read through usage_event_credential_id_created_at_idx, one index entry per key.
  lastUsedAt: sql<Date | null>`(SELECT max(${usageEventT.createdAt}) FROM ${usageEventT} WHERE ${usageEventT.credentialId} = ${outerCredentialId})`
    .mapWith(usageEventT.createdAt),
};

const live = (externalId: string, id?: string) => sql`
  ${deploymentExternalCredentialT.externalId} = ${externalId}
  AND ${deploymentExternalCredentialT.deletedAt} IS NULL
  ${id === undefined ? sql`` : sql`AND ${deploymentExternalCredentialT.id} = ${id}`}
`;

export async function listCredentials(externalId: string) {
  return getDB().select(listed).from(deploymentExternalCredentialT)
    .where(live(externalId))
    .orderBy(deploymentExternalCredentialT.createdAt);
}

type CredentialInput = { label: string; key: string };

function credentialRow(externalId: string, input: CredentialInput) {
  const id = randomUUID();
  return {
    id,
    externalId,
    label: input.label,
    sealedKey: secretKeyring().seal(input.key, id),
    keyHint: keyHintOf(input.key),
  };
}

export async function addCredential(externalId: string, input: CredentialInput) {
  const [credential] = await getDB().insert(deploymentExternalCredentialT).values(credentialRow(externalId, input)).returning(listed);
  return credential;
}

export async function addCredentials(tx: Transaction, externalId: string, inputs: CredentialInput[]) {
  if (inputs.length === 0) {
    return;
  }
  await tx.insert(deploymentExternalCredentialT).values(inputs.map((input) => credentialRow(externalId, input)));
}

export async function relabelCredential(externalId: string, id: string, label: string) {
  const [credential] = await getDB().update(deploymentExternalCredentialT)
    .set({ label })
    .where(live(externalId, id))
    .returning(listed);
  return credential;
}

/** Keeps the row, so usage it served still names it, and wipes the key. */
export async function removeCredential(externalId: string, id: string): Promise<boolean> {
  const removed = await getDB().update(deploymentExternalCredentialT)
    .set({ deletedAt: new Date(), sealedKey: null })
    .where(live(externalId, id))
    .returning({ id: deploymentExternalCredentialT.id });
  return removed.length > 0;
}

/** Discards every live key of a deployment, for when its endpoint moves to another origin. */
export async function discardCredentials(tx: Transaction, externalId: string): Promise<void> {
  await tx.update(deploymentExternalCredentialT)
    .set({ deletedAt: new Date(), sealedKey: null })
    .where(live(externalId));
}

export type CredentialHealth = { live: number; usable: number };

/** A credential is usable while the gateway is not cooling it down and its key opens. */
export async function credentialHealth(externalIds: string[]): Promise<Map<string, CredentialHealth>> {
  const health = new Map(externalIds.map((id) => [id, { live: 0, usable: 0 }]));
  if (externalIds.length === 0) {
    return health;
  }
  const rows = await getDB()
    .select({
      id: deploymentExternalCredentialT.id,
      externalId: deploymentExternalCredentialT.externalId,
      sealedKey: deploymentExternalCredentialT.sealedKey,
      lastFailure: deploymentExternalCredentialT.lastFailure,
    })
    .from(deploymentExternalCredentialT)
    .where(sql`${inArray(deploymentExternalCredentialT.externalId, externalIds)} AND ${deploymentExternalCredentialT.deletedAt} IS NULL`);

  const now = Date.now();
  for (const row of rows) {
    const counts = health.get(row.externalId)!;
    counts.live++;
    const cooling = row.lastFailure !== null && Date.parse(row.lastFailure.until) > now;
    if (!cooling && row.sealedKey !== null && opens(row.sealedKey, row.id)) {
      counts.usable++;
    }
  }
  return health;
}

function opens(sealedKey: string, id: string): boolean {
  try {
    secretKeyring().open(sealedKey, id);
    return true;
  } catch {
    return false;
  }
}

export async function resealCredentials(ring: SecretKeyring): Promise<ResealOutcome> {
  const rows = await getDB()
    .select({ id: deploymentExternalCredentialT.id, sealedKey: deploymentExternalCredentialT.sealedKey, updatedAt: deploymentExternalCredentialT.updatedAt })
    .from(deploymentExternalCredentialT)
    .where(sql`${deploymentExternalCredentialT.sealedKey} IS NOT NULL`);

  let resealed = 0;
  const unreadable: string[] = [];
  for (const row of rows) {
    if (row.sealedKey === null || !ring.needsReseal(row.sealedKey)) {
      continue;
    }
    let key: string;
    try {
      key = ring.open(row.sealedKey, row.id);
    } catch {
      unreadable.push(row.id);
      continue;
    }
    const updated = await getDB()
      .update(deploymentExternalCredentialT)
      .set({ sealedKey: ring.seal(key, row.id), updatedAt: row.updatedAt })
      .where(sql`${deploymentExternalCredentialT.id} = ${row.id} AND ${deploymentExternalCredentialT.sealedKey} = ${row.sealedKey}`)
      .returning({ id: deploymentExternalCredentialT.id });
    resealed += updated.length;
  }
  return { resealed, unreadable };
}
