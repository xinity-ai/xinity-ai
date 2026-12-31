/**
 * Vocabulary shared by the model formats. Lives apart from either schema so the
 * deprecated v1 definition can be deleted without taking v2's building blocks
 * with it.
 */
import { z } from "zod";

export const EngineEnum = z.enum(["vllm", "ollama"]);
export type Engine = z.infer<typeof EngineEnum>;

export const HuggingFaceRevision = z.string().regex(/^[a-f0-9]{40}$/, "Expected a full 40-character lowercase Hugging Face commit SHA");

export const HuggingFaceRepository = z.string().regex(/^[\w.-]+\/[\w.-]+$/, "Expected a Hugging Face repository as owner/name");

export const TagEnum = z.enum(["tools", "custom_code", "vision", "diarization", "realtime", "image_gen", "image_edit", "inpaint"]);
export type Tag = z.infer<typeof TagEnum>;

export const GpuVendorEnum = z.enum(["nvidia", "amd", "intel"]);
export type GpuVendor = z.infer<typeof GpuVendorEnum>;

export const GPU_VENDOR_SUPPORT: Record<GpuVendor, { label: string; experimental: boolean }> = {
  nvidia: { label: "NVIDIA", experimental: false },
  amd: { label: "AMD", experimental: true },
  intel: { label: "Intel", experimental: true },
};

export function experimentalGpuVendors(gpus: readonly { vendor: string }[]): GpuVendor[] {
  const vendors = new Set(gpus.map((gpu) => gpu.vendor).filter(isKnownGpuVendor));
  return [...vendors].filter((vendor) => GPU_VENDOR_SUPPORT[vendor].experimental);
}

export const MODEL_TYPES = ["embedding", "chat", "rerank", "transcription", "image"] as const;
export const ModelTypeEnum = z.enum(MODEL_TYPES);
export type ModelType = z.infer<typeof ModelTypeEnum>;

/**
 * What a rule says about the engine versions it names. Adding a value is how this grows:
 * a range could later be preferred, or carry an advisory, with the shape unchanged.
 */
export const EngineVersionEffectEnum = z.enum(["blocked"]);
export type EngineVersionEffect = z.infer<typeof EngineVersionEffectEnum>;

/** Allowed primitive type names for requestParams values. */
export const RequestParamTypeEnum = z.enum(["boolean", "number", "string"]);
export type RequestParamType = z.infer<typeof RequestParamTypeEnum>;

export const RequestDefaultValue = z.union([z.boolean(), z.number(), z.string()]);
export type RequestDefaultValue = z.infer<typeof RequestDefaultValue>;

/** A default the client may override must already have the type a client value is checked against. */
export function mistypedRequestDefaults(
  defaults: Record<string, RequestDefaultValue>,
  params: Record<string, RequestParamType>,
): string[] {
  return Object.entries(defaults)
    .filter(([path, value]) => params[path] !== undefined && typeof value !== params[path])
    .map(([path]) => path);
}

export function isKnownTag(value: unknown): value is Tag {
  return typeof value === "string" && (TagEnum.options as readonly string[]).includes(value);
}

export function isKnownEngine(value: unknown): value is Engine {
  return typeof value === "string" && (EngineEnum.options as readonly string[]).includes(value);
}

export function isKnownModelType(value: unknown): value is ModelType {
  return typeof value === "string" && (ModelTypeEnum.options as readonly string[]).includes(value);
}

const KEEPS_KV_CACHE: Record<ModelType, boolean> = {
  chat: true,
  embedding: true,
  rerank: true,
  transcription: true,
  image: false,
};

/** The catalog defaults an absent type to chat. */
export function keepsKvCache(type: string | undefined): boolean {
  return isKnownModelType(type) ? KEEPS_KV_CACHE[type] : true;
}

export function isKnownGpuVendor(value: unknown): value is GpuVendor {
  return typeof value === "string" && (GpuVendorEnum.options as readonly string[]).includes(value);
}

export const relayedTags = z.array(z.string()).transform(tags => tags.filter(isKnownTag));

/** Filtering down to an empty list would read as "any platform", so reject instead. */
export const relayedPlatforms = z.array(z.string()).transform((vendors, ctx) => {
  const known = vendors.filter(isKnownGpuVendor);
  if (vendors.length > 0 && known.length === 0) {
    ctx.addIssue({ code: "custom", message: "no recognised GPU vendor" });
    return z.NEVER;
  }
  return known;
});

const MODEL_DATE_PATTERN = /^\d{4}[.-]\d{2}[.-]\d{2}$/;

function isRealCalendarDate(isoDate: string): boolean {
  const parsed = Date.parse(`${isoDate}T00:00:00Z`);
  return !Number.isNaN(parsed) && new Date(parsed).toISOString().startsWith(isoDate);
}

/** The catalog was authored as `2026.05.05` for months, so both separators parse. */
export const ModelDate = z.string()
  .regex(MODEL_DATE_PATTERN, "Expected a date as YYYY-MM-DD")
  .transform(value => value.replaceAll(".", "-"))
  .refine(isRealCalendarDate, "Not a real calendar date");

/**
 * vLLM args that must not appear in model definitions because they are either
 * auto-derived from tags or managed by the system.
 */
export const BLOCKED_VLLM_ARGS = new Map<string, "switch" | "takes-value">([
  ["--trust-remote-code", "switch"],            // controlled by custom_code tag
  ["--enable-auto-tool-choice", "switch"],      // auto-derived from tools tag
  ["--runner", "takes-value"],                  // auto-derived from model type (embedding/rerank → pooling)
  ["--task", "takes-value"],                    // deprecated in favor of --runner, auto-managed
  ["--host", "takes-value"],                    // system-managed
  ["--port", "takes-value"],                    // system-managed
  ["--served-model-name", "takes-value"],       // system-managed
  ["--revision", "takes-value"],                // controlled by the catalog revision
  ["--tokenizer-revision", "takes-value"],
  ["--code-revision", "takes-value"],
  ["--kv-cache-memory-bytes", "takes-value"],   // system-managed via kvCacheCapacity
  ["--gpu-memory-utilization", "takes-value"],  // system-managed, calculated from model needs and total VRAM
  ["--api-key", "takes-value"],                 // system-managed
  ["--tensor-parallel-size", "takes-value"],    // system-managed, the number of cards the installation is pinned to
  ["-tp", "takes-value"],
  ["--pipeline-parallel-size", "takes-value"],  // system-managed alongside tensor parallelism
  ["-pp", "takes-value"],
]);

/**
 * Request-level parameter paths that must never be forwarded to backends,
 * regardless of model configuration. Defense-in-depth against known CVEs.
 */
export const BLOCKED_REQUEST_PARAM_PREFIXES = [
  "chat_template",  // Jinja injection vector (CVE-2025-61620), note: chat_template_kwargs is fine
  "tokenize",       // DoS vector (CVE-2025-62426)
  "prompt",         // prompt override
  "api_key",        // credential leak
];

type NestedStringItem = string | NestedStringItem[];
const nestedStringItem: z.ZodType<NestedStringItem> = z.lazy(() =>
  z.union([z.string(), z.array(nestedStringItem)])
);

/** Deeply flattened so YAML anchors can be spliced into an arg list. */
export const flatStringArray = z.array(nestedStringItem)
  .transform((arr): string[] => (arr as unknown[]).flat(Infinity) as string[])
  .pipe(z.array(z.string()));

/** Drops blocked flags along with their values. */
export function stripBlockedVllmArgs(args: string[]): string[] {
  const result: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    const [name = arg] = arg.split("=", 1);
    // vLLM reads underscores in a flag name as dashes.
    const blocked = BLOCKED_VLLM_ARGS.get(name.replaceAll("_", "-"));
    if (!blocked) {
      result.push(arg);
      continue;
    }
    const next = args[i + 1];
    if (blocked === "takes-value" && name === arg && next && !next.startsWith("--")) {
      i++;
    }
  }
  return result;
}

export function hasBlockedRequestParam(paths: Iterable<string>): boolean {
  for (const dotPath of paths) {
    const [prefix = ""] = dotPath.split(".");
    if (BLOCKED_REQUEST_PARAM_PREFIXES.includes(prefix)) {
      return true;
    }
  }
  return false;
}
