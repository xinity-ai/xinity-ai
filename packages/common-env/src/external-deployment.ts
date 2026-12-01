import { z } from "zod";
import { ModelTypeEnum, type ModelType } from "./model-catalog/definitions/model-primitives";

export const PROVIDER_OPERATIONS = [
  "chatCompletions",
  "completions",
  "responses",
  "realtime",
  "embeddings",
  "rerank",
  "transcription",
  "images",
] as const;
export type ProviderOperation = (typeof PROVIDER_OPERATIONS)[number];

const OPERATIONS_OF_MODEL_TYPE: Record<ModelType, readonly ProviderOperation[]> = {
  chat: ["chatCompletions", "completions", "responses"],
  embedding: ["embeddings"],
  rerank: ["rerank"],
  transcription: ["transcription", "realtime"],
  image: ["images"],
};

const httpUrl = z.url({ protocol: /^https?$/ });

/** Where an external deployment sends its requests. Stored as is, so every kind carries its own version. */
export const externalConnectionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("openai-compatible"),
    version: z.literal(1),
    baseUrl: httpUrl.describe("Base URL of the OpenAI compatible API, including its version path such as /v1"),
  }),
  z.object({
    kind: z.literal("anthropic"),
    version: z.literal(1),
    baseUrl: httpUrl.describe("Base URL of the Anthropic Messages API, without a version path, such as https://api.anthropic.com"),
  }),
]);
export type ExternalConnection = z.infer<typeof externalConnectionSchema>;
export type ProviderKind = ExternalConnection["kind"];

type ProviderKindInfo = {
  label: string;
  operations: readonly ProviderOperation[];
  exampleBaseUrl: string;
  baseUrlHint: string;
};

export const PROVIDER_KINDS: Record<ProviderKind, ProviderKindInfo> = {
  "openai-compatible": {
    label: "OpenAI compatible",
    operations: PROVIDER_OPERATIONS,
    exampleBaseUrl: "https://llm.example.com/v1",
    baseUrlHint: "including its version path such as /v1",
  },
  anthropic: {
    label: "Anthropic",
    operations: ["chatCompletions"],
    exampleBaseUrl: "https://api.anthropic.com",
    baseUrlHint: "without a version path",
  },
};

/** How requests are spread over a deployment's credentials. Stored as is, so every type carries its own version. */
export const credentialBalancingSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("round-robin"),
    version: z.literal(1),
  }),
]);
export type CredentialBalancing = z.infer<typeof credentialBalancingSchema>;

/** Why the gateway last stopped using a credential, and until when. */
export const credentialFailureSchema = z.object({
  version: z.literal(1),
  reason: z.enum(["rate-limited", "exhausted", "rejected"]),
  status: z.number().int().describe("HTTP status the upstream answered with"),
  at: z.iso.datetime(),
  until: z.iso.datetime().describe("When the gateway tries the credential again"),
});
export type CredentialFailure = z.infer<typeof credentialFailureSchema>;

export const externalModelMetadataSchema = z.object({
  version: z.literal(1),
  modelType: ModelTypeEnum.describe("Kind of model the upstream name refers to"),
  maxContextLength: z.number().int().positive().describe("Longest context the upstream model accepts, in tokens"),
});
export type ExternalModelMetadata = z.infer<typeof externalModelMetadataSchema>;

export function servedOperations(kind: ProviderKind, modelType: ModelType): ProviderOperation[] {
  const supported = PROVIDER_KINDS[kind].operations;
  return OPERATIONS_OF_MODEL_TYPE[modelType].filter((operation) => supported.includes(operation));
}
