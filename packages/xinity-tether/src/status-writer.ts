import { aiNodeT, driverErrorCode, inArray, modelInstallationStateT, modelInstallationT, sql, TransactionRollbackError } from "common-db";
import { GROUP_RESTART_BUDGET, keyFingerprint } from "common-env";
import type { NodeRegistration, InstallationGroup, InstallationStatePayload, InterconnectPort } from "common-env";
import { getDB } from "./db";
import { rootLogger } from "./logger";

const log = rootLogger.child({ name: "status-writer" });

export type RegistrationOutcome = "written" | "identity_mismatch" | "address_in_use";

const UNIQUE_VIOLATION = "23505";

/**
 * The pin is enforced by the upsert itself rather than a read followed by a write, so two daemons
 * racing to claim one id cannot both pass the check. An unavailable node left on the host is retired
 * first because the live host:port index would reject the insert, and a refused claim rolls that back.
 * An available one is never retired, so the index refuses the claim instead.
 */
export async function writeRegistration(reg: NodeRegistration): Promise<RegistrationOutcome> {
  const { nodeId, host, port, protocolFingerprint: _fingerprint, signature: _signature, ...rest } = reg;
  // Written as null when absent, so a node that stops reporting it does not keep a stale figure.
  const hostMemoryGb = rest.hostMemoryGb ?? null;

  const outcome = await getDB().transaction(async (tx): Promise<RegistrationOutcome> => {
    await tx
      .update(aiNodeT)
      .set({ available: false, deletedAt: new Date() })
      .where(sql`${aiNodeT.host} = ${host} AND ${aiNodeT.port} = ${port} AND ${aiNodeT.deletedAt} IS NULL AND NOT ${aiNodeT.available} AND ${aiNodeT.id} <> ${nodeId}`);

    const written = await tx
      .insert(aiNodeT)
      .values({ id: nodeId, host, port, ...rest, hostMemoryGb, available: true })
      .onConflictDoUpdate({
        target: aiNodeT.id,
        set: { host, port, ...rest, hostMemoryGb, available: true, deletedAt: null },
        setWhere: sql`${aiNodeT.publicKey} IS NULL OR ${aiNodeT.publicKey} = ${rest.publicKey}`,
      })
      .returning({ id: aiNodeT.id });

    if (written.length === 0) {
      tx.rollback();
    }

    return "written";
  }).catch((err: unknown): RegistrationOutcome => {
    if (err instanceof TransactionRollbackError) {
      return "identity_mismatch";
    }
    if (driverErrorCode(err) === UNIQUE_VIOLATION) {
      return "address_in_use";
    }
    throw err;
  });

  if (outcome === "address_in_use") {
    log.error({ nodeId, host, port }, "Registration refused, another available node uses this host and port");
    return outcome;
  }

  if (outcome === "identity_mismatch") {
    const [pinned] = await getDB()
      .select({ publicKey: aiNodeT.publicKey })
      .from(aiNodeT)
      .where(sql`${aiNodeT.id} = ${nodeId}`);
    log.error(
      {
        nodeId,
        host,
        pinned: pinned?.publicKey ? keyFingerprint(pinned.publicKey) : null,
        presented: keyFingerprint(rest.publicKey),
      },
      "Registration refused, this node id is pinned to a different key",
    );
    return outcome;
  }

  log.debug({ nodeId, host, port }, "Node registration written");
  return outcome;
}

export async function readPinnedPublicKey(nodeId: string): Promise<string | null> {
  const [row] = await getDB()
    .select({ publicKey: aiNodeT.publicKey })
    .from(aiNodeT)
    .where(sql`${aiNodeT.id} = ${nodeId}`);
  return row?.publicKey ?? null;
}

export async function writeInterconnect(nodeId: string, interconnect: InterconnectPort[]): Promise<void> {
  await getDB()
    .update(aiNodeT)
    .set({ interconnect })
    .where(sql`${aiNodeT.id} = ${nodeId}`);
}

export async function partitionOwnedStates(
  nodeId: string,
  states: InstallationStatePayload[],
): Promise<{ owned: InstallationStatePayload[]; foreign: InstallationStatePayload[] }> {
  if (states.length === 0) {
    return { owned: [], foreign: [] };
  }

  const rows = await getDB()
    .select({ id: modelInstallationT.id, nodeId: modelInstallationT.nodeId })
    .from(modelInstallationT)
    .where(inArray(modelInstallationT.id, states.map((s) => s.installationId)));

  const owner = new Map(rows.map((r) => [r.id, r.nodeId]));
  const owned: InstallationStatePayload[] = [];
  const foreign: InstallationStatePayload[] = [];

  for (const state of states) {
    const actual = owner.get(state.installationId);
    if (actual === undefined) {
      // A deployment deleted mid-report is a normal race, so its installation is simply dropped.
      continue;
    }
    (actual === nodeId ? owned : foreign).push(state);
  }

  return { owned, foreign };
}

const FLUSH_INTERVAL_MS = 200;
const MAX_RETRY_DELAY_MS = 30_000;
const FOREIGN_KEY_VIOLATION = "23503";
const pendingStates = new Map<string, InstallationStatePayload>();
let flushTimer: Timer | null = null;
let flushing: Promise<void> | null = null;
let failedFlushes = 0;
const stageListeners = new Set<(states: InstallationStatePayload[]) => Promise<void>>();

export function onGroupStagesChanged(listener: (states: InstallationStatePayload[]) => Promise<void>): void {
  stageListeners.add(listener);
}

type StoredStage = { id: string; groupStage: string | null; groupGeneration: number | null };

export function stageChanges(batch: InstallationStatePayload[], stored: StoredStage[]): InstallationStatePayload[] {
  // Members only learn each other's stage and attempt, so a report that changes neither, such as download progress, tells them nothing new.
  return batch.filter((state) => {
    const before = stored.find(({ id }) => id === state.installationId);
    return (state.groupStage ?? null) !== (before?.groupStage ?? null) || (state.groupGeneration ?? null) !== (before?.groupGeneration ?? null);
  });
}

export function queueInstallationStates(states: InstallationStatePayload[]): void {
  for (const state of states) {
    pendingStates.set(state.installationId, state);
  }
  scheduleFlush();
}

// One flush at a time, so an older batch can never land after a newer one. A running flush schedules the next itself.
function scheduleFlush(): void {
  if (flushTimer !== null || flushing !== null || pendingStates.size === 0) {
    return;
  }
  const delayMs = Math.min(FLUSH_INTERVAL_MS * 2 ** failedFlushes, MAX_RETRY_DELAY_MS);
  flushTimer = setTimeout(async () => {
    flushTimer = null;
    flushing = flushPending();
    await flushing;
    flushing = null;
    scheduleFlush();
  }, delayMs);
}

async function flushPending(): Promise<void> {
  const batch = [...pendingStates.values()];
  pendingStates.clear();
  if (batch.length === 0) {
    return;
  }

  try {
    const changed = await writeStates(batch);
    failedFlushes = 0;
    await restartFailedGroups(batch).catch((err) => log.error({ err }, "Failed to restart a group after a member failed"));
    if (changed.length > 0) {
      // A listener rejecting inside this try would queue an already written batch for a retry.
      await Promise.allSettled([...stageListeners].map((listener) => listener(changed)));
    }
  } catch (err) {
    failedFlushes++;
    log.error({ err, count: batch.length }, "Batch state flush failed");
    for (const state of await withoutVanishedInstallations(batch, err)) {
      if (!pendingStates.has(state.installationId)) {
        pendingStates.set(state.installationId, state);
      }
    }
  }
}

async function writeStates(batch: InstallationStatePayload[]): Promise<InstallationStatePayload[]> {
  const stored = await getDB()
    .select({ id: modelInstallationStateT.id, groupStage: modelInstallationStateT.groupStage, groupGeneration: modelInstallationStateT.groupGeneration })
    .from(modelInstallationStateT)
    .where(inArray(modelInstallationStateT.id, batch.map((state) => state.installationId)));
  const values = batch.map((s) => ({
    id: s.installationId,
    lifecycleState: s.lifecycleState,
    progress: s.progress ?? null,
    statusMessage: s.statusMessage ?? null,
    errorMessage: s.errorMessage ?? null,
    failureLogs: s.failureLogs ?? null,
    groupStage: s.groupStage ?? null,
    groupGeneration: s.groupGeneration ?? null,
  }));

  await getDB()
    .insert(modelInstallationStateT)
    .values(values)
    .onConflictDoUpdate({
      target: modelInstallationStateT.id,
      set: {
        lifecycleState: sql`excluded.lifecycle_state`,
        progress: sql`excluded.progress`,
        statusMessage: sql`excluded.status_message`,
        errorMessage: sql`excluded.error_message`,
        failureLogs: sql`excluded.failure_logs`,
        groupStage: sql`excluded.group_stage`,
        groupGeneration: sql`excluded.group_generation`,
      },
    });
  return stageChanges(batch, stored);
}

// A state for an installation hard-deleted after it was queued fails the whole insert on every retry.
async function withoutVanishedInstallations(
  batch: InstallationStatePayload[],
  err: unknown,
): Promise<InstallationStatePayload[]> {
  if (driverErrorCode(err) !== FOREIGN_KEY_VIOLATION) {
    return batch;
  }
  const existing = await getDB()
    .select({ id: modelInstallationT.id })
    .from(modelInstallationT)
    .where(inArray(modelInstallationT.id, batch.map((s) => s.installationId)))
    .catch(() => null);
  if (existing === null) {
    return batch;
  }
  const existingIds = new Set(existing.map((row) => row.id));
  const vanished = batch.filter((s) => !existingIds.has(s.installationId)).map((s) => s.installationId);
  if (vanished.length > 0) {
    log.warn({ installationIds: vanished }, "Dropping states of installations that no longer exist");
  }
  return batch.filter((s) => existingIds.has(s.installationId));
}

// The running flush schedules a retry as it settles, so the timer is cleared only after waiting for it.
export async function flushAndStop(): Promise<void> {
  await flushing;
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  await flushPending();
}


export function generationAfter(group: InstallationGroup, failedGeneration: number): number | undefined {
  if (failedGeneration !== group.generation || group.generation > GROUP_RESTART_BUDGET) {
    return undefined;
  }
  return group.generation + 1;
}

async function restartFailedGroups(states: InstallationStatePayload[]): Promise<void> {
  for (const state of states) {
    if (state.groupStage !== "failed" || state.groupGeneration == null) {
      continue;
    }
    const [row] = await getDB().select({ group: modelInstallationT.group }).from(modelInstallationT)
      .where(sql`${modelInstallationT.id} = ${state.installationId}`);
    const next = row?.group && generationAfter(row.group, state.groupGeneration);
    if (!row?.group || next === undefined) {
      continue;
    }
    // Only while the group is still on the failed attempt, so members failing together restart it once.
    await getDB().update(modelInstallationT)
      .set({ group: sql`jsonb_set(${modelInstallationT.group}, '{generation}', to_jsonb(${next}::int))` })
      .where(sql`${modelInstallationT.group}->>'id' = ${row.group.id} AND (${modelInstallationT.group}->>'generation')::int = ${row.group.generation}`);
    log.info({ groupId: row.group.id, generation: next }, "Restarting a group after one of its members failed");
  }
}
