import { describe, test, expect } from "bun:test";
import {
  resolveVllmModel,
  findVllmModel,
  checkVllmCompatibility,
  RunModelError,
  type MachineProfile,
} from "./vllm-run";

const baseModel = {
  name: "Test",
  description: "test model",
  sizing: { weightGb: 16, minKvCacheGb: 8, maxContextLength: 131072 },
  url: "https://example.com",
  type: "chat" as const,
  engine: "vllm" as const,
  engineSpecifier: "org/test-model",
};

const file = (models: Record<string, any>) => ({ models });

const nvidia24: MachineProfile = {
  gpus: [{ vendor: "nvidia", name: "RTX 4090", vramMb: 24576 }],
  detectedCapacityGb: 24,
};

describe("findVllmModel", () => {
  test("resolves by public specifier", () => {
    const found = findVllmModel(file({ "test-model": baseModel }), "test-model");
    expect(found.vllmProviderName).toBe("org/test-model");
  });

  test("resolves by engineSpecifier value", () => {
    const found = findVllmModel(file({ "test-model": baseModel }), "org/test-model");
    expect(found.vllmProviderName).toBe("org/test-model");
  });

  test("throws when the entry runs on another engine", () => {
    const ollamaOnly = { ...baseModel, engine: "ollama" as const, engineSpecifier: "test:7b" };
    expect(() => findVllmModel(file({ x: ollamaOnly }), "x")).toThrow(RunModelError);
  });

  test("throws for an unknown name", () => {
    expect(() => findVllmModel(file({ "test-model": baseModel }), "nope")).toThrow(RunModelError);
  });
});

describe("resolveVllmModel", () => {
  test("preserves the chosen revision and requires a public name when revisions differ", () => {
    const revision = "a".repeat(40);
    const pinned = { ...baseModel, revision };
    const parsed = file({ first: pinned, second: { ...baseModel, revision: "b".repeat(40) } });
    expect(resolveVllmModel(parsed, "first").revision).toBe(revision);
    expect(() => resolveVllmModel(parsed, baseModel.engineSpecifier)).toThrow("first, second");
    expect(() => resolveVllmModel(file({ pinned, baseModel }), baseModel.engineSpecifier)).toThrow(RunModelError);
    expect(resolveVllmModel(file({ pinned }), baseModel.engineSpecifier).revision).toBe(revision);
    expect(resolveVllmModel(file({ baseModel }), baseModel.engineSpecifier).revision).toBeUndefined();
  });

  test("derives tags, kvCache floor and estCapacity", () => {
    const tagged = { ...baseModel, tags: ["custom_code", "tools"] };
    const r = resolveVllmModel(file({ "test-model": tagged }), "test-model");
    expect(r.trustRemoteCode).toBe(true);
    expect(r.hasToolsTag).toBe(true);
    expect(r.kvCacheGb).toBe(8);
    expect(r.estCapacity).toBe(24);
  });

  test("kvCache override raises the floor but never lowers it", () => {
    const above = resolveVllmModel(file({ m: baseModel }), "m", { kvCacheGbOverride: 12 });
    expect(above.kvCacheGb).toBe(12);
    expect(above.estCapacity).toBe(28);

    const below = resolveVllmModel(file({ m: baseModel }), "m", { kvCacheGbOverride: 4 });
    expect(below.kvCacheGb).toBe(8);
  });

  test("transcription model includes requiredFeatures: [\"audio\"]", () => {
    const transcription = { ...baseModel, type: "transcription" as const };
    const r = resolveVllmModel(file({ m: transcription }), "m");
    expect(r.requiredFeatures).toEqual(["audio"]);
  });

  test("chat model includes requiredFeatures: []", () => {
    const r = resolveVllmModel(file({ m: baseModel }), "m");
    expect(r.requiredFeatures).toEqual([]);
  });
});

describe("checkVllmCompatibility", () => {
  test("passes when version, platform and capacity are satisfied", () => {
    const r = resolveVllmModel(file({ m: { ...baseModel, engineVersions: { min: "0.6.0" } } }), "m");
    const reason = checkVllmCompatibility(r, nvidia24, { available: true, version: "0.19.1" });
    expect(reason).toBeNull();
  });

  test("flags version_too_old", () => {
    const r = resolveVllmModel(file({ m: { ...baseModel, engineVersions: { min: "0.20.0" } } }), "m");
    const reason = checkVllmCompatibility(r, nvidia24, { available: true, version: "0.19.1" });
    expect(reason).toBe("version_too_old");
  });

  test("flags version_unknown only when requireKnownVersion is set", () => {
    const r = resolveVllmModel(file({ m: { ...baseModel, engineVersions: { min: "0.6.0" } } }), "m");
    expect(checkVllmCompatibility(r, nvidia24, { available: true })).toBeNull();
    expect(checkVllmCompatibility(r, nvidia24, { available: true }, { requireKnownVersion: true })).toBe("version_unknown");
  });

  test("flags missing_driver when the driver is unavailable", () => {
    const r = resolveVllmModel(file({ m: baseModel }), "m");
    expect(checkVllmCompatibility(r, nvidia24, { available: false })).toBe("missing_driver");
  });

  test("flags wrong_platform when the GPU vendor does not match", () => {
    const r = resolveVllmModel(file({ m: { ...baseModel, platforms: ["amd"] } }), "m");
    expect(checkVllmCompatibility(r, nvidia24, { available: true, version: "0.19.1" })).toBe("wrong_platform");
  });

  test("flags insufficient_capacity when the model is too large", () => {
    const r = resolveVllmModel(file({ m: { ...baseModel, sizing: { ...baseModel.sizing, weightGb: 40 } } }), "m");
    expect(checkVllmCompatibility(r, nvidia24, { available: true, version: "0.19.1" })).toBe("insufficient_capacity");
  });

  test("flags missing_feature for transcription model when audio feature is absent", () => {
    const transcription = { ...baseModel, type: "transcription" as const };
    const r = resolveVllmModel(file({ m: transcription }), "m");
    expect(checkVllmCompatibility(r, nvidia24, { available: true, version: "0.19.1" })).toBe("missing_feature");
  });

  test("passes for transcription model when audio feature is present", () => {
    const transcription = { ...baseModel, type: "transcription" as const };
    const r = resolveVllmModel(file({ m: transcription }), "m");
    expect(checkVllmCompatibility(r, nvidia24, { available: true, version: "0.19.1", features: ["audio"] })).toBeNull();
  });
});
