import { z } from "zod";
import {
  errorResponse,
  extractAllowedRequestParams,
  modelLacksToolSupport,
  modelLacksVisionSupport,
} from "../util";
import { withEndpointGuards } from "../endpoint-guards";
import { BackendChatChunkSchema } from "../backend-schemas";
import type { ApiCallInputMessage } from "common-db";
import { rootLogger } from "../../logger";
import { config } from "../../config";
import { processMessageMedia, mediaStore, hasImageParts } from "../../media-store";
import { callWillBeLogged, requestedStore } from "../usage";
import { createIdleTimeout } from "../backend-fetch";
import { acceptsStructuredOutputs, forwardPostJson, streamOptions } from "../forward-target";
import {
  forwardOpenAIResponse,
  type NonStreamSpec,
  type StreamSpec,
} from "../openai-forward";

const log = rootLogger.child({ name: "handle-chatCompletion" });

const MessageToolCallSchema = z.looseObject({
  id: z.string(),
  type: z.literal("function", { error: "custom tool calls are not supported by the inference backends; use tool calls of type 'function'" }),
  function: z.looseObject({
    name: z.string(),
    arguments: z.string(),
  }),
});

export const ChatCompletionBodySchema = z.looseObject({
  model: z.string(),
  messages: z.array(z.looseObject({
    role: z.string(),
    content: z.unknown().optional(),
    tool_calls: z.array(MessageToolCallSchema).optional(),
    tool_call_id: z.string().optional(),
  }).refine(
    (m) => m.content !== undefined || m.tool_calls !== undefined,
    "content is required unless the message carries tool_calls",
  )),
  stream: z.boolean().optional().default(false),
  stream_options: z.object({ include_usage: z.boolean().optional() }).optional(),
  store: z.boolean().optional(),
  temperature: z.number().optional(),
  max_tokens: z.number().optional(),
  max_completion_tokens: z.number().optional(),
  stop: z.union([z.string(), z.array(z.string())]).optional(),
  n: z.int().min(1).optional(),
  top_p: z.number().optional(),
  frequency_penalty: z.number().optional(),
  presence_penalty: z.number().optional(),
  seed: z.number().optional(),
  logprobs: z.boolean().optional(),
  top_logprobs: z.number().optional(),
  reasoning_effort: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
  response_format: z.object({
    type: z.enum(["text", "json_object", "json_schema"]),
    json_schema: z.object({
      name: z.string().optional(),
      schema: z.unknown().optional(),
    }).optional(),
  }).optional(),
  structured_outputs: z.record(z.string(), z.json().optional()).optional(),
  tools: z.array(z.looseObject({
    type: z.literal("function", { error: "custom tools are not supported by the inference backends; use tools of type 'function'" }),
    function: z.looseObject({
      name: z.string(),
      description: z.string().optional(),
      parameters: z.record(z.string(), z.unknown()).optional(),
      strict: z.boolean().optional(),
    }),
  })).optional(),
  tool_choice: z.union([
    z.enum(["auto", "none", "required"]),
    z.looseObject({
      type: z.literal("function"),
      function: z.looseObject({ name: z.string() }),
    }),
  ]).optional(),
});

type ToolCallAcc = {
  id?: string;
  type?: string;
  function: { name?: string; arguments: string };
};

type ChatAcc = {
  content: string;
  role: string;
  tool_calls?: ToolCallAcc[];
  /** Absent rather than empty: an empty key hashes differently from a missing one. */
  reasoning_content?: string;
  refusal?: string;
  finish_reason?: string | null;
};

const chatStreamSpec: StreamSpec<z.infer<typeof BackendChatChunkSchema>, ChatAcc> = {
  chunkSchema: BackendChatChunkSchema,
  initAcc: () => ({ content: "", role: "assistant" }),
  applyChoice: (acc, choice) => {
    if (typeof choice.delta.content === "string") {
      acc.content += choice.delta.content;
    }
    if (choice.delta.role) {
      acc.role = choice.delta.role;
    }
    if (Array.isArray(choice.delta.tool_calls)) {
      const calls = (acc.tool_calls ??= []);
      for (const fragment of choice.delta.tool_calls) {
        const existing = (calls[fragment.index] ??= { function: { arguments: "" } });
        if (fragment.id) existing.id = fragment.id;
        if (fragment.type) existing.type = fragment.type;
        if (fragment.function?.name) existing.function.name = fragment.function.name;
        if (typeof fragment.function?.arguments === "string") {
          existing.function.arguments += fragment.function.arguments;
        }
      }
    }
    const reasoning = choice.delta.reasoning_content ?? choice.delta.reasoning;
    if (typeof reasoning === "string") {
      acc.reasoning_content = (acc.reasoning_content ?? "") + reasoning;
    }
    if (typeof choice.delta.refusal === "string") {
      acc.refusal = (acc.refusal ?? "") + choice.delta.refusal;
    }
    if (choice.finish_reason) {
      acc.finish_reason = choice.finish_reason;
    }
  },
  toLogEntry: (acc, index, model) => ({
    model,
    choices: [{
      index,
      delta: {
        role: acc.role,
        content: acc.content,
        ...(acc.tool_calls ? { tool_calls: acc.tool_calls } : {}),
        ...(acc.reasoning_content !== undefined ? { reasoning_content: acc.reasoning_content } : {}),
        ...(acc.refusal !== undefined ? { refusal: acc.refusal } : {}),
      },
      finish_reason: acc.finish_reason ?? null,
    }],
  }),
  synthesizeFinal: (acc, index, template) => {
    if (acc.finish_reason != null) return null;
    if (!acc.tool_calls && acc.content === "") return null;
    return {
      id: template.id,
      object: template.object,
      created: template.created,
      model: template.model,
      choices: [{ index, delta: {}, finish_reason: acc.tool_calls ? "tool_calls" : "stop" }],
    };
  },
};

export const ChatSyncChoiceSchema = z.looseObject({
  index: z.number(),
  message: z.looseObject({
    role: z.string(),
    content: z.string().nullable().optional(),
    tool_calls: z.array(z.looseObject({
      id: z.string(),
      type: z.string(),
      function: z.looseObject({ name: z.string(), arguments: z.string() }),
    })).optional(),
  }),
  finish_reason: z.string().nullable().optional(),
});

const chatNonStreamSpec: NonStreamSpec<z.infer<typeof ChatSyncChoiceSchema>> = {
  choicesSchema: z.array(ChatSyncChoiceSchema),
  toLogOutput: (choices, model) => ({ model, choices }),
};

/**
 * What OpenAI lets each role carry. Parts only some backend understands stay out: vLLM's
 * `audio_url` and `video_url` for instance, would make the inference node fetch a URL the gateway never saw.
 */
const CHAT_PART_TYPES: Record<string, readonly string[]> = {
  user: ["text", "image_url", "input_audio"],
  assistant: ["text", "refusal"],
  system: ["text"],
  developer: ["text"],
  tool: ["text"],
};

function refuseChatContent(messages: Array<{ role: string; content?: unknown }>): string | null {
  for (const [messageIndex, message] of messages.entries()) {
    if (!Array.isArray(message.content)) {
      continue;
    }
    const allowed = CHAT_PART_TYPES[message.role] ?? ["text"];
    for (const [partIndex, part] of message.content.entries()) {
      const at = `messages[${messageIndex}].content[${partIndex}]`;
      // A serializer that failed to build a part writes null in its place, so point at where it was lost.
      if (typeof part !== "object" || part === null) {
        return `${at} is ${part === null ? "null" : typeof part}, expected a content part object`;
      }
      const type = (part as { type?: unknown }).type;
      if (type === "file") {
        return `${at}: file parts are not supported by the inference backends`;
      }
      if (typeof type !== "string" || !allowed.includes(type)) {
        return `${at}: ${String(type)} is not allowed in ${message.role} messages. Allowed: ${allowed.join(", ")}`;
      }
    }
  }
  return null;
}

export const handleChatCompletion = withEndpointGuards({
  modelTypes: ["chat"],
  operation: "chatCompletions",
  bodySchema: ChatCompletionBodySchema,
  log,
  handler: async ({ auth, body, rawBody, modelInfo, originalModel, req }) => {
    if (body.structured_outputs && !acceptsStructuredOutputs(modelInfo.target)) {
      return errorResponse("structured_outputs is only supported with the vLLM driver", 400);
    }

    const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
    if (hasTools && modelLacksToolSupport(modelInfo)) {
      return errorResponse("Model does not support tool use", 400);
    }

    const refusal = refuseChatContent(body.messages);
    if (refusal) {
      return errorResponse(refusal, 400);
    }
    if (modelLacksVisionSupport(modelInfo) && hasImageParts(body.messages as ApiCallInputMessage[])) {
      return errorResponse("Model does not accept images", 400);
    }

    const callStartTime = Date.now();
    const store = requestedStore(auth, body.store);
    const willLog = callWillBeLogged(auth, store);

    const { messagesForLLM, messagesForDB } = await processMessageMedia(
      body.messages as ApiCallInputMessage[],
      auth.orgId,
      mediaStore,
      willLog,
    );

    const fetchBody: Record<string, unknown> = {
      model: modelInfo.model,
      messages: messagesForLLM,
      stream: body.stream,
      temperature: body.temperature,
      // Sent under the older name, which every backend understands.
      max_tokens: body.max_completion_tokens ?? body.max_tokens,
      stop: body.stop,
      n: body.n,
      top_p: body.top_p,
      frequency_penalty: body.frequency_penalty,
      presence_penalty: body.presence_penalty,
      seed: body.seed,
      logprobs: body.logprobs,
      top_logprobs: body.top_logprobs,
      reasoning_effort: body.reasoning_effort,
      response_format: body.response_format,
      tools: body.tools,
      tool_choice: body.tool_choice,
    };
    if (body.structured_outputs) {
      fetchBody.structured_outputs = body.structured_outputs;
    }
    const extraParams = extractAllowedRequestParams(rawBody, modelInfo.requestParams);
    if (extraParams) {
      Object.assign(fetchBody, extraParams);
    }
    // After the merge, so a model's request params cannot turn off the usage that recording needs.
    if (body.stream) {
      fetchBody.stream_options = streamOptions(modelInfo.target);
    }

    const logFields = {
      auth,
      modelInfo,
      publicSpecifier: originalModel,
      endpoint: "chat_completions" as const,
      inputMessages: messagesForDB,
      callStartTime,
      logCalls: store,
      metadata: body.metadata ?? undefined,
    };

    const idle = body.stream ? createIdleTimeout() : undefined;
    const timeoutSignal = idle?.signal ?? AbortSignal.timeout(config.inference.backendTimeoutMs());
    const signal = AbortSignal.any([req.signal, timeoutSignal]);

    const backendResponse = await forwardPostJson(modelInfo.target, "/v1/chat/completions", fetchBody, signal).catch((err) => {
      idle?.clear();
      throw err;
    });

    return forwardOpenAIResponse({
      backendResponse,
      originalModel,
      stream: body.stream,
      includeUsage: body.stream_options?.include_usage === true,
      streamSpec: chatStreamSpec,
      nonStreamSpec: chatNonStreamSpec,
      logFields,
      route: modelInfo,
      log,
      onStreamChunk: idle?.reset,
      onStreamEnd: idle?.clear,
    });
  },
});
