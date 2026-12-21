import { logChatSync, logChatStream, type ChatSyncData, type ChatStreamData } from "../callLogger";
import { recordTokenUsage, recordModelRequest } from "../metrics";
import { recordUsageEvent } from "../usageRecorder";
import type { AuthResult } from "./auth";
import type { ApiCallInputMessage, InferenceEndpoint } from "common-db";
import type { ModelType } from "common-env/model-catalog";
import { rootLogger } from "../logger";
import { usageAttribution, type ForwardTarget } from "./forward-target";

const log = rootLogger.child({ name: "usage" });

export type UsageData = {
  inputTokens?: number;
  outputTokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
};

function normalizeInputTokens(usage: UsageData): number {
  return usage.inputTokens ?? usage.prompt_tokens ?? 0;
}

function normalizeOutputTokens(usage: UsageData): number {
  return usage.outputTokens ?? usage.completion_tokens ?? 0;
}

/**
 * The single answer to whether a call gets logged. Both the media store and the usage recorder ask,
 * and they must agree: images skipped for a call that then logs would leave the conversation with
 * references to pictures that were never stored.
 */
export function callWillBeLogged(auth: AuthResult, logCalls?: boolean): boolean {
  return logCalls ?? auth.collectData;
}

// Only for the client's `store` field: internal `logCalls: false` (embeddings, compaction steps)
// must stay unlogged on a key that enforces logging, so this cannot live in callWillBeLogged.
export function requestedStore(auth: AuthResult, store: boolean | undefined): boolean | undefined {
  return auth.enforceCollectData ? auth.collectData : store;
}

export type RecordUsageContext = {
  usage: UsageData | null | undefined;
  auth: AuthResult;
  modelInfo: { specifier: string; target?: ForwardTarget; type?: ModelType };
  callStartTime: number;
  logCalls?: boolean;
  deployment?: string;
};

export const recordUsage = ({
  usage,
  auth,
  modelInfo,
  callStartTime,
  logCalls,
  deployment,
}: RecordUsageContext): boolean => {
  const durationMs = Date.now() - callStartTime;
  const tokens = usage && { inputTokens: normalizeInputTokens(usage), outputTokens: normalizeOutputTokens(usage) };
  recordTokenUsage(modelInfo.specifier, auth.keyId, auth.orgId, tokens, { deployment, durationMs });
  recordModelRequest(modelInfo.specifier, true, auth.keyId, auth.orgId);

  const shouldLog = callWillBeLogged(auth, logCalls);

  recordUsageEvent({
    organizationId: auth.orgId,
    applicationId: auth.applicationId,
    apiKeyId: auth.keyId,
    model: modelInfo.specifier,
    ...(tokens ?? { inputTokens: 0, outputTokens: 0 }),
    duration: durationMs,
    logged: shouldLog,
    ...usageAttribution(modelInfo.target),
    success: true,
    modelType: modelInfo.type ?? null,
  });

  return shouldLog;
};

export type FailedRequestContext = {
  auth: AuthResult;
  modelInfo: { specifier: string; target?: ForwardTarget; type?: ModelType };
  callStartTime: number;
};

export function recordFailedRequest({ auth, modelInfo, callStartTime }: FailedRequestContext, usage?: UsageData | null): void {
  const tokens = usage
    ? { inputTokens: normalizeInputTokens(usage), outputTokens: normalizeOutputTokens(usage) }
    : { inputTokens: 0, outputTokens: 0 };
  if (usage) {
    recordTokenUsage(modelInfo.specifier, auth.keyId, auth.orgId, tokens);
  }
  recordModelRequest(modelInfo.specifier, false, auth.keyId, auth.orgId);
  recordUsageEvent({
    organizationId: auth.orgId,
    applicationId: auth.applicationId,
    apiKeyId: auth.keyId,
    model: modelInfo.specifier,
    ...tokens,
    duration: Date.now() - callStartTime,
    logged: false,
    ...usageAttribution(modelInfo.target),
    success: false,
    modelType: modelInfo.type ?? null,
  });
}

/** What every surface hands to `logChatUsage`, whichever endpoint served the call. */
export type CallLogFields = {
  readonly auth: AuthResult;
  readonly modelInfo: { model: string; specifier: string; target?: ForwardTarget };
  readonly publicSpecifier: string;
  readonly endpoint: InferenceEndpoint;
  readonly inferenceCallId?: string | null;
  readonly inputMessages: ApiCallInputMessage[];
  readonly callStartTime: number;
  readonly logCalls?: boolean;
  readonly metadata?: Record<string, unknown>;
};

export type UsageLogContext = CallLogFields & { usage: UsageData | null | undefined } & (
  | { stream: true; outputData: ChatStreamData }
  | { stream: false; outputData: ChatSyncData }
);

export const logChatUsage = ({
  usage,
  outputData,
  stream,
  auth,
  modelInfo,
  publicSpecifier,
  endpoint,
  inferenceCallId,
  inputMessages,
  callStartTime,
  logCalls,
  metadata,
}: UsageLogContext) => {
  const shouldLog = recordUsage({ usage, auth, modelInfo, callStartTime, logCalls, deployment: publicSpecifier });
  if (!shouldLog) {
    return;
  }

  const commonFields = {
    keyId: auth.keyId,
    applicationId: auth.applicationId,
    organizationId: auth.orgId,
    publicSpecifier,
    servedModel: modelInfo.model,
    endpoint,
    inferenceCallId,
    durationInMS: Date.now() - callStartTime,
    inputMessages,
    metadata,
  };

  if (stream) {
    logChatStream({ ...commonFields, data: outputData }).catch((err) => {
      log.error({ err }, "logChatStream error");
    });
  } else {
    logChatSync({ ...commonFields, data: outputData }).catch((err) => {
      log.error({ err }, "logChatSync error");
    });
  }
};
