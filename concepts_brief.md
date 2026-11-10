# Concepts Brief: Token Budgets for API Keys (GitHub issue #126)

**Author:** Ahmed Djalal HACINI
**Date:** 2026-11-02

---

## Overview

This brief collects the results of a multi-lens brainstorm about issue #126. Six reviewers examined the feature concept and the code. Each reviewer checked the code facts against the repository.

| Reviewer | Lens | Status |
| --- | --- | --- |
| `egm-design` | Architecture, cost, Redis and Postgres load | completed |
| `egm-codebase-details` | Code facts, migration, backward compatibility, code reuse | completed |
| `egm-zoom-out` | Contrarian, YAGNI, scope | completed |
| `egm-comprehension` | Terms, admin UX, client 429, truncated output | completed |
| `egm-implementation-readiness` | Observability, SRE, failure modes, tests | completed |
| `egm-structural` | Long-term maintenance, module boundaries, structure | completed |

**The feature.** An administrator gives an API key a token budget for a period. The gateway rejects requests with an OpenAI-style `429` when the key has used its budget. The gateway accepts requests again when the next period starts. A key without a budget behaves as it does today.

**Main result.** The feature is valid. The concept is not ready for a first PR. All six reviewers found the same main problem: the usage that the gateway records today is not complete. A client can avoid any budget that uses these records. The gateway must record usage correctly before a budget can work. The reviewers also found that a member can change or avoid any budget, and that one Responses API request has no upper limit on tokens.

**Recommendation.** Do the work in stages:

1. Stage 0: fix the usage capture and the cache invalidation. These fixes are useful without budgets.
2. Stage 1: a small budget feature. It has one weighted budget per key, a Redis counter and a clear failure behavior.
3. Stage 2 and later: extra features, if users ask for them.

The maintainers must answer some questions before Stage 1 starts. The last section lists them.

---

## Analysis

### Corrections to the code facts in the feature concept

The reviewers checked each fact. These facts are wrong or incomplete.

| Fact in the concept | Result | Evidence |
| --- | --- | --- |
| "All inference endpoints call `recordUsage` or `logChatUsage`" | Wrong | `packages/xinity-ai-gateway/src/llm-forward/endpoints/handle-rerank.ts` records no usage. `handle-transcription.ts` (lines 195-212) records usage only for JSON responses. |
| Callers of `checkAuth` | Incomplete | All inference endpoints pass through `resolveAuth` in `packages/xinity-ai-gateway/src/llm-forward/ai-sdk.ts:70`. `endpoint-guards.ts:31` calls `checkAuth` only in `withResponseIdRoute` (GET, DELETE, cancel on `/v1/responses/:id`). `handle-models.ts:72` also calls `checkAuth`. |
| "Nothing clears this cache" | Correct, but a mechanism exists | Migration `packages/common-db/db-migration/0012_generic_row_change_notifications.sql` gives a generic `notify_row_change` trigger. `packages/xinity-ai-gateway/src/llm-forward/cache-invalidation.ts` already listens to it. `ai_api_key` has no trigger yet. The dashboard has no Redis client. |
| `usage_summary` has "one row per day" | Incomplete | It has one row for each (date, organization_id, application_id, api_key_id, model) (`packages/common-db/src/schema/call-data.ts:350-366`). The `date` column has no time part. |
| `rollupUsageEvents` | Incomplete | The INSERT and the DELETE run without a transaction and without a lock (`packages/xinity-ai-dashboard/src/routes/(authenticated)/+page.server.ts:48-78`). It uses `CURRENT_DATE` and `DATE("created_at")` in the Postgres session time zone. Some 31-day months cross the 30-day cutoff. |
| "compose.yaml runs one gateway" | Wrong | `compose.yaml` runs no gateway. It runs redis, db, mailhog, searxng and seaweedfs. The Nix module runs one systemd service (`nix/modules/xinity-ai-gateway.mod.nix:278`). |
| Redis unreachable | Incomplete | The gateway does not start without Redis (`gatewayServer.ts:49-53`). At runtime, auth falls back to Postgres. |
| `max_tokens` is forwarded | Incomplete | `max_completion_tokens` is not in `ChatCompletionBodySchema`. It can arrive through `extractAllowedRequestParams`, which can also overwrite a clamped `max_tokens` (`handle-chatCompletion.ts:265-268`). The Responses API uses `max_output_tokens ?? max_tokens` for each step (`responses/generation-params.ts:93`). |
| Comment in `auth.ts:49` | Stale | The comment says the pool has 10 connections. The gateway sets 20 (`config-schema.ts:150`). |
| `README.md:134` says the gateway does "Rate limiting" | Not true | The gateway source has no per-key rate limiter. |

### Blocker findings

**B1. The gateway does not record all usage. A client can avoid any budget.**
Lenses: all six reviewers.
The gateway records zero tokens, or no row, in these cases:

- The client aborts a stream. The catch block skips `recordFailedRequest` for abort errors and never calls `logChatUsage` (`openai-forward.ts:206-212`). The usage chunk comes last. A client that disconnects before the last chunk pays nothing.
- The stream ends without `[DONE]`. `recordFailedRequest` writes 0/0 tokens (`openai-forward.ts:192-195`).
- The backend sends no usage. `recordUsage` returns before it writes a row (`usage.ts:55-57`).
- Non-stream choices do not parse (`openai-forward.ts:250-259`).
- Responses stream abort or error (`responses/stream.ts:229-248`).
- A background response is cancelled or fails (`responses/generate.ts:198-200`, `221-230`).
- A transcription stream is cut, or the response format is text, srt or vtt (`handle-transcription.ts:104-105`, `195-212`).
- Rerank never records usage (`handle-rerank.ts`).

Deep research also counts compaction tokens two times. `handle-responses.ts:188` records them. `generate.ts:125-128` adds them to the final usage, and `generate.ts:212` records that total again.

A leaked key can therefore use tokens without a limit. "Postgres is the source of truth" is not true today.

Requirement: define the charged usage for each way a request can end (success, abort, truncation, cancel, error, no usage from the backend). Fix these gaps before the budget work starts. The fixes also correct the usage pages in the dashboard.

**B2. One Responses API request has no upper limit on tokens.**
Lenses: design, codebase-details, zoom-out, comprehension, implementation-readiness.

- With tools, the stop condition is `() => false` (`responses/generation-params.ts:104`).
- Deep research runs up to `DEEP_RESEARCH_MAX_STEPS` steps (default 30, `config-schema.ts:124`). Each step sends the context again.
- Background runs continue after the HTTP request ends (`handle-responses.ts:268-271`).
- The gateway records usage one time, at the end (`generate.ts:212`).

`max_output_tokens` limits one step, not the full request. A clamp does not limit this cost. The design reviewer estimates about 2.7M input tokens for one deep-research request on a 128k model.

Requirement: count usage after each step and check the budget between steps. The `stopWhen` hook with `checkCancelled` (`generate.ts:182-186`) is the pattern to reuse. This changes decision 2 for multi-step requests. The maintainers must approve this change.

**B3. A member can raise, remove or avoid any budget.**
Lenses: design, codebase-details, comprehension.
The `member` role has `apiKey: ["create", "update", "delete", "read"]` (`packages/xinity-ai-dashboard/src/lib/roles.ts:13, 34, 38`). If budget editing uses `apiKey:update`, a member can raise the budget of their own key. A member can also create a new key without a budget. The budget then limits only key holders without dashboard access.

Requirement: name the role that can set, raise and remove a budget. Recommendation: owner and admin only, through a separate permission. The pattern is `restrictedResourcePermissions` (`roles.ts:21-24`). Also decide what budget a new key gets.

**B4. The problem statement and the solution do not agree.**
Lenses: zoom-out, design, comprehension, structural, implementation-readiness, codebase-details.
The issue says a leaked key "can take capacity from everyone else". A budget of 10M tokens per month does not stop a key from using the full cluster until it uses the 10M tokens. Decision 1 (allocation) follows the solution text. The maintainers have not confirmed it. If their real concern is capacity, the full design solves a different problem.

Requirement: get confirmation from the maintainers before design work starts.

**B5. A rebuild from Postgres is not exact for long periods, and it races with the rollup.**
Lenses: structural, implementation-readiness, codebase-details, design, zoom-out.

- `usage_summary` has day granularity. A period that starts at 14:37 cannot divide the anchor day.
- The rollup runs only when a user loads the dashboard home page, only for the active organization (`+page.server.ts:285`).
- Two parallel page loads can insert the same rows two times. The rows then count double. This bug exists today.
- A rebuild that runs between the INSERT and the DELETE counts the same rows two times.

Requirement: put the rollup in one transaction with `pg_advisory_xact_lock`. Use UTC. Move the 30-day threshold to a shared constant that is larger than the longest allowed period. Limit custom periods to 31 days or less.

### Major findings

**M1. A budget change does not apply "immediately" (decision 6).**
Lenses: all six reviewers.
If the budget goes into the `apikey:<hash>` entry, a change waits up to `CACHE_API_KEY_TTL_SECONDS` (default 120 s). The cache name contains the hash of the secret, not the key id. A disabled key also stays usable for up to 120 s today.
Recommendation: add the `notify_row_change('id')` trigger on `ai_api_key`. The gateway then deletes the cache entry. For keys with a `$sha256$` hash, the gateway can compute the cache name from the row (`packages/common-db/src/api-key-hash.ts:12-14`). Legacy argon2 keys need SCAN and DEL, as `invalidateDeployments` does (`model-data.ts:69-84`). Change the cache prefix to `apikey:v2:` at deployment, so that old entries without budget fields do not stay for 120 s. This also fixes the delay for disabled keys.

**M2. The budget check must not go in `checkAuth`.**
Lenses: design, codebase-details, zoom-out, implementation-readiness, comprehension.
`checkAuth` also protects `/v1/models` and the `/v1/responses/:id` routes. A key without budget must still list models and cancel its background responses. A cancel reduces cost.
Recommendation: put the check in a new module (for example `packages/xinity-ai-gateway/src/llm-forward/budget.ts`). Call it from `resolveAuth` (`ai-sdk.ts:70`), after `checkAuth` and before `getModelInfo`. Reasons:
- `getModelInfo` leases a node.
- A status >= 400 after `resolveModel` counts as a node failure (`endpoint-guards.ts:76-81`).
Put the counter increment in `recordUsage` (`usage.ts:44`), next to `recordUsageEvent`. All usage passes through that one function.

**M3. The Postgres fallback when Redis is down overloads Postgres (decision 3).**
Lenses: all six reviewers.
When Redis fails, auth already sends each request to Postgres, with `MAX_CONCURRENT_VERIFICATIONS = 3` and a 503 after 2 s (`auth.ts:50-52`, `72-76`). A SUM query for each request doubles this load. The `usage_event` index covers `api_key_id` only (`call-data.ts:314`). The issue itself rejected "a database query in front of every inference call".
Recommendation: do not run a SUM for each request. Keep the last known value in gateway memory, with a short TTL and a separate semaphore. Keep a small set of keys that are "blocked until period end". If no value is known, fail open and count the event in a metric. A budget store error never returns `429`.

**M4. The Redis counter protocol is not specified.**
Lenses: structural, implementation-readiness, design, codebase-details.

- A plain INCRBY on a missing key creates a partial counter that looks valid. The counter then stays too low.
- A rebuild does not see events in the 200 ms in-memory queue (`usageRecorder.ts:21-22`).
- A crash loses queued events. A failed flush drops rows after one retry (`usageRecorder.ts:37-48`).
- A Redis restart from an old RDB snapshot (NixOS default, `nix/modules/xinity-ai-database.mod.nix:154-161`) restores counters that are too low. No rebuild starts, because the key exists.
- After a Redis restart, all keys rebuild at the same moment.

Recommendation:
- Key name: `budget:v1:<apiKeyId>:<periodStartEpochSeconds>`. Use a hash with raw input and output fields.
- TTL: period end plus a margin.
- Increment with a Lua script that runs HINCRBY only if the key exists. Reuse `INCR_WITH_EXPIRE_SCRIPT` (`load-balancer.ts:62-73`) as the base.
- Rebuild: Postgres sum plus the unflushed queue for that key, written with SET NX. Run one rebuild per key at a time (pattern: `inflightAuth`, `auth.ts:44`). Use a timeout and a semaphore.
- Detect a Redis restart with the `run_id` from INFO, or with a generation key. Mark counters as not trusted after a restart.

**M5. The budget 429 conflicts with the documented meaning of 429.**
Lenses: comprehension, codebase-details, implementation-readiness, design, zoom-out, structural.
The docs and examples say that a 429 means "backend queue full, retry with backoff":
- `docs/api-reference/+page.svelte:383`
- `openai-compat-openapi.ts:194`
- `lib/assets/code-examples/error-handling/{python.py,javascript.js,bash.sh}`

OpenAI SDKs retry each 429 two times by default. `errorResponse` always sets `code: null` and `type: "rate_limit_error"` (`llm-forward/util.ts:333-350`). Backend 429s pass through with the same status.
Recommendation:
- Body: `{"error":{"message":"The token budget of this API key is exhausted. The next period starts at <ISO 8601 UTC>.","type":"insufficient_quota","param":null,"code":"budget_exhausted"}}`.
- Headers: `Retry-After` (seconds to the period boundary) and `x-should-retry: false`. Verify `x-should-retry` against the SDK versions in use.
- Add a `code` parameter to `errorResponse`.
- Update the three documentation sources.
- A budget 429 does not call `recordBackendError` and does not write a failed `usage_event`.

**M6. Clamping `max_tokens` gives truncated output without an explanation.**
Lenses: comprehension, design, codebase-details, implementation-readiness.
The client gets `finish_reason: "length"` and cannot tell it from its own limit. JSON mode and tool calls then return invalid JSON. A clamp must cover `max_tokens`, `max_completion_tokens` and `max_output_tokens`. It must run after the `requestParams` merge. The parameter `n > 1` multiplies output. A request without `max_tokens` can use the full context.
Recommendation: if the maintainers accept a clamp, send a header `x-budget-max-output-tokens` with the applied value. Set a minimum. Below the minimum, return the budget 429 and do not clamp. Document the clamp.

**M7. The weighting must not fix the counter format.**
Lenses: all six reviewers.
If Redis stores one weighted number, a weight change needs a rebuild, and two budgets later need a migration.
Recommendation: store raw input and output tokens in separate fields. Apply the weight at check time.

**M8. Period arithmetic has no owner.**
Lenses: structural, implementation-readiness, comprehension.
If the dashboard and the gateway each compute period boundaries, the dashboard numbers and the 429s will not agree.
Recommendation: one pure module in `common-db` (for example `packages/common-db/src/budget-period.ts`), exported from `packages/common-db/src/index.ts`. Precedent: `model-calc.ts` and `api-key-hash.ts`. Contract: `currentPeriod(definition, now) -> { start, end }`. All arithmetic in UTC. Start inclusive, end exclusive. SQL receives boundaries as parameters and never computes them. One table-driven test file covers month ends, February 29, year boundaries and DST dates.

**M9. "One gateway instance" must not carry the design (decision 5).**
Lenses: zoom-out, structural, design, codebase-details.
Redis counters work with N instances. The design breaks only if some budget state lives only in process memory. The design reviewer proposes to use the single instance for in-memory counters. The other reviewers propose a rule.
Recommendation: write this rule: "No budget state lives only in process memory. Redis holds the counter. Postgres holds the truth. In-process data is only a cache that the gateway can drop." Label any exception.

**M10. Observability is missing.**
Lenses: implementation-readiness, codebase-details, structural.
An operator cannot see why a key got a 429. No metric or log records budget decisions. `recordTokenUsage` reads only `usage.inputTokens` and `usage.outputTokens` (`metrics.ts:188-196`). So `gateway_input_tokens_total` counts only Responses API traffic today. The gateway has no request id or tracing.
Recommendation: add these metrics to `packages/xinity-ai-gateway/src/metrics.ts`:
- `gateway_budget_rejections_total{org_id,key_id,mode}`
- `gateway_budget_check_duration_seconds` (target: p99 < 2 ms with Redis up)
- `gateway_budget_counter_rebuilds_total{reason,outcome}`
- `gateway_budget_fallback_total{source}`
- `gateway_budget_overshoot_tokens`
- `gateway_budget_store_errors_total{decision}`
- `gateway_usage_events_dropped_total`

Write one log line per rejection, throttled to one line per key per minute. Fields: keyId, orgId, periodStart, periodEnd, budget, used input, used output, source, mode. Fix the field mapping in `recordTokenUsage`. Document how to inspect a counter (`HGETALL`) and how to resync it (`DEL`). A `DEL` does not reset usage, because Postgres holds the truth.

**M11. The schema and the dashboard API become public contracts.**
Lenses: structural, implementation-readiness, codebase-details, comprehension.
The oRPC procedures are also a REST API under `/api`. The audit for `apiKey.update` captures only `name` (`api-key.procedure.ts:113`).
Recommendation:
- Add nullable columns on `ai_api_key`, for example `token_budget_amount bigint`, `token_budget_period`, `token_budget_period_days`, `token_budget_anchor timestamptz`.
- Add a CHECK constraint: the columns are all null or all set.
- `verifyKeyAgainstDb` (`auth.ts:86`) already reads this row, so no join is necessary.
- Add separate routes `PATCH /api-key/{id}/budget` and `DELETE /api-key/{id}/budget`. Follow `toggle-enabled`. Each route has its own audit action with old and new values.

**M12. Migration and rollback.**
Lenses: codebase-details, implementation-readiness.
- Nullable columns are additive. `checkMigrations` accepts applied >= expected (`common-db/src/connection.ts:61`). An older gateway starts and ignores the columns. Rollback means "deploy the old image".
- An older gateway enforces nothing and gives no warning. State a minimum gateway version in the release notes.
- Counter keys that contain the period start, with a TTL, prevent stale counters after a downgrade and an upgrade.
- The composite index on `usage_event (api_key_id, created_at) INCLUDE (input_tokens, output_tokens)` takes a lock that blocks inserts while it builds. Drizzle migrations are plain SQL files. There is no precedent for `CONCURRENTLY`. Verify if the migrator runs a transaction. Replace `usage_event_api_key_id_idx` in the same migration. Document a manual `CREATE INDEX CONCURRENTLY` procedure for large installations.

**M13. Admin UI has no place for a budget.**
Lenses: comprehension, zoom-out.
The key list (`ApiKeyListing.svelte`) and the modal (`KeyCreateModal.svelte`) have no budget fields.
Recommendation:
- Add a "Token budget" section in the create and edit modal. Show a preview of the next period boundary in UTC and in local time.
- Add a "Budget" column in the list: used, limit, percent and next reset. Show an "Exhausted" badge that is different from "Inactive". The bar must work above 100%.
- Show a confirmation dialog when the new limit is below the current usage.
- Read usage from Postgres in one aggregated query, not from the gateway Redis. `listApiKey` can return 400 keys.
- After a save, the toast states the real latency if M1 is not done.

**M14. Period attribution uses the insert time.**
Lens: codebase-details.
`usage_event.created_at` is set at flush time (`call-data.ts:310`). A long request that starts before a boundary counts in the new period. The Redis counter key and the rebuild query must use the same rule.

### Nit findings

- N1. Set a minimum custom period length (for example 1 hour). A 1-minute period is a tokens-per-minute limit, which is out of scope.
- N2. Define `limit = 0`: "block all inference", or reject it in validation. Keep "no budget" as `NULL`.
- N3. Document the check order: auth (401), budget (429), body validation (400), model lookup (404/503).
- N4. Token meaning differs by endpoint. Embeddings record output 0. Transcription input tokens are audio tokens. Rerank has no token count. Tokenizers differ between models. Document this.
- N5. `X-Application` (`ai-sdk.ts:77-85`) lets a key choose any application in its organization for each request. A future application budget must handle this.
- N6. Test mocks in `endpoints/test-helpers.ts:219-225` replace `../auth` and `../../usageRecorder` with limited exports. New budget exports need mocks too.
- N7. Correct the stale comment at `auth.ts:49` and the "Rate limiting" claim at `README.md:134`.
- N8. The `apiUsageAlerts` preference exists but maps only to node and capacity events (`lib/server/notifications/events.ts:42-44`). Reuse it for "80% used" notifications later.

### Glossary (one word, one meaning)

| Term | Meaning |
| --- | --- |
| budget | The configuration on one key: limit, period length, anchor, weights. |
| limit | The number of budget units that a key can use in one period. |
| budget unit | One unit of the weighted count. It is not a token if the weights are not 1. |
| input token, output token | One model token as the backend reports it. Do not use "token" for the API key. |
| weight | The multiplier that converts tokens to budget units. |
| usage | The budget units that a key used in the current period. |
| usage event | One row in `call_data.usage_event`. |
| remaining | Limit minus usage, with a minimum of 0. |
| period length | The setting: day, week, month or custom. |
| period | One time interval [start, end). |
| anchor | The UTC timestamp from which the gateway calculates all periods. |
| exhausted | Usage >= limit. Use only this word, not "used up" or "blocked". |
| overshoot | Usage minus limit, when more than 0, for one period. |
| key holder | The program or team that sends requests with the key. |
| budget editor | A dashboard user with the permission to change a budget. |

---

## Goals vs. Non-Goals

### Goals

- G1. An admin can set a token budget on one API key for a period.
- G2. The gateway rejects inference requests from an exhausted key with a `429` that clients can recognize and do not retry.
- G3. The gateway accepts requests again when the next period starts.
- G4. A key without a budget behaves as it does today. No new SQL and no new Redis command run for that key.
- G5. The budget check adds a measured latency below a stated target (proposal: p99 < 2 ms with Redis up).
- G6. The overshoot has a written and measurable bound.
- G7. All inference endpoints count, after the usage-capture fixes in Stage 0.
- G8. The dashboard shows usage against the limit for each key.
- G9. An operator can see why a key got a `429`, from logs and metrics.

### Non-Goals

- NG1. Capacity limits: parallel requests and tokens per minute. They go to a separate issue. This feature does not stop a key from using the full cluster until its budget is exhausted.
- NG2. Sliding windows.
- NG3. Cost in money and per-model cost units.
- NG4. Budgets on applications or organizations in Stage 1.
- NG5. A dedicated page for each key in Stage 1.
- NG6. Hard enforcement while Redis is unreachable (if the maintainers accept fail-open).

---

## Alternatives Weighed

| Alternative | Decision | Reason |
| --- | --- | --- |
| Per-request check against Postgres | Rejected | It puts a database query in front of each inference call. The issue rejects it. The `usage_event` index does not support it. |
| Postgres SUM for each request while Redis is down (decision 3) | Rejected | Auth already uses the Postgres pool during a Redis outage. It doubles the load at the worst time. Replaced by an in-memory memo and fail-open. |
| Alerts only | Rejected as the full solution | A person must still act. Kept for Stage 2: Prometheus alerts on the existing per-key token metrics, and notifications through the scheduler. |
| Request rate limits per key | Rejected as a replacement | They do not stop steady overuse. One long request can cost more than many short ones. Still valid for the capacity issue. Available today at the edge (`docs/security/reverse-proxy.md`). |
| Budget check in the dashboard scheduler every 5 minutes (`lib/server/notifications/scheduler.ts`) | Rejected for Stage 1, kept as fallback | No work on the request path. But the overshoot is 5 minutes of full throughput. Use it if the maintainers reject the Redis counter. |
| Budget check inside `checkAuth` | Rejected | It also blocks `/v1/models` and the cancel route of background responses. |
| One weighted number in Redis | Rejected | A weight change needs a rebuild. Two budgets later need a migration. Store raw input and output. |
| Two separate budgets (input and output) in Stage 1 | Rejected | It doubles the UI, the 429 logic and the tests. The state "input remains, output exhausted" is hard to understand. Raw counters keep it possible later. |
| Per-key or per-organization weight in Stage 1 | Rejected | It repeats one number on many rows. Model size affects cost more than input/output does. One instance-wide weight is enough until a user asks. |
| Reservation of `max_tokens` in Redis at request start | Deferred to Stage 2 | It gives a hard bound. But it needs a release on each exit path, an input estimate and a default cap. It causes false 429s near the limit. Many clients send no `max_tokens`. |
| Clamp `max_tokens` without a signal | Rejected | Clients get `finish_reason: "length"` with no explanation. It does not limit input or multi-step requests. A clamp is acceptable only with a header and a minimum. |
| Per-key parallel-request limit | Deferred | It gives a fixed overshoot bound (P x maximum request cost). It is a capacity feature, so it goes to the capacity issue. The maintainers can move it into scope. |
| In-memory counters with one gateway (design reviewer) | Rejected as the main store | A second gateway breaks enforcement with no error. Kept as a fallback memo during Redis outages. |
| Generic `budget` table with scope type and scope id | Rejected for Stage 1 | Columns on `ai_api_key` come with the auth query with no join. Redis key names stay open to scopes (`budget:v1:app:<id>:...`). |
| Hourly usage aggregate table (`api_key_usage_hourly`) | Deferred | It makes rebuilds fast and exact to the hour. It adds a table and an upsert in each flush. Use it if the composite index is too slow. |
| Read usage in the dashboard from the gateway Redis | Rejected | The dashboard must not depend on the gateway cache. It has no Redis client. |
| "Chat completions only" prototype | Rejected | The increment in `recordUsage` and the check in `resolveAuth` cover all endpoints at almost no extra cost. |
| Same Redis round trip as the API key cache | Rejected | The counter name needs the key id from the cache entry. A second pipelined command costs about 0.1-0.5 ms. A Lua script with cjson adds complexity before a measured problem. |

---

## Key Decisions & Staging for Next Steps

### Recommendations for the open decisions

**OD1. Input/output weighting, and who sets the weight.**
- Recommendation: one budget in budget units: `input + w x output`. The input weight is fixed at 1. `w` is one instance-wide dynamic config field (`config-schema.ts`, `dynamic(...)`), default 1, set by the instance admin. Redis and Postgres store raw input and output. The gateway applies `w` at check time, so a change of `w` applies to the full current period without a rebuild. The UI shows the formula and the raw counts.
- Reviewer split: comprehension proposes `w` per organization. Structural and implementation-readiness propose `w` per key.
- Strongest counter-argument: one global weight looks precise but does not express cost. A token on a 70B model costs much more GPU time than a token on a 1B or embedding model. Two plain budgets need no invented unit, and every admin understands them.

**OD2. Period-change rule.**
- Reviewer split: three reviewers (structural, design, implementation-readiness) recommend "new anchor with usage reset". Two reviewers (codebase-details, comprehension) recommend "keep the anchor and recount". Zoom-out removes the question with calendar periods.
- Recommendation: keep the original anchor. Apply the new period length at once. The current period is the period of the new length that contains "now". The usage is the recount of usage events in that period. This needs no pending state and gives no free reset. Add an explicit, audited "Reset usage now" action for owner and admin.
- Strongest counter-argument: an immediate recount can block a key at once. A change from day to month on day 28 counts 28 days of traffic. "Apply at the next boundary" (the contributor's preference) never surprises the key holder, but it needs pending-period columns and switch logic. "New anchor with reset" is simpler, but while B3 is open it gives every member a free reset.

**OD3. Overshoot bound and mechanism.**
- Recommendation for Stage 1:
  - (a) Admit a request while remaining > 0.
  - (b) Check the budget between steps of multi-step and background Responses requests (B2).
  - (c) Charge aborted and cut requests (B1).
  - (d) Put the check behind an interface `admit(keyId, estimate) -> ticket` and `settle(ticket, actual)`, so that a reservation can come later without changes to the endpoints.
- A clamp is optional and needs a maintainer answer (Q6). If accepted, it needs a header and a minimum (M6).
- Written bound: overshoot <= the sum, over the requests in flight when the key becomes exhausted, of (input tokens + output limit of each request). The metric `gateway_budget_overshoot_tokens` measures it.
- Reviewer split: design and implementation-readiness prefer reservation and clamp in gateway memory now. Zoom-out prefers no clamp.
- Strongest counter-argument: without a reservation or a parallel limit, the bound grows with parallel requests. A leaked key with 500 parallel streams can overshoot by about 500 times the cost of one request. The issue names a leaked key as a main threat. A reservation gives a hard bound.

**OD4. Budgets on applications or organizations.**
- Recommendation: not in Stage 1. Write it as a non-goal. Name Redis keys so that `budget:v1:app:<id>:...` and `budget:v1:org:<id>:...` can come later. Reserve an error code (for example `organization_budget_exhausted`). An application budget first needs a policy for `X-Application` (N5).
- Strongest counter-argument: key budgets do not cap a team, because members can create keys without a budget (B3). An organization budget is the only budget that a new key cannot avoid. It is one counter, and `orgId` always comes from the key.

**OD5. Month-end rule.**
- Recommendation: if the anchor stays (decision 4), compute period n as `anchor + n months` in UTC. Clamp to the last day of the target month. Always count from the original anchor, never from the previous boundary. Example: 31 Jan, then 28/29 Feb, then 31 Mar, then 30 Apr. PostgreSQL `anchor + n * interval '1 month'` gives the same result. Only the `common-db` period module implements this rule (M8).
- Alternative from zoom-out and design: UTC calendar periods (the 1st at 00:00) for day, week and month. They remove the month-end rule, the period-change rule and the day-granularity problem in `usage_summary`. They match the dashboard charts. This reverses decision 4.
- Strongest counter-argument: months have 28 to 31 days, so the daily allowance changes by about 10%. Calendar periods give a short first period. A budget set on the 20th gives a full allocation for 11 days.

### Decisions taken: recommended changes

| Decision | Recommendation |
| --- | --- |
| 1. Allocation | Keep, but the maintainers must confirm it (B4). Write NG1. |
| 2. Started requests finish | Keep for single-step requests. Change for multi-step requests: stop at a step boundary (B2). |
| 3. Postgres fallback | Change: no SUM for each request. Use an in-memory memo, fail open, and a metric (M3). |
| 4. Anchor at the moment the budget is given | Open. Ask the maintainers about UTC calendar periods (OD5). |
| 5. One gateway | Replace with the rule "no budget state only in process memory" (M9). |
| 6. A change applies immediately | Keep. It is true only after the cache invalidation (M1). Until then, write "within `CACHE_API_KEY_TTL_SECONDS`". |
| 7. A period change applies at the next boundary | Replace with OD2. |
| 8. All endpoints | Keep. It depends on Stage 0 (rerank, transcription). |
| 9. Input and output count differently | Keep as OD1, with default `w = 1` until the maintainers give a value. |

### Staging

**Stage 0: prerequisites (separate small PRs, each useful without budgets)**
1. Fix usage capture: abort, truncated stream, missing usage, cancelled or failed background responses, transcription non-JSON formats, rerank (B1).
2. Remove the compaction double count in deep research (B1).
3. Fix the field mapping in `recordTokenUsage` (M10).
4. Add the `notify_row_change` trigger on `ai_api_key`. Delete the `apikey:` entry when a notification arrives (M1). This makes the disable action take effect at once.
5. Put `rollupUsageEvents` in one transaction with a lock. Use UTC. Move the threshold to a shared constant (B5).
6. Add the composite index on `usage_event (api_key_id, created_at)` (M12).

**Stage 1: smallest budget feature**
1. Nullable budget columns on `ai_api_key`, with a CHECK constraint (M11).
2. A separate owner/admin permission for budget changes. Audit with old and new values (B3, M11).
3. Period module in `common-db` with table-driven tests (M8).
4. Budget check in `resolveAuth`. Counter increment in `recordUsage` (M2).
5. Redis counter `budget:v1:<apiKeyId>:<periodStart>` with raw input and output fields, Lua increment, SET NX rebuild and restart detection (M4).
6. In-memory memo and fail-open when Redis is unreachable (M3).
7. Budget `429` with `insufficient_quota`, `budget_exhausted`, `Retry-After` and updated docs (M5).
8. Step-boundary stop for multi-step Responses requests (B2).
9. Metrics and log line (M10). Config field `TOKEN_BUDGET_MODE` (off, shadow, enforce) for a safe rollout.
10. Dashboard: budget fields in the existing modal and a budget column in the existing list (M13).
11. Tests: unit tests for the period module and the check. A system test `tests/system/gateway/gateway.budget.test.ts` that uses the Redis and Postgres services in `.github/workflows/tests.yml`.

**Stage 2**
- Output weight setting in the UI.
- Reservation through the `admit` and `settle` interface, or a per-key parallel limit, if the maintainers need a hard bound.
- `x-budget-*` headers on successful responses.
- "80% used" and "exhausted" notifications through `apiUsageAlerts` and the scheduler.
- ISO week period.

**Later, or never**
- Application and organization budgets.
- Dedicated page for each key.
- Custom period lengths above 31 days.
- Per-model cost units.

### Acceptance criteria (proposals)

- A key with a budget of 1000 and weights (1, 3), with recorded usage of 100 input and 300 output: the next request gets `429`.
- A stream that the client aborts after the first chunk: the Redis counter and `SUM(usage_event)` both grow by the charged amount, and the amount is more than 0.
- An exhausted key gets `429`. No `usage_event` row is written. No node is leased. `gateway_model_requests_total` does not change.
- An exhausted key can still call `/v1/models` and cancel a background response.
- With Redis unreachable, 200 requests from one key cause at most one Postgres query per key in each refresh interval.
- With `TOKEN_BUDGET_MODE=off`, a key with a budget issues no budget Redis command.
- Period module: anchor `2026-01-31T10:00Z` gives starts `2026-02-28T10:00Z`, `2026-03-31T10:00Z`, `2026-04-30T10:00Z`.

---

## Questions for the maintainers

Only the issue author can answer these questions. The answers change the design.

1. **Purpose.** Is the goal allocation (a share over a period) or capacity protection (one key must not starve others now)? Is it acceptable that a key uses its full budget in one burst? Does a per-key parallel-request limit belong in this issue?
2. **Permissions.** Which role can set, raise and remove a budget? Must the `member` role lose this right? What budget does a new key get: none, or an organization default?
3. **Overshoot.** What overshoot is acceptable, as a number (tokens, percent of the limit, or N requests in flight)?
4. **Multi-step requests.** Can the gateway stop a deep-research or background Responses request between steps when the budget is exhausted? Or must each started request finish?
5. **Aborted requests.** What does an aborted, cut or cancelled request cost: an estimate, the reservation, or 0?
6. **Clamp.** Is it acceptable that the gateway reduces `max_tokens` to the remaining budget, so that the response ends with `finish_reason: "length"`? Or must a request that does not fit get a `429` before it starts?
7. **Redis outage.** Do you accept fail-open (no enforcement) while Redis is unreachable?
8. **Periods.** Do you accept UTC calendar periods (day, month) instead of periods that start when the admin gives the budget? Is a limit of 31 days for custom periods acceptable?
9. **Weight.** Must input and output have different weights in Stage 1? Who sets the weight: the instance admin, the organization admin, each key, or each model? What is the default value?
10. **Endpoints.** Must rerank and transcription count against the budget? In which unit (tokens, documents, audio seconds)?
11. **Change latency.** Must a budget change apply within seconds (this needs the `ai_api_key` trigger), or is 120 s (`CACHE_API_KEY_TTL_SECONDS`) acceptable?
12. **Deployment.** Do you plan more than one gateway instance (for example Kubernetes or HA)?
13. **Error contract.** Is the `429` body with `type: "insufficient_quota"` and `code: "budget_exhausted"` acceptable? Are non-OpenAI headers (`x-should-retry`, `x-budget-*`) acceptable?
14. **Non-inference routes.** Can an exhausted key still call `/v1/models` and read or cancel its stored responses?
15. **Rollup.** Can we change `rollupUsageEvents` (transaction, lock, UTC, shared threshold)?
16. **Attribution.** Is a request charged to the period in which it starts or the period in which it ends?
17. **Notifications.** When a key becomes exhausted, must the system notify someone, or is the `429` enough?
18. **Display time zone.** Must the dashboard show period boundaries in UTC or in the local time of the viewer?
