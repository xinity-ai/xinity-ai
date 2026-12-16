/**
 * Pure resolution core shared by the run-model and print-vllm-command scripts.
 *
 * Turns a model-file entry plus a target machine's hardware profile into the
 * facts needed to build a vLLM command and to decide whether the model may run
 * here at all. Imports only common-env/model-catalog so it stays free of the daemon's
 * runtime/db dependencies and is cheap to unit-test.
 */
import {
  blockedVersionRules,
  checkNodeCompatibility,
  requiredFeaturesForEngine,
  type Model,
  type NodeCapability,
  type ModelNodeRequirements,
  type IncompatibilityReason,
} from "common-env/model-catalog";
import { deploymentFootprint, engineProfile, imagesInFlight, type GpuInfo } from "common-env";
import type { NodeCharge } from "../../modules/model-installation/vllm";

/** Minimal machine description the resolver needs; a subset of HardwareProfile. */
export type MachineProfile = {
  gpus: GpuInfo[];
  /** Usable model capacity in GB (total, treated as free on an empty standalone node). */
  detectedCapacityGb: number;
}

/** A model entry resolved for vLLM, with the derived run facts. */
export type ResolvedVllmModel = {
  /** The HuggingFace-style name vLLM and the downloader use. */
  vllmProviderName: string;
  revision?: string;
  model: Model;
  trustRemoteCode: boolean;
  hasToolsTag: boolean;
  args: string[];
  modelType: string | undefined;
  /** KV-cache allocation in GB: max(override, the entry's minKvCache). */
  kvCacheGb: number;
  /** Total VRAM the install is expected to occupy: weight + kvCacheGb. Mirrors orchestration.ts in the dashboard. */
  estCapacity: number;
  minVersion: string | undefined;
  requiredPlatforms: string[];
  requiredFeatures: string[];
}

export function chargeOnNode(
  resolved: Pick<ResolvedVllmModel, "model" | "kvCacheGb">,
  gpus: GpuInfo[],
  layout: { cardsPerNode: number; nodes: number; node: number },
  engineVersion: string | undefined,
): NodeCharge | undefined {
  const { model, kvCacheGb } = resolved;
  const entry = { sizing: model.sizing, tags: model.tags, engineArgs: model.engineArgs, placement: model.placement };
  const footprint = deploymentFootprint(entry, {
    layout,
    kvCacheGb,
    imagesInFlight: imagesInFlight(entry, gpus, kvCacheGb),
    profile: engineProfile(engineVersion),
  });
  const rank = footprint?.ranks.find((candidate) => candidate.node === layout.node);
  return footprint && rank && { gpuGbPerCard: rank.gpuGb, hostGb: footprint.nodes[layout.node]!.hostGb };
}

export class RunModelError extends Error {}

/**
 * Accepts either a public specifier (a key in `models:`) or an `engineSpecifier`.
 * Throws RunModelError with a human-readable message when not found or not a vllm entry.
 */
export function findVllmModel(
  parsed: { models: Record<string, Model> },
  name: string,
): { vllmProviderName: string; model: Model } {
  const direct = parsed.models[name];
  if (direct) {
    if (direct.engine !== "vllm") {
      throw new RunModelError(`Model "${name}" runs on ${direct.engine}, not vllm; cannot build a vllm command for it.`);
    }
    return { vllmProviderName: direct.engineSpecifier, model: direct };
  }
  const matches = Object.entries(parsed.models).filter(([, model]) => model.engine === "vllm" && model.engineSpecifier === name);
  const first = matches[0]?.[1];
  if (first) {
    if (matches.some(([, model]) => model.revision !== first.revision)) {
      throw new RunModelError(`Multiple revisions of "${name}" found. Choose a public specifier: ${matches.map(([key]) => key).join(", ")}`);
    }
    return { vllmProviderName: name, model: first };
  }
  const known = Object.keys(parsed.models).join(", ");
  throw new RunModelError(
    `Model "${name}" not found (looked at public specifiers and engineSpecifier values). Known: ${known}`,
  );
}

/**
 * Resolves a model file entry into the facts needed to run it under vLLM.
 * `kvCacheGbOverride`, when given, raises the floor set by the entry's minKvCache.
 */
export function resolveVllmModel(
  parsed: { models: Record<string, Model> },
  name: string,
  options: { kvCacheGbOverride?: number } = {},
): ResolvedVllmModel {
  const { vllmProviderName, model } = findVllmModel(parsed, name);

  const tags = model.tags ?? [];
  const kvCacheGb = Math.max(options.kvCacheGbOverride ?? 0, model.sizing.minKvCacheGb);

  return {
    vllmProviderName,
    revision: model.revision,
    model,
    trustRemoteCode: tags.includes("custom_code"),
    hasToolsTag: tags.includes("tools"),
    args: model.engineArgs ?? [],
    modelType: model.type,
    kvCacheGb,
    estCapacity: model.sizing.weightGb + kvCacheGb,
    minVersion: model.engineVersions?.min,
    requiredPlatforms: model.platforms ?? [],
    requiredFeatures: requiredFeaturesForEngine("vllm", model.type),
  };
}

/** Whether the vLLM driver is usable on this machine, and its version if detectable. */
export type VllmDriverState = {
  available: boolean;
  version?: string;
  features?: string[];
}

/**
 * Builds the NodeCapability for the gate from a detected hardware profile and
 * the vLLM driver state. An absent driver omits the key (→ `missing_driver`);
 * a present-but-undetectable version maps to an empty string (→ `version_unknown`).
 */
export function toNodeCapability(profile: MachineProfile, driver: VllmDriverState): NodeCapability {
  return {
    free: profile.detectedCapacityGb,
    driverVersions: driver.available ? { vllm: driver.version ?? "" } : {},
    driverFeatures: driver.available && driver.features?.length ? { vllm: driver.features } : {},
    gpus: profile.gpus,
  };
}

export function toModelRequirements(resolved: ResolvedVllmModel): ModelNodeRequirements {
  return {
    driver: "vllm",
    capacityGb: resolved.estCapacity,
    minVersion: resolved.minVersion,
    // Without these the gate can never report version_blocked, though it has a message for
    // it: a model entry blocking the installed release would start anyway, which is exactly
    // the case verification needs to catch.
    blockedVersions: blockedVersionRules(resolved.model),
    requiredPlatforms: resolved.requiredPlatforms,
    requiredFeatures: resolved.requiredFeatures,
  };
}

/**
 * Runs the compatibility gate. Returns the first failing reason, or null when
 * the model may run on this machine. `requireKnownVersion` makes an undetectable
 * vLLM version a hard failure, which is what `--start` wants.
 */
export function checkVllmCompatibility(
  resolved: ResolvedVllmModel,
  profile: MachineProfile,
  driver: VllmDriverState,
  options: { requireKnownVersion?: boolean } = {},
): IncompatibilityReason | null {
  return checkNodeCompatibility(
    toNodeCapability(profile, driver),
    toModelRequirements(resolved),
    options,
  );
}

export function describeIncompatibility(
  reason: IncompatibilityReason,
  resolved: ResolvedVllmModel,
  profile: MachineProfile,
  driver: VllmDriverState,
): string {
  switch (reason) {
    case "missing_driver":
      return "vLLM driver not available (no vllm binary or docker image resolved).";
    case "version_unknown":
      return `Could not detect the installed vLLM version, and this model requires >= ${resolved.minVersion}.`;
    case "version_too_old":
      return `Installed vLLM ${driver.version} is older than the required >= ${resolved.minVersion}.`;
    // Unreachable: this runner targets one named host, so it never asks where a model should go.
    case "version_blocked":
      return `Installed vLLM ${driver.version} is one this model's catalog entry blocks.`;
    case "missing_feature": {
      const have = driver.features?.join(", ") || "none";
      return `Model requires features [${resolved.requiredFeatures.join(", ")}]; this installation has [${have}].`;
    }
    case "wrong_platform": {
      const have = profile.gpus.map(g => g.vendor).join(", ") || "none";
      return `Model requires GPU platform [${resolved.requiredPlatforms.join(", ")}]; this machine has [${have}].`;
    }
    case "insufficient_capacity":
      return `Model needs ~${resolved.estCapacity}GB but only ${profile.detectedCapacityGb}GB is available.`;
  }
}
