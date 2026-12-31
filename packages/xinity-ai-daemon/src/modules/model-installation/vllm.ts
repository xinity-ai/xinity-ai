import {
  catchError,
  defer,
  EMPTY,
  endWith,
  exhaustMap,
  filter,
  from,
  finalize,
  ignoreElements,
  mergeMap,
  type Observable,
  type Subscription,
  switchMap,
  take,
  takeWhile,
  tap,
  timer,
} from "rxjs";
import type { SyncInstallation } from "../db-sync";
import { config } from "../../config";
import {
  createDockerVllmOps,
  createSystemdVllmOps,
  SINGLE_NODE,
  type MemoryUse,
  type NodeGroup,
  type VllmInstanceConfig,
  type VllmOps,
} from "./vllm-ops";
import { rootLogger } from "../../logger";
import { getHardwareProfile, lastInterconnectCheck } from "../statekeeper";
import { cardCapacityGib, type HardwareProfile } from "../hardware-detect";
import { DOES_NOT_FIT_ON_NODE, chargedAgainstHostMemory, engineProfile, engineArgValue, sharesHostMemory, gpuId, maxNumSeqs, tensorParallelLayout, type DeploymentSettings, type DesiredGroup, type GpuInfo, type GroupStage, type GroupMemberHealth } from "common-env";
import { downloadModel, downloadSizeBytes, largestWeightFileBytes, type FileSource } from "./vllm-download";
import { devicesFor, readHostDevices, resolvePinnedCards, type GpuDevices } from "./gpu-devices";
import { isKnownModelType, type ModelSizingFields, type ModelType } from "common-env/model-catalog";
import { dropPageCache } from "./page-cache";
import { addressInUse, coupledPaths, linkedSubnets, memberGroupFrom } from "./coupling-network";
import { repositoriesOf, type ModelRepository } from "./model-repositories";
import { peerSourceFor, sharePeerFilesFor } from "./peer-share";
import { resolveInstallationEntry, type InstallationEntry } from "./catalog";
import { updateInstallationState, getLocalInstallationState, getLocalInstallationStates } from "./state";

const log = rootLogger.child({ name: "vllm" });

const HEALTHY = "vLLM server healthy";
const WAITS_FOR_GROUP = "Waiting for the other machines of its group";

const everyMemberAdmitted = (group: DesiredGroup) =>
  group.members.length === group.size
  && group.members.every((member) => (member.stage === "admitted" || member.stage === "running"));

const failedInItsAttempt = (group: DesiredGroup) =>
  group.members.some((member) => member.stage === "failed");

const behindItsGroup = (installation: SyncInstallation, reportedGeneration: number | null | undefined) =>
  // A member that never reported an attempt counts as on the current one.
  !!installation.group && (reportedGeneration ?? installation.group.generation) < installation.group.generation;

const GROUP_FAILED = "Stopped, another machine of its group failed";

const servesHttp = (installation: SyncInstallation) => !installation.group || installation.group.rank === 0;

const isUp = (installation: SyncInstallation, ops: VllmOps) =>
  servesHttp(installation)
    ? ops.checkHealth(installation.port)
    // A rank past 0 runs headless with no endpoint to poll, so it counts as up while its process lives.
    : ops.isAlive(installation.id);

const groupReport = (installation: SyncInstallation, stage: GroupStage) =>
  (installation.group ? { groupStage: stage, groupGeneration: installation.group.generation } : {});

const FATAL_LOG_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /Free memory on device.*is less than desired GPU memory utilization|Decrease GPU memory utilization/i, label: "GPU memory utilization too high" },
  { pattern: /torch\.(cuda\.)?OutOfMemoryError|(CUDA|HIP|XPU) out of memory|UR_RESULT_ERROR_OUT_OF_DEVICE_MEMORY/i, label: "GPU out of memory" },
  { pattern: /Bfloat16 is not supported|bfloat16.*not supported/i, label: "GPU does not support bfloat16" },
  { pattern: /(CUDA|HIP) error: invalid device ordinal/i, label: "Invalid GPU device index" },
  { pattern: /hipErrorNoBinaryForGpu|HIP error: invalid device function/i, label: "vLLM build has no kernels for this GPU" },
  { pattern: /NVIDIA driver on your system is too old|provided PTX was compiled with an unsupported toolchain|cuda capability.*not compatible/i, label: "CUDA/driver version mismatch" },
  { pattern: /RuntimeError:.*(CUDA|HIP) error|(UR|ZE)_RESULT_ERROR_/i, label: "GPU runtime error" },
  { pattern: /could not select device driver|unknown or invalid runtime name: nvidia|Found no NVIDIA driver/i, label: "NVIDIA container runtime missing" },
  { pattern: /No HIP GPUs are available/i, label: "No GPU visible to vLLM" },
  { pattern: /ncclSystemError|ncclInternalError|NCCL error/i, label: "NCCL communication error" },
  { pattern: /address already in use|Address already in use/i, label: "Port already in use" },
  { pattern: /Model architectures \[.*\] are not supported/i, label: "Unsupported model architecture" },
  { pattern: /No available memory for the cache blocks/i, label: "No GPU memory left for the KV cache" },
  { pattern: /the model's max seq[ _]len/i, label: "KV cache too small for one full-context request" },
  { pattern: /max_model_len.*is too large/i, label: "Configured context length too large" },
  { pattern: /Access to model.*is restricted|gated repo|Cannot access gated repo|You must have access to it and be authenticated/i, label: "HuggingFace authentication required" },
  { pattern: /OSError:.*does not appear to have a file named|repository.*not found|does not exist on the Hub/i, label: "Model files missing or not found" },
  { pattern: /PermissionError:.*triton|triton.*PermissionError/i, label: "Triton cache permission error" },
  { pattern: /PermissionError|Permission denied/i, label: "Permission error" },
  { pattern: /error while loading shared libraries/i, label: "Missing shared library" },
  { pattern: /Aborted due to the lack of CPU swap space/i, label: "Insufficient CPU swap space" },
  { pattern: /Engine core initialization failed|EngineCore failed to start/i, label: "Engine initialization failed" },
];

export function matchFatalPattern(logs: string): string | null {
  for (const { pattern, label } of FATAL_LOG_PATTERNS) {
    if (pattern.test(logs)) {
      return label;
    }
  }
  return null;
}

async function captureLogsAndMatch(id: string, ops: VllmOps): Promise<{ logs: string; fatalMatch: string | null }> {
  const logs = await ops.getLogs(id).catch(() => "");
  return { logs, fatalMatch: matchFatalPattern(logs) };
}

function errorWithPreCapturedLogs(message: string, logs: string): Error {
  return Object.assign(new Error(message), { preCapturedLogs: logs });
}

function resolveDefaultOps(): VllmOps {
  return config.vllm.backend === "docker"
    ? createDockerVllmOps()
    : createSystemdVllmOps();
}

// ---------------------------------------------------------------------------
// Per-installation pipelines
// ---------------------------------------------------------------------------

async function warmupChatModel(port: number, model: string): Promise<void> {
  try {
    await fetch(`http://localhost:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "warmup" }], max_tokens: 1 }),
    });
    log.info({ model }, "vLLM warmup completed");
  } catch { /* best-effort */ }
}

const VLLM_TYPE_LAUNCH: Record<ModelType, { args: string[]; chatWarmup: boolean }> = {
  chat: { args: [], chatWarmup: true },
  embedding: { args: ["--runner", "pooling"], chatWarmup: false },
  rerank: { args: ["--runner", "pooling"], chatWarmup: false },
  transcription: { args: [], chatWarmup: false },
  image: { args: ["--omni"], chatWarmup: false },
};

// The catalog defaults an absent type to chat.
const typeLaunch = (modelType: string | undefined) => VLLM_TYPE_LAUNCH[isKnownModelType(modelType) ? modelType : "chat"];

const lifetimeRestartsWhenLastHealthy = new Map<string, number>();

async function rememberHealthy(installationId: string, ops: VllmOps): Promise<void> {
  lifetimeRestartsWhenLastHealthy.set(installationId, await ops.getRestartCount(installationId));
}

async function restartsSinceHealthy(installationId: string, ops: VllmOps): Promise<number> {
  return await ops.getRestartCount(installationId) - (lifetimeRestartsWhenLastHealthy.get(installationId) ?? 0);
}

async function markInstallationReady(installation: SyncInstallation, ops: VllmOps, providerModel: string, modelType?: string): Promise<void> {
  await rememberHealthy(installation.id, ops);
  if (servesHttp(installation) && typeLaunch(modelType).chatWarmup) {
    await warmupChatModel(installation.port, providerModel);
  }
  await updateInstallationState(installation.id, "ready", { statusMessage: HEALTHY, ...groupReport(installation, "running") });
  admittedGb.delete(installation.id);
}

function throttledDownloadProgress(installationId: string, intervalMs: number): (progress: number) => Promise<void> {
  let lastProgressAt = 0;
  return async (progress) => {
    const now = Date.now();
    if (now - lastProgressAt >= intervalMs) {
      lastProgressAt = now;
      await updateInstallationState(installationId, "downloading", { progress });
    }
  };
}

function pollUntilHealthy$(
  installation: SyncInstallation,
  ops: VllmOps,
  providerModel: string,
  modelType?: string,
): Observable<void> {
  const deadline = Date.now() + config.vllm.healthTimeoutMs();

  return timer(config.vllm.healthPollIntervalMs(), config.vllm.healthPollIntervalMs()).pipe(
    mergeMap(async () => {
      const alive = await ops.isAlive(installation.id);
      const restartCount = await ops.getRestartCount(installation.id);
      const hasCrashed = !alive || restartCount > 0;

      if (hasCrashed && await ops.wasOomKilled(installation.id)) {
        throw new Error(`Stopped while loading, ${OVER_HOST_BUDGET}`);
      }
      if (!alive) {
        throw new Error(`Container for ${installation.specifier} (${installation.id}) died before becoming healthy`);
      }

      if (restartCount > 0) {
        const { logs, fatalMatch } = await captureLogsAndMatch(installation.id, ops);
        if (restartCount >= config.vllm.maxRestartCount()) {
          throw errorWithPreCapturedLogs(
            `Container crash-looping (${restartCount} restarts, ${fatalMatch ?? "unknown reason"}): ${installation.specifier}`,
            logs,
          );
        }
        if (fatalMatch) {
          throw errorWithPreCapturedLogs(
            `Fatal error detected (${fatalMatch}): ${installation.specifier}`,
            logs,
          );
        }
      }

      return isUp(installation, ops);
    }),
    tap((healthy) => {
      if (!healthy && Date.now() > deadline) {
        throw new Error(`Health check timed out after ${config.vllm.healthTimeoutMs()}ms for ${installation.specifier} (${installation.id})`);
      }
    }),
    filter((healthy): healthy is true => healthy),
    take(1),
    switchMap(() => from(markInstallationReady(installation, ops, providerModel, modelType))),
    ignoreElements(),
    endWith(void 0 as void),
  );
}

// Loading can take many minutes, and a sync that waited for it would hold every other installation
// on the node, the other members of its group included.
const healthWatches = new Map<string, Subscription>();

function watchUntilHealthy(installation: SyncInstallation, ops: VllmOps, providerModel: string, modelType?: string): void {
  startWatching(installation.id, pollUntilHealthy$(installation, ops, providerModel, modelType).pipe(
    catchError((err) => failInstallation(err, installation, ops, true)),
  ));
}

function watchUntilRecovered(installation: SyncInstallation, ops: VllmOps): void {
  const isRecovering = () => getLocalInstallationState(installation.id)?.lifecycleState === "installing";
  startWatching(installation.id, timer(config.vllm.healthPollIntervalMs(), config.vllm.healthPollIntervalMs()).pipe(
    exhaustMap(() => reconcileOne(installation, getLocalInstallationState(installation.id), ops)),
    takeWhile(isRecovering),
    catchError((err) => {
      log.warn({ err, model: installation.specifier, installationId: installation.id }, "Could not follow a restarting vLLM instance, the next sync checks it again");
      return EMPTY;
    }),
  ));
}

function startWatching(installationId: string, progress$: Observable<void>): void {
  stopWatching(installationId);
  const watch: Subscription = progress$.pipe(
    finalize(() => {
      if (healthWatches.get(installationId) === watch) {
        healthWatches.delete(installationId);
      }
    }),
  ).subscribe();
  healthWatches.set(installationId, watch);
}

function stopWatching(installationId: string): void {
  healthWatches.get(installationId)?.unsubscribe();
  healthWatches.delete(installationId);
}

// vLLM sizes --kv-cache-memory-bytes per card, so an installation split across cards passes each
// card's share, and sizes utilization against one card's weights and cache.
export function perCardSizing(
  installation: Pick<SyncInstallation, "specifier" | "estCapacity" | "kvCacheCapacity">,
  sizing: ModelSizingFields | undefined,
  cards: number,
): CardShare {
  // estCapacity is the VRAM occupied, which includes every card's copy of a replicated kv head, so
  // weights come from the catalog. Only a legacy entry lacks sizing, and it is never split.
  const weightGb = sizing
    ? sizing.weightGb - (sizing.hostWeightGb ?? 0)
    : installation.estCapacity - installation.kvCacheCapacity;
  if (cards <= 1) {
    return { weightGb, kvCacheGb: installation.kvCacheCapacity };
  }
  const layout = tensorParallelLayout({ ...sizing, weightGb }, { tensorParallelSize: cards, kvCacheGb: installation.kvCacheCapacity });
  if (!layout) {
    throw new Error(`${installation.specifier} cannot run tensor parallel across ${cards} cards`);
  }
  return { weightGb: layout.perCardWeightGb, kvCacheGb: layout.perCardKvCacheGb };
}

type StartOutcome =
  | { started: true; modelType: string | undefined; providerModel: string }
  | { started: false; waiting: string; groupStage?: GroupStage; groupGeneration?: number };

export async function downloadRepositories(
  repositories: readonly ModelRepository[],
  onProgress: (progress: number) => Promise<void>,
  source?: FileSource,
): Promise<void> {
  const sizes = await Promise.all(repositories.map(({ repository, revision, downloadFilter }) => downloadSizeBytes(repository, downloadFilter, revision)));
  const totalBytes = sizes.reduce((total, size) => total + size, 0);
  const keep = repositories.map(({ repository }) => repository);
  let finishedBytes = 0;
  for (const [index, { repository, revision, downloadFilter }] of repositories.entries()) {
    const size = sizes[index]!;
    const onRepositoryProgress = (progress: number) => onProgress(totalBytes === 0 ? 1 : (finishedBytes + progress * size) / totalBytes);
    await downloadModel(repository, onRepositoryProgress, downloadFilter, { source, revision, keep });
    finishedBytes += size;
  }
}

const downloaded = new Map<string, string>();

async function ensureDownloaded(installation: SyncInstallation, entry: InstallationEntry): Promise<void> {
  const repositories = repositoriesOf(entry);
  const pins = repositories.map(({ repository, revision }) => `${repository}@${revision ?? "main"}`).join(" ");
  if (downloaded.get(installation.id) === pins) {
    return;
  }
  const source = peerSourceFor(installation.group);
  await updateInstallationState(installation.id, "downloading", {
    statusMessage: source ? `Copying from ${source.name}` : "Downloading model",
    progress: 0,
    ...groupReport(installation, "preparing"),
  });
  await downloadRepositories(repositories, throttledDownloadProgress(installation.id, 5000), source);
  downloaded.set(installation.id, pins);
}

async function admitOnNode(
  installation: SyncInstallation,
  entry: InstallationEntry,
  charge: (NodeCharge & { cards: number }) | undefined,
  profile: HardwareProfile,
  running: SyncInstallation[],
): Promise<string | undefined> {
  if (installation.group && !admittedGb.has(installation.id)) {
    for (const { address } of installation.group.addresses) {
      if (await addressInUse(address)) {
        throw new Error(`Coupling address ${address} is already in use on its network`);
      }
    }
  }
  await dropPageCache();
  if (!charge) {
    return undefined;
  }
  // Admission reserves what the scheduler charged for loading, so a member it placed is never refused here for it.
  const loadingGb = engineProfile().hostLoadingPerLargestFile * (entry.sizing?.largestFileGb ?? 0);
  const sharedHostMemory = sharesHostMemory(profile.gpus);
  return admit(installation.id, {
    neededGb: chargedAgainstHostMemory({ gpuGb: charge.gpuGbPerCard * charge.cards, hostGb: charge.hostGb }, sharedHostMemory) + loadingGb,
    chargedElsewhereGb: running.reduce((total, other) => total + chargedAgainstHostMemory({ gpuGb: other.estCapacity, hostGb: other.hostCapacity ?? 0 }, sharedHostMemory), 0),
    usableGb: profile.hostMemoryGb,
  });
}

async function downloadAndStart(installation: SyncInstallation, running: SyncInstallation[], ops: VllmOps): Promise<StartOutcome> {
  const entry = await resolveInstallationEntry(installation.specifier, "vllm");
  if (!entry) {
    throw new Error(`No vllm catalog entry for installation ${installation.id}`);
  }
  const providerModel = entry.engineSpecifier;
  const profile = await getHardwareProfile();
  const pinnedCards = resolvePinnedCards(profile.gpus, installation.gpuIds);
  const devices = devicesFor(pinnedCards, profile.gpus, await readHostDevices());
  const perCard = perCardSizing(installation, entry.sizing, devices.tensorParallelSize * (installation.group?.size ?? 1));

  await ensureDownloaded(installation, entry);

  const charge = footprintCharge(installation, entry.sizing, devices.tensorParallelSize);
  const waiting = await admitOnNode(installation, entry, charge && { ...charge, cards: devices.tensorParallelSize }, profile, running);
  if (waiting) {
    return { started: false, waiting, ...groupReport(installation, "preparing") };
  }
  if (installation.group && !everyMemberAdmitted(installation.group)) {
    return { started: false, waiting: WAITS_FOR_GROUP, ...groupReport(installation, "admitted") };
  }
  downloaded.delete(installation.id);
  lifetimeRestartsWhenLastHealthy.delete(installation.id);

  await updateInstallationState(installation.id, "installing", { statusMessage: "Starting vLLM service" });
  await ops.start(installation.id, launchConfig({
    model: {
      vllmProviderName: providerModel,
      revision: entry.revision,
      modelType: entry.type,
      trustRemoteCode: entry.tags.includes("custom_code"),
      hasToolsTag: entry.tags.includes("tools"),
      args: entry.args,
    },
    port: installation.port,
    share: perCard,
    charge,
    maxNumSeqs: installation.hostCapacity === null
      ? entry.sizing && maxNumSeqs({ sizing: entry.sizing, engineArgs: entry.args }, profile.gpus, installation.kvCacheCapacity)
      : installation.maxNumSeqs ?? undefined,
    loadingGb: await loadingAllowanceGb(repositoriesOf(entry)),
    profile,
    devices,
    group: installation.group ? memberGroupFrom(installation.group, await coupledPaths()) : SINGLE_NODE,
    settings: installation.settings,
    gpuIds: installation.gpuIds,
  }));

  return { started: true, modelType: entry.type, providerModel };
}

export type NodeCharge = { gpuGbPerCard: number; hostGb: number };

// A row of the deprecated format is charged no host part, which a limit would turn into a kill.
function footprintCharge(
  installation: Pick<SyncInstallation, "estCapacity" | "hostCapacity">,
  sizing: ModelSizingFields | undefined,
  cards: number,
): NodeCharge | undefined {
  if (!sizing || installation.hostCapacity === null) {
    return undefined;
  }
  return { gpuGbPerCard: installation.estCapacity / cards, hostGb: installation.hostCapacity };
}

const HOST_LIMIT_MARGIN = 1.1;
const HOST_LIMIT_MIN_BYTES = 2 ** 30;

export async function loadingAllowanceGb(repositories: readonly ModelRepository[], engineVersion?: string): Promise<number> {
  const largest = await Promise.all(repositories.map(({ repository, revision }) => largestWeightFileBytes(repository, revision)));
  return engineProfile(engineVersion).hostLoadingPerLargestFile * Math.max(...largest) / 1e9;
}

// A running container keeps the limit it started with, so the loading allowance stays in it after loading.
export function hostMemoryLimitBytes(hostGb: number, loadingGb: number): number {
  return Math.max(Math.ceil((hostGb * HOST_LIMIT_MARGIN + loadingGb) * 1e9), HOST_LIMIT_MIN_BYTES);
}

export type CardShare = { weightGb: number; kvCacheGb: number };

export type LaunchPlan = {
  model: { vllmProviderName: string; revision?: string; modelType: string | undefined; trustRemoteCode: boolean; hasToolsTag: boolean; args: readonly string[] };
  port: number;
  share: CardShare;
  charge: NodeCharge | undefined;
  maxNumSeqs: number | undefined;
  loadingGb: number;
  profile: HardwareProfile;
  devices: GpuDevices;
  group: NodeGroup;
  settings?: DeploymentSettings | null;
  gpuIds?: string[];
  gpuMemoryUtilization?: number;
};

export function launchConfig(plan: LaunchPlan): VllmInstanceConfig {
  const { model, share, charge } = plan;
  return {
    model: model.vllmProviderName,
    revision: model.revision,
    port: plan.port,
    kvCacheBytes: `${share.kvCacheGb}g`,
    trustRemoteCode: model.trustRemoteCode,
    gpuMemoryUtilization: plan.gpuMemoryUtilization ?? computeGpuUtilization({
      specifier: model.vllmProviderName,
      gpuGb: charge?.gpuGbPerCard ?? fittedGpuGb(share.weightGb, share.kvCacheGb),
      gpuIds: plan.gpuIds,
    }, plan.profile),
    extraArgs: buildVllmExtraArgs(model.modelType, model.hasToolsTag, model.args, plan.maxNumSeqs),
    settings: plan.settings,
    devices: plan.devices,
    group: plan.group,
    hostMemoryLimitBytes: charge && hostMemoryLimitBytes(charge.hostGb, plan.loadingGb),
  };
}

async function availableMemoryGb(): Promise<number> {
  const meminfo = await Bun.file("/proc/meminfo").text();
  const kib = Number(/^MemAvailable:\s+(\d+) kB$/m.exec(meminfo)?.[1] ?? 0);
  return (kib * 1024) / 1e9;
}

// An installation still loading has not taken its memory yet, so it holds what it was admitted for
// until it is ready.
const admittedGb = new Map<string, number>();

function abandonStart(installationId: string): void {
  admittedGb.delete(installationId);
  downloaded.delete(installationId);
}

function forgetUndesired(desiredIds: ReadonlySet<string>): void {
  for (const id of new Set([...healthWatches.keys(), ...admittedGb.keys(), ...downloaded.keys(), ...lifetimeRestartsWhenLastHealthy.keys()])) {
    if (!desiredIds.has(id)) {
      stopWatching(id);
      abandonStart(id);
      lifetimeRestartsWhenLastHealthy.delete(id);
    }
  }
}

type AdmissionRequest = { neededGb: number; chargedElsewhereGb: number; usableGb: number | undefined };

// One check at a time, or two starts read the same free memory and both pass.
let admissionTurn: Promise<unknown> = Promise.resolve();

// vLLM checks each card against its window itself. Host memory nothing else checks.
function admit(installationId: string, request: AdmissionRequest): Promise<string | undefined> {
  const turn = admissionTurn.then(async () => {
    if (admittedGb.has(installationId)) {
      return undefined;
    }
    const { neededGb, chargedElsewhereGb, usableGb } = request;
    if (usableGb !== undefined && neededGb > usableGb - chargedElsewhereGb) {
      throw new Error(`${DOES_NOT_FIT_ON_NODE}: needs ${neededGb.toFixed(1)} GB, at most ${Math.max(0, usableGb - chargedElsewhereGb).toFixed(1)} GB can be free`);
    }
    const availableGb = await availableMemoryGb() - [...admittedGb.values()].reduce((total, gb) => total + gb, 0);
    if (availableGb < neededGb) {
      return `Waiting for memory: needs ${neededGb.toFixed(1)} GB, ${Math.max(0, availableGb).toFixed(1)} GB free`;
    }
    admittedGb.set(installationId, neededGb);
    return undefined;
  });
  admissionTurn = turn.catch(() => undefined);
  return turn;
}

export function buildVllmExtraArgs(
  modelType: string | undefined,
  hasToolsTag: boolean,
  args: readonly string[],
  maxNumSeqs?: number,
): string[] {
  const capConcurrency = maxNumSeqs !== undefined && engineArgValue(args, "--max-num-seqs") === undefined;
  return [
    ...typeLaunch(modelType).args,
    ...(hasToolsTag ? ["--enable-auto-tool-choice"] : []),
    ...(capConcurrency ? ["--max-num-seqs", String(maxNumSeqs)] : []),
    ...args,
  ];
}

// CUDA context, activations and CUDA graphs cost a fixed amount plus a share of the weights,
// not a share of weights plus cache. Fitted to measured loads, see the test that asserts it.
const OVERHEAD_BASE_GIB = 3.5;
const OVERHEAD_WEIGHT_FRACTION = 0.15;
const GB_PER_GIB = 1.073741824;

export function fittedGpuGb(weightGb: number, kvCacheGb: number): number {
  return weightGb * (1 + OVERHEAD_WEIGHT_FRACTION) + kvCacheGb + OVERHEAD_BASE_GIB * GB_PER_GIB;
}

/** Hard cap on vLLM's --gpu-memory-utilization so the driver never claims the whole device. */
const MAX_GPU_UTILIZATION = 0.90;

// An unpinned installation runs on the first card.
function pinnedCardIndices(gpus: readonly GpuInfo[], cardIds: readonly string[]): number[] {
  const indices = gpus.flatMap((gpu, index) => {
    const id = gpuId(gpu);
    return id !== undefined && cardIds.includes(id) ? [index] : [];
  });
  return indices.length > 0 ? indices : [0];
}

export function computeGpuUtilization(
  installation: { specifier: string; gpuGb: number; gpuIds?: string[] },
  profile: Pick<HardwareProfile, "gpus" | "gpuCount" | "systemRamMb" | "detectedCapacityGb" | "physicalCapacityGb">,
): number | undefined {
  if (profile.gpuCount === 0 || profile.physicalCapacityGb === 0) {
    return undefined;
  }

  const neededGib = installation.gpuGb / GB_PER_GIB;
  const cardGib = cardCapacityGib(profile, pinnedCardIndices(profile.gpus, installation.gpuIds ?? []));
  const headroomCap = profile.detectedCapacityGb / profile.physicalCapacityGb;
  const utilization = Math.min(
    neededGib / cardGib,
    headroomCap,
    MAX_GPU_UTILIZATION,
  );

  log.info(
    {
      model: installation.specifier,
      gpuMemoryUtilization: utilization.toFixed(3),
      neededGib,
      cardCapacityGib: cardGib,
      detectedCapacityGb: profile.detectedCapacityGb,
    },
    "Calculated GPU memory utilization",
  );
  return utilization;
}

// ---------------------------------------------------------------------------
// Reconciliation
// ---------------------------------------------------------------------------

async function eachAtMost<T>(items: T[], concurrency: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      await work(item);
    }
  }));
}

async function reconcileStaleStates(installations: SyncInstallation[], activeSet: Set<string>, ops: VllmOps): Promise<void> {
  const activeAndDesired = installations.filter((i) => activeSet.has(i.id) && !healthWatches.has(i.id));
  const stateMap = getLocalInstallationStates(activeAndDesired.map((i) => i.id));
  const needsReconciliation = activeAndDesired.filter((i) => stateMap.get(i.id)?.lifecycleState !== "ready");
  if (needsReconciliation.length === 0) {
    return;
  }

  log.info(
    { instances: needsReconciliation.map((i) => `${i.specifier} (${i.id})`) },
    "vLLM reconciling stale state for running instances",
  );
  await eachAtMost(needsReconciliation, 4, (installation) => reconcileOne(installation, stateMap.get(installation.id), ops));
}

const OVER_HOST_BUDGET = "over its host memory budget";

const HOST_USE_WARNING_SHARE = 0.9;
const HOST_USE_WARNING_PREFIX = "Using";

export function hostUseMessage(use: MemoryUse | undefined): string | undefined {
  if (!use?.limitBytes || use.usedBytes < HOST_USE_WARNING_SHARE * use.limitBytes) {
    return undefined;
  }
  return `${HOST_USE_WARNING_PREFIX} ${(use.usedBytes / 1e9).toFixed(1)} of its ${(use.limitBytes / 1e9).toFixed(1)} GB host memory budget`;
}

async function reportHostUse(installation: SyncInstallation, statusMessage: string | null, ops: VllmOps): Promise<void> {
  const warning = hostUseMessage(await ops.memoryUse(installation.id));
  const warned = statusMessage?.startsWith(HOST_USE_WARNING_PREFIX) ?? false;
  if (warning && warning !== statusMessage) {
    await updateInstallationState(installation.id, "ready", { statusMessage: warning });
    log.warn({ model: installation.specifier, installationId: installation.id, warning }, "vLLM close to its host memory budget");
  } else if (!warning && warned) {
    await updateInstallationState(installation.id, "ready", { statusMessage: HEALTHY });
  }
}

const readyAmong = (installations: SyncInstallation[], activeSet: Set<string>) =>
  installations.filter(({ id }) => activeSet.has(id) && getLocalInstallationState(id)?.lifecycleState === "ready");

async function reportHostUses(installations: SyncInstallation[], activeSet: Set<string>, ops: VllmOps): Promise<void> {
  await eachAtMost(readyAmong(installations, activeSet), 4, (installation) =>
    reportHostUse(installation, getLocalInstallationState(installation.id)?.statusMessage ?? null, ops));
}

async function withdrawCrashedInstallations(installations: SyncInstallation[], activeSet: Set<string>, ops: VllmOps): Promise<void> {
  await eachAtMost(readyAmong(installations, activeSet), 4, async (installation) => {
    const hasCrashed = await restartsSinceHealthy(installation.id, ops) > 0;
    if (!hasCrashed) {
      return;
    }
    if (await isUp(installation, ops)) {
      await rememberHealthy(installation.id, ops);
      return;
    }
    await updateInstallationState(installation.id, "installing", { statusMessage: "Restarting after a crash" });
    log.warn({ model: installation.specifier, installationId: installation.id }, "vLLM crashed while ready, withdrawn until it is healthy again");
    watchUntilRecovered(installation, ops);
  });
}

async function reconcileOne(
  installation: SyncInstallation,
  currentState: { lifecycleState: string } | undefined,
  ops: VllmOps,
): Promise<void> {
  const healthy = await isUp(installation, ops);
  if (healthy) {
    await rememberHealthy(installation.id, ops);
    await updateInstallationState(installation.id, "ready", { statusMessage: "vLLM server healthy (reconciled)", ...groupReport(installation, "running") });
    log.info({ model: installation.specifier, installationId: installation.id }, "vLLM reconciled to ready");
    return;
  }

  const alive = await ops.isAlive(installation.id);

  if (alive) {
    const restartCount = await restartsSinceHealthy(installation.id, ops);
    if (restartCount >= config.vllm.maxRestartCount()) {
      const { logs, fatalMatch } = await captureLogsAndMatch(installation.id, ops);
      const cause = await ops.wasOomKilled(installation.id) ? OVER_HOST_BUDGET : fatalMatch;
      await updateInstallationState(installation.id, "failed", {
        errorMessage: `Container crash-looping (${restartCount} restarts${cause ? `, ${cause}` : ""})`,
        statusMessage: "Container crash-looping",
        failureLogs: logs || null,
        ...groupReport(installation, "failed"),
      });
      await ops.stop(installation.id).catch(() => {});
      log.warn({ model: installation.specifier, installationId: installation.id, restartCount }, "vLLM reconciled to failed (crash-loop)");
    } else if (currentState?.lifecycleState === "failed") {
      await updateInstallationState(installation.id, "installing", {
        statusMessage: "Container still running, awaiting health",
        errorMessage: null,
        failureLogs: null,
      });
      log.info({ model: installation.specifier, installationId: installation.id }, "vLLM reconciled to installing (alive, not yet healthy)");
    }
  } else {
    await reportExited(installation, ops);
    log.warn({ model: installation.specifier, installationId: installation.id }, "vLLM reconciled to failed (container dead)");
  }
}

async function reportExited(installation: SyncInstallation, ops: VllmOps): Promise<void> {
  const logs = await ops.getLogs(installation.id).catch(() => "");
  const overBudget = await ops.wasOomKilled(installation.id);
  await updateInstallationState(installation.id, "failed", {
    errorMessage: overBudget ? `Stopped, ${OVER_HOST_BUDGET}` : "Container exited unexpectedly",
    statusMessage: "Container not running",
    failureLogs: logs || null,
    ...groupReport(installation, "failed"),
  });
}

const exitedWhileRunning = (installation: SyncInstallation) =>
  // A member never restarts on its own. When its group still counts it as running but nothing runs here, it has exited.
  !!installation.group
  && installation.group.members.some((member) => member.rank === installation.group!.rank && member.stage === "running");

// ---------------------------------------------------------------------------
// Sync entry point
// ---------------------------------------------------------------------------

let syncedMembers: SyncInstallation[] = [];

export function groupMembersHealth(): GroupMemberHealth[] {
  return syncedMembers.map(({ id, specifier, group }) => {
    const { members: _members, ...rest } = group!;
    const state = getLocalInstallationState(id);
    return { specifier, group: rest, stage: state?.groupStage ?? null, stageGeneration: state?.groupGeneration ?? null };
  });
}

export function syncVllmInstallations$(
  installations: Array<SyncInstallation>,
  ops: VllmOps = resolveDefaultOps(),
): Observable<void> {
  return defer(() => from(syncVllmInstallations(installations, ops)));
}

async function syncVllmInstallations(installations: SyncInstallation[], ops: VllmOps): Promise<void> {
  syncedMembers = installations.filter((installation) => installation.group);
  void sharePeerFilesFor(installations).catch((err) => log.warn({ err }, "Could not update the model files shared with group members"));
  await ops.ensureSetup();
  const activeIds = await ops.listRunning();

  const desiredIds = new Set(installations.map((i) => i.id));
  forgetUndesired(desiredIds);
  const states = getLocalInstallationStates(activeIds);
  const leaving = new Set(installations
    .filter((i) => activeIds.includes(i.id) && !!i.group && (failedInItsAttempt(i.group) || behindItsGroup(i, states.get(i.id)?.groupGeneration)))
    .map((i) => i.id));
  const linked = linkedSubnets(lastInterconnectCheck());
  const uncoupled = installations.flatMap((i) => {
    const lost = activeIds.includes(i.id) && !leaving.has(i.id) ? i.group?.addresses.find(({ subnet }) => !linked.has(subnet)) : undefined;
    return lost ? [{ installation: i, subnet: lost.subnet }] : [];
  });
  const uncoupledIds = new Set(uncoupled.map(({ installation }) => installation.id));
  const activeSet = new Set(activeIds.filter((id) => !leaving.has(id) && !uncoupledIds.has(id)));
  const stale = activeIds.filter((id) => !desiredIds.has(id));
  const candidates = installations.filter((i) => !activeSet.has(i.id) && !uncoupledIds.has(i.id));

  if (stale.length) {
    log.info({ ids: stale }, "vLLM removing stale instances");
  }
  if (leaving.size) {
    log.info({ ids: [...leaving] }, "vLLM stopping members whose group failed or restarted");
  }
  if (candidates.length) {
    log.info({ instances: candidates.map((i) => `${i.specifier} (${i.id})`) }, "vLLM adding instances");
  }

  await withdrawCrashedInstallations(installations, activeSet, ops);
  await reconcileStaleStates(installations, activeSet, ops);
  await reportHostUses(installations, activeSet, ops);
  for (const id of [...stale, ...leaving]) {
    stopWatching(id);
    await ops.stop(id);
    log.info({ id }, "vLLM stopped instance");
  }
  // vLLM would only notice a pulled cable once its collectives time out, minutes later.
  for (const { installation, subnet } of uncoupled) {
    stopWatching(installation.id);
    await ops.stop(installation.id);
    const lostCoupling = `Lost the coupling on ${subnet}`;
    await updateInstallationState(installation.id, "failed", { errorMessage: lostCoupling, statusMessage: lostCoupling, ...groupReport(installation, "failed") });
    log.warn({ model: installation.specifier, installationId: installation.id, subnet }, "vLLM member lost its coupling, failing it");
  }
  await startNewInstallations(candidates, installations.filter((i) => activeSet.has(i.id)), ops);
}

async function startNewInstallations(candidates: SyncInstallation[], running: SyncInstallation[], ops: VllmOps): Promise<void> {
  const stateMap = getLocalInstallationStates(candidates.map((i) => i.id));
  const failedIds = new Set(candidates
    .filter((i) => stateMap.get(i.id)?.lifecycleState === "failed" && !behindItsGroup(i, stateMap.get(i.id)?.groupGeneration))
    .map((i) => i.id));
  const groupFailed = candidates.filter((i) => !failedIds.has(i.id) && i.group && failedInItsAttempt(i.group));
  const exited = candidates.filter((i) => !failedIds.has(i.id) && !groupFailed.includes(i) && exitedWhileRunning(i));
  const toAdd = candidates.filter((i) => !failedIds.has(i.id) && !groupFailed.includes(i) && !exited.includes(i));

  if (failedIds.size > 0) {
    log.info({ ids: [...failedIds] }, "Skipping failed installations (re-deploy to retry)");
  }

  await Promise.all(groupFailed.map((installation) => {
    abandonStart(installation.id);
    log.warn({ model: installation.specifier, installationId: installation.id, generation: installation.group!.generation }, "vLLM member failed with its group");
    return updateInstallationState(installation.id, "failed", { errorMessage: GROUP_FAILED, statusMessage: GROUP_FAILED, ...groupReport(installation, "failed") });
  }));
  await Promise.all(exited.map(async (installation) => {
    await reportExited(installation, ops);
    await ops.stop(installation.id).catch(() => {});
    log.warn({ model: installation.specifier, installationId: installation.id }, "vLLM member exited, failing it");
  }));
  await Promise.all(toAdd.map(async (installation) => {
    try {
      const outcome = await downloadAndStart(installation, running, ops);
      if (outcome.started) {
        watchUntilHealthy(installation, ops, outcome.providerModel, outcome.modelType);
      } else {
        await updateInstallationState(installation.id, "installing", { statusMessage: outcome.waiting, groupStage: outcome.groupStage, groupGeneration: outcome.groupGeneration });
      }
    } catch (err) {
      await failInstallation(err, installation, ops, false);
    }
  }));
}

async function failInstallation(err: unknown, installation: SyncInstallation, ops: VllmOps, containerStarted: boolean): Promise<void> {
  log.error({ err, model: installation.specifier, installationId: installation.id }, "vLLM failed to start");
  abandonStart(installation.id);

  const preCapturedLogs = (err as { preCapturedLogs?: string })?.preCapturedLogs;
  await (async () => {
    const logs = preCapturedLogs || (containerStarted ? await ops.getLogs(installation.id).catch(() => "") : "");
    const fatalMatch = logs ? matchFatalPattern(logs) : null;
    await updateInstallationState(installation.id, "failed", {
      errorMessage: fatalMatch ?? String((err as Error)?.message ?? err),
      statusMessage: "Failed to start",
      failureLogs: logs || null,
      ...groupReport(installation, "failed"),
    });
    if (containerStarted) {
      await ops.stop(installation.id).catch(() => {});
    }
  })().catch(() => {});
}
