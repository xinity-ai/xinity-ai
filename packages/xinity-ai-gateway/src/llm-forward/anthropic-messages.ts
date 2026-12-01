import { readSSEStream } from "./sse";

// Speaks the Anthropic Messages API for an OpenAI chat completion. Fields with no counterpart there
// (seed, penalties, logprobs, json_object) are dropped, and the upstream refuses what its model cannot do.

export const ANTHROPIC_VERSION = "2023-06-01";
export const DEFAULT_MAX_TOKENS = 16_000;

type Json = Record<string, unknown>;
type Block = Json;
type AnthropicMessage = { role: "user" | "assistant"; content: Block[] };

type Refusal = { refusal: string };

const refuse = (refusal: string): never => {
  throw { refusal } satisfies Refusal;
};

const isRefusal = (value: unknown): value is Refusal => typeof (value as Partial<Refusal> | null)?.refusal === "string";

const asObject = (value: unknown): Json => (value && typeof value === "object" ? (value as Json) : {});

function textOf(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content.flatMap((part) => {
    const { type, text, refusal } = asObject(part);
    if (type === "text" && typeof text === "string") {
      return [text];
    }
    return type === "refusal" && typeof refusal === "string" ? [refusal] : [];
  }).join("\n");
}

function imageBlock(url: string): Block {
  const dataUri = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  return dataUri
    ? { type: "image", source: { type: "base64", media_type: dataUri[1], data: dataUri[2] } }
    : { type: "image", source: { type: "url", url } };
}

const USER_PARTS: Record<string, (part: Json) => Block> = {
  text: (part) => ({ type: "text", text: String(part.text ?? "") }),
  image_url: (part) => imageBlock(String(asObject(part.image_url).url ?? "")),
  input_audio: () => refuse("The Anthropic API does not take audio input"),
};

function userBlocks(content: unknown): Block[] {
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  return (Array.isArray(content) ? content : []).map((part) => {
    const object = asObject(part);
    const toBlock = USER_PARTS[String(object.type)] ?? refuse(`The Anthropic API does not take ${String(object.type)} content parts`);
    return toBlock(object);
  });
}

function toolUseBlock(call: unknown): Block {
  const { id, function: fn } = asObject(call);
  const { name, arguments: args } = asObject(fn);
  let input: unknown;
  try {
    input = JSON.parse(typeof args === "string" && args.trim() ? args : "{}");
  } catch {
    refuse(`The arguments of tool call ${String(id)} are not valid JSON`);
  }
  return { type: "tool_use", id, name, input };
}

const MESSAGE_ROLES: Record<string, (message: Json) => AnthropicMessage | null> = {
  user: (message) => ({ role: "user", content: userBlocks(message.content) }),
  assistant: (message) => {
    const text = textOf(message.content);
    const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const content = [...(text ? [{ type: "text", text }] : []), ...calls.map(toolUseBlock)];
    return content.length > 0 ? { role: "assistant", content } : null;
  },
  tool: (message) => ({
    role: "user",
    content: [{ type: "tool_result", tool_use_id: message.tool_call_id, content: textOf(message.content) }],
  }),
};

// The API takes system text at the top, so system and developer messages join it in order.
const SYSTEM_ROLES = ["system", "developer"];

function conversation(messages: Json[]): { system: string; messages: AnthropicMessage[] } {
  const system: string[] = [];
  const merged: AnthropicMessage[] = [];
  for (const message of messages) {
    const role = String(message.role);
    if (SYSTEM_ROLES.includes(role)) {
      system.push(textOf(message.content));
      continue;
    }
    const toMessage = MESSAGE_ROLES[role] ?? refuse(`The Anthropic API has no ${role} messages`);
    const next = toMessage(message);
    if (!next) {
      continue;
    }
    // Tool results and the user text after them belong in one user turn.
    const last = merged.at(-1);
    if (last?.role === next.role) {
      last.content.push(...next.content);
    } else {
      merged.push(next);
    }
  }
  return { system: system.filter(Boolean).join("\n\n"), messages: merged };
}

const TOOL_CHOICES: Record<string, Json> = { auto: { type: "auto" }, none: { type: "none" }, required: { type: "any" } };

function toolChoice(choice: unknown, parallel: unknown): Json | undefined {
  const named = asObject(asObject(choice).function).name;
  const base = typeof choice === "string"
    ? TOOL_CHOICES[choice]
    : typeof named === "string" ? { type: "tool", name: named } : undefined;
  if (parallel !== false) {
    return base;
  }
  return { ...(base ?? { type: "auto" }), disable_parallel_tool_use: true };
}

const EFFORTS: Record<string, string> = { none: "low", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };

function outputConfig(body: Json): Json | undefined {
  const effort = typeof body.reasoning_effort === "string" ? EFFORTS[body.reasoning_effort] : undefined;
  const format = asObject(body.response_format);
  const schema = format.type === "json_schema" ? asObject(format.json_schema).schema : undefined;
  const config = {
    ...(effort ? { effort } : {}),
    ...(schema ? { format: { type: "json_schema", schema } } : {}),
  };
  return Object.keys(config).length > 0 ? config : undefined;
}

export function toMessagesRequest(body: Json): { request: Json } | Refusal {
  try {
    return { request: messagesRequest(body) };
  } catch (err) {
    if (isRefusal(err)) {
      return err;
    }
    throw err;
  }
}

function messagesRequest(body: Json): Json {
  if (typeof body.n === "number" && body.n > 1) {
    refuse("The Anthropic API returns one choice per request");
  }
  const { system, messages } = conversation(Array.isArray(body.messages) ? body.messages.map(asObject) : []);
  const tools = Array.isArray(body.tools)
    ? body.tools.map((tool) => {
      const fn = asObject(asObject(tool).function);
      return {
        name: fn.name,
        ...(fn.description ? { description: fn.description } : {}),
        input_schema: fn.parameters ?? { type: "object" },
        ...(fn.strict === true ? { strict: true } : {}),
      };
    })
    : undefined;
  const stop = typeof body.stop === "string" ? [body.stop] : body.stop;
  const request: Json = {
    model: body.model,
    max_tokens: body.max_tokens ?? DEFAULT_MAX_TOKENS,
    ...(system ? { system } : {}),
    messages,
    ...(tools && tools.length > 0 ? { tools } : {}),
    tool_choice: toolChoice(body.tool_choice, body.parallel_tool_calls),
    stop_sequences: Array.isArray(stop) && stop.length > 0 ? stop : undefined,
    temperature: body.temperature,
    top_p: body.top_p,
    output_config: outputConfig(body),
    stream: body.stream === true ? true : undefined,
  };
  return Object.fromEntries(Object.entries(request).filter(([, value]) => value !== undefined));
}

export const FINISH_REASONS: Record<string, string> = {
  end_turn: "stop",
  stop_sequence: "stop",
  pause_turn: "stop",
  max_tokens: "length",
  model_context_window_exceeded: "length",
  tool_use: "tool_calls",
  refusal: "content_filter",
};

export function openAIUsage(usage: unknown): Json {
  const { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens } = asObject(usage);
  const cached = Number(cache_read_input_tokens ?? 0);
  const prompt = Number(input_tokens ?? 0) + cached + Number(cache_creation_input_tokens ?? 0);
  const completion = Number(output_tokens ?? 0);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: cached },
  };
}

export function fromMessagesResponse(message: Json): Json {
  const blocks = Array.isArray(message.content) ? message.content.map(asObject) : [];
  const text = blocks.filter((block) => block.type === "text").map((block) => String(block.text ?? "")).join("");
  const reasoning = blocks.filter((block) => block.type === "thinking").map((block) => String(block.thinking ?? "")).join("");
  const toolCalls = blocks.filter((block) => block.type === "tool_use").map((block) => ({
    id: block.id,
    type: "function",
    function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
  }));
  return {
    id: message.id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: message.model,
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: text || null,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: FINISH_REASONS[String(message.stop_reason)] ?? "stop",
      logprobs: null,
    }],
    usage: openAIUsage(message.usage),
  };
}

export function openAIError(body: unknown, status: number): Json {
  const { type, message } = asObject(asObject(body).error);
  return {
    error: {
      message: typeof message === "string" ? message : `The upstream API answered with HTTP ${status}`,
      type: typeof type === "string" ? type : "upstream_error",
      param: null,
      code: null,
    },
  };
}

type StreamState = { id: string; model: string; created: number; toolIndex: Map<number, number>; usage: Json; stopped: boolean };

function streamChunk(state: StreamState, delta: Json, finishReason: string | null = null): Json {
  return {
    id: state.id,
    object: "chat.completion.chunk",
    created: state.created,
    model: state.model,
    choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }],
  };
}

const STREAM_DELTAS: Record<string, (delta: Json, blockIndex: number, state: StreamState) => Json[]> = {
  text_delta: (delta, _index, state) => [streamChunk(state, { content: String(delta.text ?? "") })],
  thinking_delta: (delta, _index, state) => [streamChunk(state, { reasoning_content: String(delta.thinking ?? "") })],
  input_json_delta: (delta, blockIndex, state) => [
    streamChunk(state, { tool_calls: [{ index: state.toolIndex.get(blockIndex) ?? 0, function: { arguments: String(delta.partial_json ?? "") } }] }),
  ],
};

const STREAM_EVENTS: Record<string, (event: Json, state: StreamState) => Json[]> = {
  message_start: (event, state) => {
    const message = asObject(event.message);
    state.id = String(message.id ?? "");
    state.model = String(message.model ?? "");
    state.usage = asObject(message.usage);
    return [streamChunk(state, { role: "assistant", content: "" })];
  },
  content_block_start: (event, state) => {
    const block = asObject(event.content_block);
    if (block.type !== "tool_use") {
      return [];
    }
    const index = state.toolIndex.size;
    state.toolIndex.set(Number(event.index), index);
    return [streamChunk(state, { tool_calls: [{ index, id: block.id, type: "function", function: { name: block.name, arguments: "" } }] })];
  },
  content_block_delta: (event, state) => {
    const delta = asObject(event.delta);
    return STREAM_DELTAS[String(delta.type)]?.(delta, Number(event.index), state) ?? [];
  },
  message_delta: (event, state) => {
    state.usage = { ...state.usage, ...asObject(event.usage) };
    return [streamChunk(state, {}, FINISH_REASONS[String(asObject(event.delta).stop_reason)] ?? "stop")];
  },
  message_stop: (_event, state) => {
    state.stopped = true;
    return [{ id: state.id, object: "chat.completion.chunk", created: state.created, model: state.model, choices: [], usage: openAIUsage(state.usage) }];
  },
  error: (event) => [openAIError(event, 500)],
};

// Without message_stop the stream ends without [DONE], which the gateway reports as truncated.
export function toChatCompletionStream(upstream: Response): Response {
  const state: StreamState = { id: "", model: "", created: Math.floor(Date.now() / 1000), toolIndex: new Map(), usage: {}, stopped: false };
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const event of readSSEStream(upstream)) {
          const json = parsedEvent(event.data);
          const chunks = json ? STREAM_EVENTS[String(json.type)]?.(json, state) ?? [] : [];
          for (const chunk of chunks) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
          }
        }
        if (state.stopped) {
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
    cancel() {
      void upstream.body?.cancel();
    },
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function parsedEvent(data: string): Json | null {
  try {
    return asObject(JSON.parse(data));
  } catch {
    return null;
  }
}
