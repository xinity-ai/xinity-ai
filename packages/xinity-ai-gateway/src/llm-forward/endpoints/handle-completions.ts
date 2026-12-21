import { z } from "zod";
import { errorResponse, resolveRequestParams } from "../util";
import { withEndpointGuards } from "../endpoint-guards";
import { BackendCompletionChunkSchema } from "../backend-schemas";
import type { ApiCallInputMessage } from "common-db";
import { rootLogger } from "../../logger";
import { config } from "../../config";
import { createIdleTimeout } from "../backend-fetch";
import { forwardPostJson, streamOptions } from "../forward-target";
import {
  forwardOpenAIResponse,
  type NonStreamSpec,
  type StreamSpec,
} from "../openai-forward";
import { requestedStore } from "../usage";

const log = rootLogger.child({ name: "handle-completions" });

export const CompletionBodySchema = z.looseObject({
  model: z.string(),
  prompt: z.union([z.string(), z.array(z.string())]).optional(),
  max_tokens: z.number().optional(),
  temperature: z.number().optional(),
  top_p: z.number().optional(),
  frequency_penalty: z.number().optional(),
  presence_penalty: z.number().optional(),
  stream: z.boolean().optional().default(false),
  stream_options: z.object({ include_usage: z.boolean().optional() }).optional(),
  seed: z.number().optional(),
  logprobs: z.number().optional(),
  stop: z.union([z.string(), z.array(z.string())]).optional(),
  store: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
});

function normalizePrompt(prompt: string | string[] | undefined): string | null {
  if (typeof prompt === "string") {
    return prompt;
  }
  if (Array.isArray(prompt)) {
    return prompt.join("\n");
  }
  return null;
}

type CompletionAcc = {
  content: string;
  finish_reason?: string | null;
};

const completionStreamSpec: StreamSpec<z.infer<typeof BackendCompletionChunkSchema>, CompletionAcc> = {
  chunkSchema: BackendCompletionChunkSchema,
  initAcc: () => ({ content: "" }),
  applyChoice: (acc, choice) => {
    acc.content += choice.text ?? "";
    if (choice.finish_reason) {
      acc.finish_reason = choice.finish_reason;
    }
  },
  toLogEntry: (acc, index, model) => ({
    model,
    choices: [{
      index,
      delta: { role: "assistant", content: acc.content },
      finish_reason: acc.finish_reason ?? null,
    }],
  }),
};

export const CompletionSyncChoiceSchema = z.looseObject({
  index: z.number(),
  text: z.string(),
  finish_reason: z.string().nullable().optional(),
});

const completionNonStreamSpec: NonStreamSpec<z.infer<typeof CompletionSyncChoiceSchema>> = {
  choicesSchema: z.array(CompletionSyncChoiceSchema),
  toLogOutput: (choices, model) => ({
    model,
    choices: choices.map((ch) => ({
      index: ch.index,
      message: { role: "assistant", content: ch.text },
    })),
  }),
};

export const handleCompletion = withEndpointGuards({
  modelTypes: ["chat"],
  operation: "completions",
  bodySchema: CompletionBodySchema,
  log,
  method: "POST",
  handler: async ({ auth, body, rawBody, modelInfo, originalModel, req }) => {
    const promptText = normalizePrompt(body.prompt);
    if (!promptText) {
      return errorResponse("Missing or empty 'prompt' field", 400);
    }

    const callStartTime = Date.now();

    const inputMessages: ApiCallInputMessage[] = [{ role: "user", content: promptText }];
    const logFields = {
      auth,
      modelInfo,
      publicSpecifier: originalModel,
      endpoint: "completions" as const,
      inputMessages,
      callStartTime,
      logCalls: requestedStore(auth, body.store),
      metadata: body.metadata ?? undefined,
    };

    const fetchBody: Record<string, unknown> = {
      model: modelInfo.model,
      prompt: promptText,
      max_tokens: body.max_tokens,
      temperature: body.temperature,
      top_p: body.top_p,
      frequency_penalty: body.frequency_penalty,
      presence_penalty: body.presence_penalty,
      seed: body.seed,
      logprobs: body.logprobs,
      stop: body.stop,
      stream: body.stream,
    };
    Object.assign(fetchBody, resolveRequestParams(rawBody, modelInfo));
    // After the merge, so a model's request params cannot turn off the usage that recording needs.
    if (body.stream) {
      fetchBody.stream_options = streamOptions(modelInfo.target);
    }

    const idle = body.stream ? createIdleTimeout() : undefined;
    const timeoutSignal = idle?.signal ?? AbortSignal.timeout(config.inference.backendTimeoutMs());
    const signal = AbortSignal.any([req.signal, timeoutSignal]);

    const backendResponse = await forwardPostJson(modelInfo.target, "/v1/completions", fetchBody, signal).catch((err) => {
      idle?.clear();
      throw err;
    });

    return forwardOpenAIResponse({
      backendResponse,
      originalModel,
      stream: body.stream,
      includeUsage: body.stream_options?.include_usage === true,
      streamSpec: completionStreamSpec,
      nonStreamSpec: completionNonStreamSpec,
      logFields,
      route: modelInfo,
      log,
      onStreamChunk: idle?.reset,
      onStreamEnd: idle?.clear,
    });
  },
});
