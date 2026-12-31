import { describe, it, expect } from "bun:test";
import { EngineVersions, RelayedEngineVersions, ModelSchema, RelayedModelSchema, ModelSizing, Placement, RelayedPlacement } from "./model-definition";

const base = { weightGb: 14, maxContextLength: 32768, kvBytesPerToken: 131072 };

describe("Hugging Face revision", () => {
  const model = {
    name: "test", description: "test", url: "https://example.com", license: "apache-2.0",
    createdAt: "2026-01-01", registeredAt: "2026-01-01", engine: "vllm", engineSpecifier: "org/model", sizing: base,
  };
  const revision = "0123456789abcdef0123456789abcdef01234567";

  it("preserves optional pins in authored and relayed entries and strips conflicting arguments", () => {
    for (const schema of [ModelSchema, RelayedModelSchema]) {
      expect(schema.parse(model).revision).toBeUndefined();
      const parsed = schema.parse({ ...model, revision, engineArgs: [["--revision", "main"], "--dtype", "auto"] });
      expect(parsed.revision).toBe(revision);
      expect(parsed.engineArgs).toEqual(["--dtype", "auto"]);
    }
  });

  it("requires a full lowercase commit SHA on vLLM entries with a revision", () => {
    for (const invalid of ["main", "develop", "v1.0.0", "a1b2c3d", "", "a".repeat(39), "a".repeat(41), "z".repeat(40), revision.toUpperCase(), null]) {
      expect(ModelSchema.safeParse({ ...model, revision: invalid }).success).toBe(false);
      expect(RelayedModelSchema.safeParse({ ...model, revision: invalid }).success).toBe(false);
    }
    expect(ModelSchema.safeParse({ ...model, engine: "ollama", revision }).success).toBe(false);
  });
});

describe("extra repositories", () => {
  const revision = "0123456789abcdef0123456789abcdef01234567";
  const draft = { repository: "org/draft", revision };
  const model = {
    name: "test", description: "test", url: "https://example.com", license: "apache-2.0",
    createdAt: "2026-01-01", registeredAt: "2026-01-01", engine: "vllm", engineSpecifier: "org/model", sizing: base,
  };
  const withDraft = (speculative: object) => ({ ...model, extraRepositories: [draft], engineArgs: ["--speculative-config", JSON.stringify(speculative)] });
  const accepts = (entry: object) => [ModelSchema, RelayedModelSchema].map((schema) => schema.safeParse(entry).success);

  it("accepts a draft model listed with the revision the engine is given", () => {
    expect(accepts(withDraft({ method: "dflash", model: "org/draft", revision }))).toEqual([true, true]);
  });

  it("refuses a draft model that would not be found in the cache", () => {
    expect(accepts(withDraft({ method: "dflash", model: "org/draft" }))).toEqual([false, false]);
    expect(accepts(withDraft({ method: "dflash", model: "org/draft", revision: "a".repeat(40) }))).toEqual([false, false]);
    expect(accepts(withDraft({ method: "dflash", model: "org/other", revision }))).toEqual([false, false]);
  });

  it("keeps accepting entries that name a draft model without the list", () => {
    expect(accepts({ ...withDraft({ method: "dflash", model: "/models/draft" }), extraRepositories: undefined })).toEqual([true, true]);
  });

  it("requires a full repository name and a pinned revision", () => {
    expect(accepts({ ...model, extraRepositories: [{ repository: "draft", revision }] })).toEqual([false, false]);
    expect(accepts({ ...model, extraRepositories: [{ repository: "org/draft" }] })).toEqual([false, false]);
  });
});

function parse(overrides: Record<string, unknown> = {}) {
  return ModelSizing.parse({ ...base, ...overrides });
}

describe("ModelSizing minKvCacheGb", () => {
  it("derives the floor from one request at full context", () => {
    expect(parse().minKvCacheGb).toBe(4.3);
  });

  it("rounds the floor up, since a hair under it stops vllm booting", () => {
    // 131072 * 32768 is 4.294967296 GB exactly, which rounds down to 4.29.
    expect(parse().minKvCacheGb).toBeGreaterThan(4.294967296);
  });

  it("adds the per-sequence state a hybrid model reserves up front", () => {
    expect(parse({ stateBytesPerSequence: 20_000_000 }).minKvCacheGb).toBe(4.32);
  });

  it("stops charging for context past the attention window", () => {
    expect(parse({ attentionWindow: 4096 }).minKvCacheGb).toBe(0.54);
  });

  it("leaves an authored figure alone, treating it as a demand for more than the floor", () => {
    expect(parse({ minKvCacheGb: 8 }).minKvCacheGb).toBe(8);
  });

  it("still accepts an entry that states only the authored figure", () => {
    const { kvBytesPerToken, ...withoutPerToken } = base;
    expect(ModelSizing.parse({ ...withoutPerToken, minKvCacheGb: 6 }).minKvCacheGb).toBe(6);
  });

  it("rejects an entry that states neither, rather than defaulting the cache to nothing", () => {
    const { kvBytesPerToken, ...withoutPerToken } = base;
    expect(ModelSizing.safeParse(withoutPerToken).success).toBe(false);
  });
});

describe("ModelSizing head counts", () => {
  it("accepts grouped-query attention, fewer kv heads than attention heads", () => {
    expect(ModelSizing.safeParse({ ...base, attentionHeads: 32, kvHeads: 8 }).success).toBe(true);
  });

  it("rejects kv heads stated without the attention heads they group", () => {
    expect(ModelSizing.safeParse({ ...base, kvHeads: 8 }).success).toBe(false);
  });

  it("rejects more kv heads than attention heads", () => {
    expect(ModelSizing.safeParse({ ...base, attentionHeads: 8, kvHeads: 32 }).success).toBe(false);
  });
});

describe("EngineVersions", () => {
  it("accepts a complete version", () => {
    expect(EngineVersions.parse({ min: "0.21.0" }).min).toBe("0.21.0");
  });

  it("rejects an engineVersions stating nothing", () => {
    expect(EngineVersions.safeParse({}).success).toBe(false);
    expect(EngineVersions.safeParse({ rules: [] }).success).toBe(false);
  });

  it("takes rules without a floor, since one can be known without the other", () => {
    const parsed = EngineVersions.parse({
      rules: [{ range: "0.27.1", effect: "blocked", reason: "engine crashes on the first request" }],
    });
    expect(parsed.min).toBeUndefined();
    expect(parsed.rules).toHaveLength(1);
  });

  it("rejects a rule naming an effect this version does not define", () => {
    expect(EngineVersions.safeParse({
      rules: [{ range: "0.27.1", effect: "preferred", reason: "x" }],
    }).success).toBe(false);
  });

  /**
   * Bun reads a malformed range as a wildcard, so an unchecked typo here excludes every
   * node instead of one release. This refusal is what keeps that out of the catalog.
   */
  it("rejects a rule whose range is not a range", () => {
    for (const range of ["0.27.1 or later", "^0.27.0", "0.27.x", "0.27"]) {
      expect(EngineVersions.safeParse({ rules: [{ range, effect: "blocked", reason: "x" }] }).success).toBe(false);
    }
  });

  /** An unreadable rule in someone else's catalog costs that rule, never the whole entry. */
  it("drops rules it cannot read from a relayed catalog instead of failing", () => {
    const parsed = RelayedEngineVersions.parse({
      min: "0.21.0",
      rules: [
        { range: "0.27.1", effect: "blocked", reason: "crashes" },
        { range: "0.28.0", effect: "preferred", reason: "an effect from a later version" },
        { range: "nonsense", effect: "blocked", reason: "an unreadable range" },
      ],
    });
    expect(parsed.rules).toEqual([{ range: "0.27.1", effect: "blocked", reason: "crashes" }]);
  });

  it("rejects the shapes a node reports but an author must not write", () => {
    for (const min of ["v0.21.0", "0.21.0.post1", "0.19.2rc1", "0.21", "latest"]) {
      expect(EngineVersions.safeParse({ min }).success).toBe(false);
    }
  });
});

describe("placement limits", () => {
  const twoCards = { limit: "cards", max: 2, reason: "x" };

  it("rejects a limit kind it does not define in a local file, where it is a typo", () => {
    expect(Placement.safeParse({ limits: [{ limit: "pipeline", max: 1, reason: "x" }] }).success).toBe(false);
  });

  /** Dropping an unreadable limit would make the entry less restricted than its author meant. */
  it("reads a relayed limit it cannot understand as a single card, keeping the ones it can", () => {
    const parsed = RelayedPlacement.parse({
      limits: [twoCards, { limit: "pipeline", stages: 1, reason: "a kind from a later version" }, { limit: "nodes", max: 0, reason: "unreadable" }],
    });
    expect(parsed.limits).toEqual([
      twoCards,
      expect.objectContaining({ limit: "cards", max: 1 }),
      expect.objectContaining({ limit: "cards", max: 1 }),
    ]);
  });
});

describe("realtime tag", () => {
  const transcriber = {
    name: "x",
    description: "x",
    url: "https://example.com",
    license: "apache-2.0",
    createdAt: "2026-01-01",
    registeredAt: "2026-01-01",
    engine: "vllm",
    engineSpecifier: "x/y",
    type: "transcription",
    tags: ["realtime"],
    sizing: { ...base, audioPositionsPerSecond: 12.5 },
  };

  it("accepts a transcription model that states its audio position rate", () => {
    expect(ModelSchema.safeParse(transcriber).success).toBe(true);
  });

  it("rejects a realtime model without an audio position rate, which leaves its stream length unknown", () => {
    expect(ModelSchema.safeParse({ ...transcriber, sizing: base }).success).toBe(false);
  });

  it("rejects the tag on a model that is not a transcription model", () => {
    expect(ModelSchema.safeParse({ ...transcriber, type: "chat" }).success).toBe(false);
  });
});

describe("image models", () => {
  const imageModel = {
    name: "x",
    description: "x",
    url: "https://example.com",
    license: "apache-2.0",
    createdAt: "2026-01-01",
    registeredAt: "2026-01-01",
    engine: "vllm",
    engineSpecifier: "x/y",
    type: "image",
    tags: ["image_gen"],
    defaultInferenceSteps: 50,
    sizing: { weightGb: 20, maxContextLength: 1024, minKvCacheGb: 0 },
  };

  it("accepts an image model that names its endpoints and default step count", () => {
    expect(ModelSchema.safeParse(imageModel).success).toBe(true);
  });

  it("rejects an image model that serves neither endpoint", () => {
    expect(ModelSchema.safeParse({ ...imageModel, tags: [] }).success).toBe(false);
  });

  it("rejects an image model without a default step count, which leaves its usage unmeasurable", () => {
    const { defaultInferenceSteps: _, ...withoutSteps } = imageModel;
    expect(ModelSchema.safeParse(withoutSteps).success).toBe(false);
  });

  it("rejects an image model on ollama", () => {
    expect(ModelSchema.safeParse({ ...imageModel, engine: "ollama" }).success).toBe(false);
  });

  it("rejects image tags and a step count on a chat model", () => {
    expect(ModelSchema.safeParse({ ...imageModel, type: "chat", defaultInferenceSteps: undefined }).success).toBe(false);
    expect(ModelSchema.safeParse({ ...imageModel, type: "chat", tags: [] }).success).toBe(false);
  });

  it("rejects a guidance scale on a chat model", () => {
    expect(ModelSchema.safeParse({ ...imageModel, type: "chat", tags: [], defaultInferenceSteps: undefined, defaultGuidanceScale: 0 }).success).toBe(false);
  });
});

describe("request defaults", () => {
  const model = {
    name: "test", description: "test", url: "https://example.com", license: "apache-2.0",
    createdAt: "2026-01-01", registeredAt: "2026-01-01", engine: "vllm", engineSpecifier: "org/model", sizing: base,
  };

  it("accepts fixed defaults and overridable ones of the declared type", () => {
    const parsed = ModelSchema.parse({
      ...model,
      requestParams: { "mm_processor_kwargs.base_size": "number" },
      requestDefaults: { "mm_processor_kwargs.base_size": 2048, "mm_processor_kwargs.crop_mode": false },
    });
    expect(parsed.requestDefaults).toEqual({ "mm_processor_kwargs.base_size": 2048, "mm_processor_kwargs.crop_mode": false });
  });

  it("rejects a default under a blocked prefix", () => {
    expect(ModelSchema.safeParse({ ...model, requestDefaults: { chat_template: "x" } }).success).toBe(false);
  });

  it("rejects an overridable default whose type differs from the one a client value must have", () => {
    const result = ModelSchema.safeParse({ ...model, requestParams: { temperature: "number" }, requestDefaults: { temperature: "0.2" } });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["requestDefaults", "temperature"]);
  });
});
