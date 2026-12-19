import {
  bigint,
  boolean,
  customType,
  date,
  index,
  integer,
  jsonb,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { aiApiKeyT } from "./ai-api-key";
import { aiApplicationT } from "./ai-application";
import { aiNodeT, deploymentExternalCredentialT, modelTypeEnum } from "./models";
import { organizationT } from "./orgSchema";
import { userT } from "./auth";
import { sql, type InferSelectModel } from "drizzle-orm";
import type { AudioFormat } from "common-env/media-types";
import { callDataSchema } from "./pg-schemas";

const bytea = customType<{ data: Uint8Array<ArrayBuffer>; driverData: Buffer }>({
  dataType: () => "bytea",
});

/**
 * A content-addressing digest. Handled as hex in code and stored as the 32 raw bytes, which is
 * half the width of the hex text in every index entry that carries one.
 */
const digest = customType<{ data: string; driverData: Buffer }>({
  dataType: () => "bytea",
  toDriver: (hex) => Buffer.from(hex, "hex"),
  fromDriver: (bytes) => bytes.toString("hex"),
});

const createdAt = timestamp("created_at", { withTimezone: true }).defaultNow().notNull();
const updatedAt = timestamp("updated_at", { withTimezone: true })
  .defaultNow()
  .notNull()
  .$onUpdate(() => new Date());

export type ApiCallInputMessageContent =
  | { type: "text"; text: string }
  /** `url` is a `xinity-media://{sha256hex}` reference into `media_object`. */
  | { type: "image_url"; image_url: { url: string } }
  /** `data` is base64 on its way to a model and a `xinity-media://{sha256hex}` reference once logged. */
  | { type: "input_audio"; input_audio: { data: string; format: AudioFormat } };
export type ApiCallToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};
export type ApiCallInputMessage = {
  content: string | ApiCallInputMessageContent[] | null;
  role: "assistant" | "user" | "system" | "developer" | "tool";
  /** Present on assistant messages that invoke tools. */
  tool_calls?: ApiCallToolCall[];
  /** Present on tool result messages (role: "tool"). */
  tool_call_id?: string;
};
export const apiCallT = callDataSchema.table("api_call", {
  id: uuid().primaryKey().defaultRandom(),
  apiKeyId: uuid("api_key_id")
    .references(() => aiApiKeyT.id, { onDelete: "set null" }),
  applicationId: uuid("application_id")
    .references(() => aiApplicationT.id, { onDelete: "set null" }),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organizationT.id, { onDelete: "cascade" }),
  model: text().notNull(),
  specifiedModel: text("specified_model").notNull(),
  user: text(),
  /** in milliseconds */
  duration: integer().notNull(),
  inputMessages: jsonb("input_messages").notNull().$type<ApiCallInputMessage[]>(),
  outputMessage: jsonb("output_message").notNull().$type<ApiCallInputMessage>(),
  metadata: jsonb().$type<Record<string, unknown>>(),
  createdAt,
}, table => [
  index("api_call_api_key_id_idx").on(table.apiKeyId),
  index("api_call_application_id_idx").on(table.applicationId),
  index("api_call_organization_id_idx").on(table.organizationId),
  index("api_call_organization_id_created_at_idx").on(table.organizationId, table.createdAt),
  index("api_call_model_idx").on(table.model),
]);
export type ApiCall = InferSelectModel<typeof apiCallT>;

/**
 * Bodies of chat-shaped messages, the form both `/v1/chat/completions` and `/v1/responses`
 * normalize their input to, referenced by the calls that sent them rather than copied per
 * call. Conversations resend their whole history every turn, so copying grows
 * quadratically. Org-scoped so one org's deletions cannot reach another's.
 */
export const chatMessageT = callDataSchema.table("chat_message", {
  id: uuid().primaryKey().defaultRandom(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organizationT.id, { onDelete: "cascade" }),
  sha256: digest().notNull(),
  /** Verbatim. Loose request schemas admit fields beyond the type, and dropping any of
   * them would also merge messages that differ only there. */
  body: jsonb().notNull().$type<ApiCallInputMessage>(),
  createdAt,
}, table => [
  uniqueIndex("chat_message_organization_id_sha256_idx").on(table.organizationId, table.sha256),
]);
export type ChatMessage = InferSelectModel<typeof chatMessageT>;

export const apiResponseStatusEnum = callDataSchema.enum("api_response_status", [
  "in_progress",
  "completed",
  "failed",
  "incomplete",
  "cancelled",
]);
export type ApiResponseStatus = (typeof apiResponseStatusEnum.enumValues)[number];
/** A status a response can never leave again. */
export type ApiResponseSettledStatus = Exclude<ApiResponseStatus, "in_progress">;

/**
 * Durable record of a `/v1/responses` call. Inserted when the response is created and
 * updated once when it settles, so the request and its input survive a response that
 * never completes.
 */
export const apiResponseT = callDataSchema.table("api_response", {
  /** The uuid half of the client-facing `resp_` id, which is applied at the API boundary. */
  id: uuid().primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organizationT.id, { onDelete: "cascade" }),
  apiKeyId: uuid("api_key_id").references(() => aiApiKeyT.id, { onDelete: "set null" }),
  applicationId: uuid("application_id").references(() => aiApplicationT.id, { onDelete: "set null" }),
  model: text().notNull(),
  status: apiResponseStatusEnum().notNull(),
  /** Deliberately not a foreign key: the referenced response may never have been stored at
   * all, because it was created with `store: false`. */
  previousResponseId: uuid("previous_response_id"),
  /** The request-derived fields the API echoes back, all fixed at creation. */
  requestParams: jsonb("request_params").notNull().$type<Record<string, unknown>>(),
  error: jsonb().$type<{ code: string; message: string }>(),
  incompleteDetails: jsonb("incomplete_details").$type<{ reason: string }>(),
  usage: jsonb().$type<Record<string, unknown>>(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  /** No FK: a response can be retrievable without being logged. */
  inferenceCallId: uuid("inference_call_id"),
  createdAt,
}, table => [
  index("api_response_organization_id_created_at_idx").on(table.organizationId, table.createdAt),
  index("api_response_api_key_id_idx").on(table.apiKeyId),
]);
export type ApiResponse = InferSelectModel<typeof apiResponseT>;

/** Output items in emission order, inserted when the response settles rather than as they
 * arrive, so a long run does not rewrite a growing list. `seq` doubles as the
 * `input_items` pagination cursor. */
export const apiResponseItemT = callDataSchema.table("api_response_item", {
  responseId: uuid("response_id")
    .notNull()
    .references(() => apiResponseT.id, { onDelete: "cascade" }),
  seq: integer().notNull(),
  itemId: text("item_id").notNull(),
  type: text().notNull(),
  payload: jsonb().notNull().$type<Record<string, unknown>>(),
}, table => [
  primaryKey({ columns: [table.responseId, table.seq] }),
]);
export type ApiResponseItem = InferSelectModel<typeof apiResponseItemT>;

export const messageDirectionEnum = callDataSchema.enum("message_direction", ["input", "output"]);
export type MessageDirection = (typeof messageDirectionEnum.enumValues)[number];

/** The conversation a response is part of, in order. No cascade to `chat_message`, so a shared
 * body cannot be deleted out from under a response that still references it. */
export const apiResponseMessageT = callDataSchema.table("api_response_message", {
  responseId: uuid("response_id")
    .notNull()
    .references(() => apiResponseT.id, { onDelete: "cascade" }),
  seq: integer().notNull(),
  messageId: uuid("message_id").notNull().references(() => chatMessageT.id),
  direction: messageDirectionEnum().notNull(),
}, table => [
  primaryKey({ columns: [table.responseId, table.seq] }),
  index("api_response_message_message_id_idx").on(table.messageId),
]);
export type ApiResponseMessage = InferSelectModel<typeof apiResponseMessageT>;

export const inferenceEndpointEnum = callDataSchema.enum("inference_endpoint", [
  "chat_completions",
  "completions",
  "embeddings",
  "audio_transcriptions",
  "rerank",
  "responses",
  "images_generations",
  "images_edits",
]);
export type InferenceEndpoint = (typeof inferenceEndpointEnum.enumValues)[number];

export const inferenceCallT = callDataSchema.table("inference_call", {
  id: uuid().primaryKey().defaultRandom(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organizationT.id, { onDelete: "cascade" }),
  apiKeyId: uuid("api_key_id").references(() => aiApiKeyT.id, { onDelete: "set null" }),
  applicationId: uuid("application_id").references(() => aiApplicationT.id, { onDelete: "set null" }),
  endpoint: inferenceEndpointEnum().notNull(),
  servedModel: text("served_model").notNull(),
  publicSpecifier: text("public_specifier").notNull(),
  user: text(),
  durationMs: integer("duration_ms").notNull(),
  metadata: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  createdAt,
}, table => [
  index("inference_call_api_key_id_idx").on(table.apiKeyId),
  index("inference_call_application_id_idx").on(table.applicationId),
  index("inference_call_organization_id_idx").on(table.organizationId),
  index("inference_call_organization_id_created_at_idx").on(table.organizationId, table.createdAt),
  index("inference_call_served_model_idx").on(table.servedModel),
  index("inference_call_org_endpoint_created_at_idx").on(table.organizationId, table.endpoint, table.createdAt),
]);
export type InferenceCall = InferSelectModel<typeof inferenceCallT>;

export const inferenceCallMessageT = callDataSchema.table("inference_call_message", {
  callId: uuid("call_id")
    .notNull()
    .references(() => inferenceCallT.id, { onDelete: "cascade" }),
  seq: integer().notNull(),
  messageId: uuid("message_id").notNull().references(() => chatMessageT.id),
  direction: messageDirectionEnum().notNull(),
}, table => [
  primaryKey({ columns: [table.callId, table.seq] }),
  index("inference_call_message_message_id_idx").on(table.messageId),
]);
export type InferenceCallMessage = InferSelectModel<typeof inferenceCallMessageT>;

/** Media a call produced. No cascade to `media_object`, so a stored image cannot be deleted out from under a call that shows it. */
export const inferenceCallMediaT = callDataSchema.table("inference_call_media", {
  callId: uuid("call_id")
    .notNull()
    .references(() => inferenceCallT.id, { onDelete: "cascade" }),
  seq: integer().notNull(),
  mediaObjectId: uuid("media_object_id").notNull().references(() => mediaObjectT.id),
}, table => [
  primaryKey({ columns: [table.callId, table.seq] }),
  index("inference_call_media_media_object_id_idx").on(table.mediaObjectId),
]);
export type InferenceCallMedia = InferSelectModel<typeof inferenceCallMediaT>;

export const inferenceCallImageT = callDataSchema.table("inference_call_image", {
  callId: uuid("call_id")
    .primaryKey()
    .references(() => inferenceCallT.id, { onDelete: "cascade" }),
  /** What the gateway asked the engine for besides the prompt, so a logged image can be reproduced. */
  requestParams: jsonb("request_params").notNull().$type<Record<string, unknown>>(),
});
export type InferenceCallImage = InferSelectModel<typeof inferenceCallImageT>;

export type Highlight = {
  start: number;
  end: number;
  /** true for positive, false for negative, null for undefined */
  type: boolean;
};
export type InputExclusion = {
  messageIndex: number;
  partIndex?: number;
  start: number;
  end: number;
};
/** Table containing responses by users to a logged api call. */
export const apiCallResponseT = callDataSchema.table("api_call_response", {
  userId: text("user_id").notNull().references(() => userT.id, { onDelete: "cascade" }),
  apiCallId: uuid("api_call_id")
    .notNull()
    .references(() => apiCallT.id, { onDelete: "cascade" }),

  /** Represents like (true) dislike (false) or none (null) */
  response: boolean(),
  outputEdit: text("output_edit"),
  highlights: jsonb().$type<Highlight[]>(),
  /** Indices of input messages wholly excluded from training. */
  excludedMessages: jsonb("excluded_messages").$type<number[]>(),
  /** Text-range exclusions within specific input messages. */
  inputExclusions: jsonb("input_exclusions").$type<InputExclusion[]>(),

  createdAt,
  updatedAt,
}, table => [
  primaryKey({ columns: [table.userId, table.apiCallId] }),
]);
export type ApiCallResponse = InferSelectModel<typeof apiCallResponseT>;

export const inferenceCallRatingT = callDataSchema.table("inference_call_rating", {
  userId: text("user_id").notNull().references(() => userT.id, { onDelete: "cascade" }),
  callId: uuid("call_id")
    .notNull()
    .references(() => inferenceCallT.id, { onDelete: "cascade" }),
  verdict: boolean(),
  outputEdit: text("output_edit"),
  highlights: jsonb().$type<Highlight[]>().notNull().default([]),
  excludedMessages: jsonb("excluded_messages").$type<number[]>().notNull().default([]),
  inputExclusions: jsonb("input_exclusions").$type<InputExclusion[]>().notNull().default([]),
  createdAt,
  updatedAt,
}, table => [
  primaryKey({ columns: [table.userId, table.callId] }),
  index("inference_call_rating_call_id_idx").on(table.callId),
]);
export type InferenceCallRating = InferSelectModel<typeof inferenceCallRatingT>;

/** Per-call usage event. One row for every API call (including unlogged and embeddings). */
export const usageEventT = callDataSchema.table("usage_event", {
  id: uuid().primaryKey().defaultRandom(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organizationT.id, { onDelete: "cascade" }),
  applicationId: uuid("application_id")
    .references(() => aiApplicationT.id, { onDelete: "set null" }),
  apiKeyId: uuid("api_key_id")
    .references(() => aiApiKeyT.id, { onDelete: "set null" }),
  model: text().notNull(),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  /** Duration in milliseconds. Nullable for endpoints that don't track it. */
  duration: integer(),
  logged: boolean().notNull().default(false),
  /** Node that served the request. Null for rows that predate attribution and for
   * requests that failed before a node was selected. */
  nodeId: uuid("node_id").references(() => aiNodeT.id, { onDelete: "set null" }),
  /** Credential an external deployment served the request with. Null for requests served by the cluster. */
  credentialId: uuid("credential_id").references(() => deploymentExternalCredentialT.id, { onDelete: "set null" }),
  /** False for failed requests. Filter on it to count calls, not to sum tokens: failed requests can carry tokens. */
  success: boolean().notNull().default(true),
  /** Catalog type of the model, which decides what inputTokens and outputTokens count. Null when the catalog entry was unavailable. */
  modelType: modelTypeEnum("model_type"),
  createdAt,
}, table => [
  index("usage_event_organization_id_created_at_idx").on(table.organizationId, table.createdAt),
  index("usage_event_created_at_idx").on(table.createdAt),
  index("usage_event_api_key_id_created_at_idx").on(table.apiKeyId, table.createdAt),
  index("usage_event_node_id_created_at_idx").on(table.nodeId, table.createdAt),
  index("usage_event_credential_id_created_at_idx").on(table.credentialId, table.createdAt).where(sql`${table.credentialId} IS NOT NULL`),
]);

/** A media object (an image or audio clip) referenced from message payloads via xinity-media://{sha256} URLs. */
export const mediaObjectT = callDataSchema.table("media_object", {
  id: uuid().primaryKey().defaultRandom(),
  /** Hex-encoded SHA-256 of the raw bytes. Used as the xinity-media:// URL identifier. */
  sha256: text().notNull(),
  mimeType: text("mime_type").notNull(),
  /** Original source URL if the image came from an external URL. Null for data URIs. */
  originalUrl: text("original_url"),
  /** Null when the object lives in `bytes` instead. */
  s3Bucket: text("s3_bucket"),
  /** S3 object key, formatted as {organizationId}/{sha256} */
  s3Key: text("s3_key"),
  /** Holds the object when no S3 bucket is configured, so inline media still survives. */
  bytes: bytea(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organizationT.id, { onDelete: "cascade" }),
  /** Size in bytes */
  size: integer().notNull(),
  createdAt,
  updatedAt,
}, table => [
  uniqueIndex("media_object_organization_id_sha256_idx").on(table.organizationId, table.sha256),
  index("media_object_organization_id_idx").on(table.organizationId),
]);

/** Nil UUID used as sentinel for "no application" in summary composite key. */
export const NIL_APP_UUID = "00000000-0000-0000-0000-000000000000";

/** Daily usage summary. Produced by rolling up old usageEvent rows. */
// organizationId, applicationId, and apiKeyId should have foreign key references,
// but they are part of the composite PK (NOT NULL) and the desired onDelete behavior is "set null".
export const usageSummaryT = callDataSchema.table("usage_summary", {
  date: date().notNull(),
  organizationId: text("organization_id").notNull(),
  applicationId: uuid("application_id").notNull().default(NIL_APP_UUID),
  apiKeyId: uuid("api_key_id").notNull(),
  model: text().notNull(),
  modelType: modelTypeEnum("model_type"),
  totalCalls: integer("total_calls").notNull().default(0),
  loggedCalls: integer("logged_calls").notNull().default(0),
  inputTokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
  outputTokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
  /** Total duration in milliseconds. Nullable for summaries created before this column existed. */
  totalDuration: bigint("total_duration", { mode: "number" }).default(0),
}, table => [
  primaryKey({ columns: [table.date, table.organizationId, table.applicationId, table.apiKeyId, table.model] }),
  index("usage_summary_organization_id_idx").on(table.organizationId),
  index("usage_summary_organization_id_date_idx").on(table.organizationId, table.date),
]);
