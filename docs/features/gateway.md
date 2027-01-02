# Gateway

The API gateway is the public entry point for all inference requests. It provides an OpenAI-compatible API, routes traffic across inference nodes, records usage, and exposes Prometheus metrics.

For configuration and development setup, see the [gateway README](../../packages/xinity-ai-gateway/README.md). For endpoint-level API documentation, see the live reference at `https://your-gateway/docs`.

## Cache

The gateway caches API keys, application lookups, completed responses and load-balancer state. Without `REDIS_URL` it keeps them in its own process, which is all a single gateway needs.

Several gateways work without Redis too, since each one drops stale entries when the database changes and falls back to the database for anything it has not seen. What Redis adds is one cache shared between them: connection counts and round-robin turns then cover all traffic instead of each gateway's share, and a warm entry on one gateway is warm on all of them.

## Load Balancing

Three strategies are available, configured via `LOAD_BALANCE_STRATEGY` (default: `least-connections`):

| Strategy | Behavior |
|---|---|
| `least-connections` | Picks the node with the fewest in-flight requests (tracked in the cache). Falls back to random on cache errors. |
| `round-robin` | Atomic counter per model in the cache, rotating through nodes. Falls back to random on cache errors. |
| `random` | Uniform random selection. |

Only nodes with a ready installation of the model are candidates. A request for a known model with no ready node gets `503`, while an unknown model gets `404`.

Each vLLM installation takes as many requests as it runs at once, plus a short queue. A request for a full installation goes to another one serving the model, and once every one of them is full the gateway answers `503` with `Retry-After: 1`. All gateway instances share the count through Redis. While Redis is unreachable, requests are not limited.

### Prefix-cache affinity

For `least-connections` and `random`, the gateway hashes conversation message prefixes and stores the mapping in the cache for 5 minutes. Repeat conversations are routed to the same node when possible, improving KV cache hit rates on the inference engine. This means `random` does use the cache whenever prefix-cache affinity data exists, despite otherwise being the only strategy with no cached state (no counters or connection gauges).

With `least-connections`, the affinity hint is only honored if the hinted node's connection count is within 2 of the least-loaded node.

### Observability

The gateway exposes per-decision load-balancer metrics (candidate host count, selection reason, in-flight connections, canary split, canary fallback, prefix-affinity outcome, cache fallbacks) via Prometheus, visualized in the "Load Balancing" row of the Xinity Gateway Grafana dashboard. See [Monitoring](monitoring.md#gateway-metrics) for the full metric list.

## Canary Deployments

A canary deployment names two models: the canary (`specifier`) and the model it replaces (`earlySpecifier`). `progress` is the share of traffic the canary gets. When one side has no ready hosts, its share is served by the other side, so a canary that is still downloading does not fail requests.

| Mode | How it works |
|---|---|
| **Manual** | Progress stays at the configured value until changed. |
| **Time-based** | Progress interpolates linearly from the starting value toward (but capped at) 99 over a configured time window. Once the window truly expires, progress jumps to 100 and all traffic moves to the canary. |

Canary deployments are configured through the [dashboard's Model Hub](dashboard.md#model-hub).

## External Deployments

An external deployment forwards its requests to an endpoint outside the cluster, under the model name that endpoint expects. The gateway forwards every request the endpoint's API offers and leaves it to the endpoint to refuse what its model cannot do.

Requests take turns over the deployment's keys. When the endpoint refuses a key, the gateway tries the next one before anything reaches the caller, and the refused key rests:

| Endpoint answers | The key rests for |
|---|---|
| `429` (rate limited) | as long as the endpoint's `Retry-After` asks, or 30 seconds without one |
| `401`, `403` (refused) or `402` (out of quota) | 5 minutes |

A key that rests is tried again once its rest ends. While every key rests, callers get `429` with a `Retry-After` for the soonest one. A request to a deployment whose endpoint the [egress policy](instance-administration.md#egress-policy) does not allow gets `403`. A realtime session stays on the key it started with.

## Request Recording

Usage is recorded for every call: model, duration, token counts, API key, application and organization. The call's content, meaning its input and output messages, is recorded only on the endpoints below.

A call that does not finish normally is still recorded. On `/v1/chat/completions` and `/v1/completions`, a stream that the client aborts is recorded with the tokens that the backend reported until the abort. A stream that ends without `[DONE]` is recorded as a failed call, with its tokens. A call that the client aborts before the response starts is recorded with 0 tokens. On `ollama`, which does not report usage on each chunk, an aborted stream is recorded with 0 tokens. The dashboard counts only successful calls, but its token totals include the tokens of failed calls.

| Endpoint | Content recorded |
|---|---|
| `/v1/chat/completions` | Yes |
| `/v1/completions` | Yes |
| `/v1/responses` | Yes |
| `/v1/embeddings` | No |
| `/v1/rerank` | No |
| `/v1/audio/transcriptions` | No |
| `/v1/realtime` | No |
| `/v1/images/generations` | Yes |
| `/v1/images/edits` | Yes |

On the endpoints that record content, two controls decide whether a call is recorded:

- Per key: the `collectData` flag on the API key, set in the dashboard, is the default for its calls.
- Per request: `"store"` in the request body overrides the key's flag for that call. `"store": false` keeps the call out of the record, and `"store": true` records it even when the key's flag is off.

A key can also enforce its flag. The `store` field of its requests is then ignored, and the key's flag decides every call.

The image endpoints take no `store`, so the key's flag alone decides. A recorded image call keeps its prompt, its input and generated images, and the settings it ran with.

## API Key Expiry

An API key can carry an expiry. From that moment on, the gateway refuses its requests with `401` and the message `API Key has expired`.

## Responses API

The gateway implements the OpenAI Responses API at `/v1/responses`:

- Streaming and non-streaming modes.
- Background execution (returns 202 immediately, stores the result in the cache).
- Conversation continuity via `previous_response_id`.
- Built-in `web_search` tool (supports Google, Bing, Brave, Tavily, Serper, and SearXNG) and `web_fetch` tool with SSRF protection.
- Function tools (model calls them, client receives the calls and can continue via `previous_response_id`).
- Structured output via `text.format` (json_object, json_schema).
- Reasoning effort control via `reasoning.effort`.

Completed responses are cached with a configurable TTL (default: 1 hour). A response that is not recorded, whether by `"store": false` or by its key, exists only in this cache. This includes background and deep research responses. It can be retrieved until the TTL runs out, but not continued with `previous_response_id`. The client sends the full conversation instead.

## Image Generation

The gateway serves image models in the OpenAI format: `/v1/images/generations` creates images from a prompt, and `/v1/images/edits` changes input images by a prompt. Each model runs at the steps and guidance its publisher recommends. The settings a model lets requests change, such as `seed` or `num_inference_steps`, are listed with the model in the catalog.

- `response_format`: `b64_json` (default) returns the image in the response. `url` returns a link to the gateway, which serves the image for one hour.
- `mask` (edits only): a PNG with an alpha channel, the size of the first input image and at most `MAX_IMAGE_PIXELS` pixels (default 178,956,970, the same as vLLM). Its fully transparent pixels mark the area to change. Only models that support masks accept it.
- `n`: up to 10 images per request. Some models generate only one.
- Streaming (`stream`, `partial_images`) is not supported.

Image calls are counted in usage with their model type and kept out of the token totals.

## Deep Research

The Responses API (`POST /v1/responses`) supports a deep research mode. Appending `-deep-research` to the model name activates a multi-step research agent. For example, requesting `llama-3.1-70b-instruct-deep-research` runs research using `llama-3.1-70b-instruct` as the underlying model. This suffix is only recognized by the Responses API.

Deep research always runs in background mode (returns 202 regardless of the `background` field). The model is given `web_search` and `web_fetch` tools and a system prompt that instructs it to break the query into sub-questions, search for sources, fetch full pages, cross-reference claims, and produce a cited report.

### Prerequisites

Web search must be configured (`WEB_SEARCH_PROVIDER` + `WEB_SEARCH_CREDENTIAL`) and the [egress policy](instance-administration.md#egress-policy) must not be Off. The model must support tool calling.

To use [Parallel](https://docs.parallel.ai/integrations/mcp/quickstart) without an API key or a self-hosted search engine, set both variables on the gateway and restart it.

```dotenv
WEB_SEARCH_PROVIDER=parallel
WEB_SEARCH_CREDENTIAL=https://mcp.parallel.ai/mcp?tools=web_search
```

The credential field accepts only this public URL for Parallel. Configure it on the gateway, outside the dashboard. The gateway sends each search query, which may contain details from the original request, to Parallel's hosted MCP server. It identifies itself as `xinity-ai-gateway/<version>` for aggregate usage measurement. It sends no API key, user identifier or chat history.

Anonymous searches are free and rate-limited. Deep research can issue several searches per report. The gateway limits the returned sources locally and reports rate limits without switching to a paid service. To switch back, restore your previous settings and restart. To disable search, unset both variables and any legacy `WEB_SEARCH_ENGINE_URL`, then restart.

### Polling and cancellation

Poll for results with `GET /v1/responses/{id}`. The response object is updated incrementally as the research progresses: each completed tool call appears in the `output` array before the final text is ready.

Cancel a running research session with `POST /v1/responses/{id}/cancel`. The generation stops at the next step boundary (the current LLM call or tool execution finishes before stopping).

### Custom instructions

Pass an `instructions` field in the request body to append guidance to the research system prompt (e.g., "Focus on sources from 2024" or "Write the report in German").

### Context compaction

Long research sessions can exceed the model's context window. When accumulated token usage crosses a configurable fraction of the context limit (`DEEP_RESEARCH_COMPACTION_THRESHOLD`, default: 0.70), the gateway summarizes the conversation so far and replaces the message history with the summary. Research then continues from the summary with a fresh context budget. The `usage` of the finished response includes the compaction calls. Usage recording counts each compaction call as its own call, so the usage of the research run itself does not include them again.

### Configuration

| Variable | Default | Description |
|---|---|---|
| `DEEP_RESEARCH_MAX_STEPS` | `30` | Maximum tool-call loop iterations per research request |
| `DEEP_RESEARCH_COMPACTION_THRESHOLD` | `0.70` | Fraction of model context window at which compaction triggers |

## Image Storage

When S3 is configured, images in chat requests are uploaded to S3, deduplicated by SHA-256, and stored as compact references in the database. External image URLs are fetched and converted to data URIs before forwarding to inference nodes (which may not have internet access). Content type is not validated; any image is accepted up to `MAX_MEDIA_SIZE_MB` (default 40 MB).

## TLS

The gateway supports TLS termination on its listen socket (`XINITY_TLS_CERT` / `XINITY_TLS_KEY`) and custom CA certificates for verifying connections to TLS-enabled daemons (`XINITY_INFERENCE_CA`). Per-node TLS is tracked in the database, and the gateway automatically uses the correct protocol per node.

## Backend Timeout

`BACKEND_TIMEOUT_MS` (default: 5 minutes) controls how long the gateway waits for the inference backend. For streaming requests, it acts as an idle timeout (reset on each chunk). For non-streaming requests, it acts as a wall-clock deadline. Client disconnects abort the backend call immediately in both cases.

While a stream waits on a quiet backend, the gateway sends an SSE comment (`: keepalive`) after every 15 seconds without output, so clients and proxies do not close a connection that is only quiet. SSE clients, the OpenAI SDKs included, ignore comment lines.

When a chat completion, completion, or transcription stream fails partway (the backend timed out, became unreachable, or ended before finishing), the stream ends with an error event in the format the OpenAI SDKs raise as an `APIError`, `data: {"error": {"message": ..., "type": ...}}`, followed by `data: [DONE]`. A timeout carries the type `timeout_error`.

## Prometheus Metrics

See [Monitoring](monitoring.md) for the full metrics reference. The gateway exposes request counts, latency histograms, time-to-first-token, token counts, generation throughput, backend errors, and client disconnects at `/metrics`.
