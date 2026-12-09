# Goldfish Annotated Review Report

**Status:** resolved. Round 1: 31 fixes applied ("auto accept"), 6 declined. Round 2: 20 fixes applied ("apply fixes and conclude"), 2 declined, 1 settled. Review concluded at the re-audit cap.

**Target:** `.local/specs/usage-recording-aborted-streams.md` (lines 542–855, Stage 9, round 1)

Severity map: High = 🔴 Blocker, Medium = 🟡 Major, Low = 🟢 Nit.
Consolidated ids and raw findings are in `implementation_readiness_report.md`.

**Summary:** 31 PROPOSE FIX, 0 CONTEST, 0 ESCALATE, 6 DECLINE.

The Elephant checked each finding in the code. No finding was inaccurate, so no finding is contested. Two fixes change text outside `DetailedRange`, because the same fact is stated there: R1-08 (Open Questions, lines 115–123) and R1-09 (Component 3, lines 348–350). These are marked **[outside range]**.

**Owner decisions inside the proposals.** R1-02, R1-08 and R1-11 choose a behavior, not only a wording. Read them before you choose "auto accept".

## Prioritized Findings & AI Suggestions

### [Issue 1] [`egm-implementation-readiness`, `egm-codebase-details`, `egm-style`] - Severity: High
*   **Affected Scope:** [Lines 728-731](.local/specs/usage-recording-aborted-streams.md#L728-L731) (#### 13. `responses/generate.ts`)
*   **Discrepancy Description:** File 13 says "if `!background && isAbortError(error)`, record nothing (D3)". D3, Component 4, table row 271 and the file 14 test say that a blocking client abort records the finished steps with `success = true`.
*   **Rationale:** The code that follows file 13 fails the file 14 test, and it breaks the #142 rule "every forwarded call produces a usage event".
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** D3 is the owner's decision (line 171). File 13 is the only text that disagrees with it.
*   ***Proposed Edit:***
    *   Location: lines 728–731.
    *   Change: replace
        "if `!background && isAbortError(error)`, record nothing (D3). Otherwise call `recordFailedRequest(logFields, stepUsage)`."
        with
        "if `!background && isAbortError(error)`, the client aborted a blocking run: call `recordUsage({ ...logFields, usage: stepUsage, logCalls: false, deployment: originalModel })` (`success = true`, D3). Otherwise call `recordFailedRequest(logFields, stepUsage)`."

### [Issue 2] [`egm-implementation-readiness`, `egm-codebase-details`] - Severity: Medium
*   **Affected Scope:** [Lines 616-620](.local/specs/usage-recording-aborted-streams.md#L616-L620) (#### 4. `openai-forward.ts`), [lines 646-647](.local/specs/usage-recording-aborted-streams.md#L646-L647) (#### 5)
*   **Discrepancy Description:** The output filter removes `usage` from every chunk with choices. The mock in `endpoints/test-helpers.ts:60-66` puts the final usage on the `finish_reason` chunk, and sends no usage-only chunk. The test `handle-chatCompletion.test.ts:136-164` asserts `"usage"` in the output.
*   **Rationale:** The existing test fails. A backend with this chunk shape gives a client that asked for usage no usage, which breaks G3.
*   ***AI Suggestion:*** PROPOSE FIX (owner decision: synthesize the usage-only chunk)
*   ***Justification:*** Verified in the code. A synthesized usage-only chunk keeps G3 for every backend shape, and the existing test stays green without a change. The other option, "keep `usage` on the `finish_reason` chunk", sends two usage objects to vLLM clients, because vLLM also sends a usage-only chunk. That breaks G3 ("No chunk carries the extra per-chunk usage").
*   ***Proposed Edit:***
    *   Location: file 4, after the sentence that ends "removes it before forwarding." (line 620).
    *   Change: add a bullet:
        "  * Usage-only chunk fallback (G3): when `includeUsage` is true and the stream reaches `[DONE]` with no usage-only chunk, the gateway sends one usage-only chunk before `[DONE]`. It copies `id`, `object`, `created` and `model` from `lastChunk`, sets `choices: []`, and builds `usage` from `tracker.total()` (`prompt_tokens`, `completion_tokens`, `total_tokens`). Some backends put the final usage on the `finish_reason` chunk, for example the mock in `endpoints/test-helpers.ts:60-66`."
    *   Location: file 5, after line 647.
    *   Change: add a case:
        "  * Backend usage on the `finish_reason` chunk, no usage-only chunk, with `include_usage`: the client gets exactly one usage-only chunk, and no chunk with choices has `usage`. The existing test `handle-chatCompletion.test.ts:136-164` stays green with no change."

### [Issue 3] [`egm-implementation-readiness`, `egm-codebase-details`] - Severity: Medium
*   **Affected Scope:** [Lines 633-653](.local/specs/usage-recording-aborted-streams.md#L633-L653) (#### 5), [lines 738-765](.local/specs/usage-recording-aborted-streams.md#L738-L765) (#### 14)
*   **Discrepancy Description:** The tests need helper changes that no file entry lists: a returned `recordUsageEvent` mock, SSE helpers with per-chunk usage and with controlled ends, a mocked provider with `transformRequestBody`, a `usageRecorder` mock in `openai-forward.test.ts`, and a way to make a client abort or a `TimeoutError`.
*   **Rationale:** Without these, the developer must design the test infrastructure.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** Verified: `test-helpers.ts:269` (anonymous mock), `test-helpers.ts:212-213` (provider without the hook), `openai-forward.test.ts:1-5` (no `usageRecorder` mock).
*   ***Proposed Edit:***
    *   Location: new file entry after file 20 (before "### Verification Plan").
    *   Change: add
        ```
        #### 21. `endpoints/test-helpers.ts` (Modify)

        * **Type / Scope**: shared test helpers. PR 1 needs the first change. PR 2 and PR 3 need the others.
        * **Proposed Changes**:
          * `setupResponseTestMocks` creates the `recordUsageEvent` mock as a named `jest.fn` and returns it.
          * New `makeChatSseBodyWithUsage(model, contentChunks, { finalUsageChunk })`: each content chunk carries the cumulative `usage` of its choice (vLLM shape, F1). With `finalUsageChunk: true`, a usage-only chunk (`choices: []`) comes before `[DONE]`.
          * New `makeControlledSseStream(chunks, end)`: a `ReadableStream` that sends the SSE chunks, then ends with `end`: `"done"` (`[DONE]`), `"cut"` (close without `[DONE]`), `"abort"` (error with `new DOMException("aborted", "AbortError")`), `"timeout"` (error with `new DOMException("timed out", "TimeoutError")`) or `"hold"` (stays open).
          * `mockBackendFetch` passes the real hook to `createOpenAICompatible`. File 9 exports the hook as `addStreamUsageOptions`, so the mock imports it.
        * **Why**: files 5, 8 and 14 assert rows, and they need streams that end in each way of the table.
        ```
    *   Location: file 5, first bullet (line 636).
    *   Change: replace "a mock backend stream with per-chunk usage." with "`openai-forward.test.ts` calls `mock.module(\"../usageRecorder\", ...)` with a named `recordUsageEvent` mock, before the dynamic import (line 5). The backend body is `makeControlledSseStream` (file 21). An `\"abort\"` end acts as `req.signal` that aborts the backend fetch. A `\"timeout\"` end acts as the idle timeout."
    *   Location: file 14, first line of "Proposed Changes" (line 741).
    *   Change: add a first bullet: "  * Client abort: the test builds the `Request` with an `AbortController` signal. The mock server sends N chunks and then holds the stream open. The test reads N events from the response body and then calls `abort()`."
    *   Location: the PR list in "Delivery" (lines 548–554).
    *   Change: PR 1 adds "the first change of file 21". PR 2 adds "file 21 (SSE helpers)". PR 3 adds "file 21 (provider hook)".

### [Issue 4] [`egm-implementation-readiness`, `egm-codebase-details`] - Severity: Medium
*   **Affected Scope:** [Lines 650-653](.local/specs/usage-recording-aborted-streams.md#L650-L653) (#### 5)
*   **Discrepancy Description:** "Non-stream body read aborted … the guard writes one 0-token row" and "Stream aborted after the `200` … none from the guard" need `withEndpointGuards`. `openai-forward.test.ts` calls `forwardOpenAIStream` directly.
*   **Rationale:** The two cases cannot run in this file.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** Verified at `openai-forward.test.ts:121-128`. `handle-chatCompletion.test.ts` already has a mock upstream server and a `recordUsageEvent` mock.
*   ***Proposed Edit:***
    *   Location: lines 650–653.
    *   Change: delete the two bullets from file 5. Add them to file 8 (after line 677), with this lead-in: "  * In `handle-chatCompletion.test.ts`, through the guard:".

### [Issue 5] [`egm-codebase-details`, `egm-implementation-readiness`] - Severity: Medium
*   **Affected Scope:** [Lines 742-746](.local/specs/usage-recording-aborted-streams.md#L742-L746) (#### 14)
*   **Discrepancy Description:** Steps of 200/20 cannot start a compaction with `maxContextLength: 131072`. The mock server always runs three steps and returns 5/5 for a compaction call.
*   **Rationale:** The test as written cannot fail today, so it does not prove the double count.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** Verified at `deep-research.test.ts:40-60` and `:198-200`. A sum against the usage that the mock server actually sent does not depend on the number of steps or compactions.
*   ***Proposed Edit:***
    *   Location: lines 742–746.
    *   Change: replace the bullet with
        "  * PR 1, first commit: reuse the setup of the test `triggers context compaction when usage exceeds threshold` (`deep-research.test.ts:198`), with `serverUsageOverride` = 70000/5000 on the tool steps. The mock server adds the usage of each response that it sends to `backendUsageTotal`. Assert that the sum of `inputTokens` and `outputTokens` over all rows equals `backendUsageTotal`. Today the sum is larger by the compaction usage, so the test fails. The second commit removes the double count. Also assert that the stored response `usage` equals `backendUsageTotal`."

### [Issue 6] [`egm-codebase-details`, `egm-implementation-readiness`, `egm-style`] - Severity: Medium
*   **Affected Scope:** [Line 267](.local/specs/usage-recording-aborted-streams.md#L267) (table), [lines 628-631](.local/specs/usage-recording-aborted-streams.md#L628-L631), [lines 839-840](.local/specs/usage-recording-aborted-streams.md#L839-L840)
*   **Discrepancy Description:** `handle-embeddings.ts:50-54` and `handle-rerank.ts:43-47` turn an `AbortError` during `.json()` into `502`, so the guard records a node failure. No file changes or tests them. The coverage claim also fails for the Responses timeout part of row 270.
*   **Rationale:** Table row 267 is promised and has no code and no test.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** Verified in both handlers. The test files `handle-embeddings.test.ts` and `handle-rerank.test.ts` exist.
*   ***Proposed Edit:***
    *   Location: new file entry after file 21.
    *   Change: add
        ```
        #### 22. `endpoints/handle-embeddings.ts`, `endpoints/handle-rerank.ts` (Modify)

        * **Type / Scope**: TypeScript modules.
        * **Proposed Changes**: in the `catch` of `backendResponse.json()` (`handle-embeddings.ts:51-54`, `handle-rerank.ts:44-47`), throw an `AbortError` again. Other errors return `502`, as today.
        * **Why**: D3. The guard then sees `499` and writes the 0-token row (file 20).

        #### 23. `endpoints/handle-embeddings.test.ts`, `endpoints/handle-rerank.test.ts` (Modify)

        * **Type / Scope**: unit tests.
        * **Proposed Changes**: a client abort before the backend headers, and a client abort while the gateway reads the body: each gives `499` and one 0-token row with `success: true`.
        ```
    *   Location: file 14, after line 752.
    *   Change: add "  * Responses stream, idle timeout (the mock server holds the stream open): one row, `success: false`, tracker total."
    *   Location: "Delivery", PR 2 (line 552).
    *   Change: "Files 1–8, 16–20, 22, 23, …".

### [Issue 7] [`egm-implementation-readiness`, `egm-codebase-details`] - Severity: Medium
*   **Affected Scope:** [Lines 621-627](.local/specs/usage-recording-aborted-streams.md#L621-L627) (#### 4), [lines 706-709](.local/specs/usage-recording-aborted-streams.md#L706-L709) (#### 11)
*   **Discrepancy Description:** In `responses/stream.ts:225-228`, `onFinished` runs before `emitResponseLifecycle` and `controller.close()` in the same `try`. If the enqueue throws, the new `onFailed` writes a second row. After a client cancel, `enqueue` throws a `TypeError`, so `isAbortError` records a client abort as a failure. `openai-forward.ts` has the same pattern.
*   **Rationale:** G1 and D3 require exactly one row for each call.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** Verified in both files. Neither `ReadableStream` has a `cancel()` callback today.
*   ***Proposed Edit:***
    *   Location: file 4, after the `catch` bullets (after line 627). Same text in file 11, after line 709.
    *   Change: add
        "  * One row for each call: a local `recorded` flag. Each recording call checks and sets it, so the second recording call does nothing. The `ReadableStream` gets a `cancel()` callback that sets `clientCancelled = true`. The `catch` treats `isAbortError(e) || clientCancelled` as a client abort, because `controller.enqueue` after a client cancel throws a `TypeError`, not an `AbortError`."
    *   Location: file 5, after the abort case (line 638). Same idea in file 14.
    *   Change: add "  * The client cancels the response body (`reader.cancel()`) after 2 chunks: exactly one row, `success: true`."

### [Issue 8] [`egm-implementation-readiness`, `egm-codebase-details`, `egm-style`] - Severity: Medium
*   **Affected Scope:** [Lines 763-765](.local/specs/usage-recording-aborted-streams.md#L763-L765) (#### 14); **[outside range]** [lines 115-123](.local/specs/usage-recording-aborted-streams.md#L115-L123) (Open Questions)
*   **Discrepancy Description:** The Open Question 7 test has no assertion, and the fix is left to the developer. A `Request` that a test creates never aborts its `signal` by itself.
*   **Rationale:** Zero-Decision Rule.
*   ***AI Suggestion:*** PROPOSE FIX (owner decision: background runs take no request signal)
*   ***Justification:*** `runDeepResearch` already builds its background parameters with no signal (`handle-responses.ts:180`, `buildGenerationParams` without the last argument). A background run already has its own limits: the step deadline and `checkCancelled` (`generate.ts:185-194`). `runInBackground` passes `req.signal` (`handle-responses.ts:271`), although its comment says that the run outlives the request. With no request signal, the question goes away, and the test has a clear assertion.
*   ***Proposed Edit:***
    *   Location: file 12, new bullet after line 718.
    *   Change: "  * Background runs (Open Question 7): `paramsWith` takes an optional signal, and `runInBackground` gets `paramsWith()` with no signal, as `runDeepResearch` does (`:180`). The step deadline and `checkCancelled` still limit the run (`generate.ts:185-194`)."
    *   Location: lines 763–765.
    *   Change: replace with "  * Open Question 7: the test builds the `Request` with an `AbortController` signal. After the `202`, it calls `abort()`. Assert that the run reaches `completed` and writes one row with `success: true`."
    *   Location: **[outside range]** Open Questions, lines 115–123.
    *   Change: replace the section body with "None. Question 7 (`req.signal` in background runs) is resolved: background runs take no request signal (file 12)."

### [Issue 9] [`egm-codebase-details`, `egm-implementation-readiness`] - Severity: Medium
*   **Affected Scope:** [Line 715](.local/specs/usage-recording-aborted-streams.md#L715) (#### 12); **[outside range]** [lines 348-350](.local/specs/usage-recording-aborted-streams.md#L348-L350) (Component 3)
*   **Discrepancy Description:** File 12 sets `includeRawChunks` at the `streamText` call. Component 3 says that `buildGenerationParams` sets it.
*   **Rationale:** Two places for one setting; `generation-params.ts` is not a target file.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** File 12 is the more precise text. `buildGenerationParams` serves both `streamText` and `generateText`, so the call site is the right place.
*   ***Proposed Edit:***
    *   Location: **[outside range]** lines 348–350.
    *   Change: replace with "* `runStreaming` (`endpoints/handle-responses.ts`) calls `streamText` with `includeRawChunks: true`. `buildGenerationParams` does not change, because `generateText` does not take this option."

### [Issue 10] [`egm-codebase-details`, `egm-implementation-readiness`] - Severity: Medium
*   **Affected Scope:** [Lines 780-790](.local/specs/usage-recording-aborted-streams.md#L780-L790) (#### 16), [line 796](.local/specs/usage-recording-aborted-streams.md#L796) (#### 17), [lines 811-818](.local/specs/usage-recording-aborted-streams.md#L811-L818) (#### 19)
*   **Discrepancy Description:** The new module path breaks the dashboard `CLAUDE.md:68` rule. The `db` parameter type is not given. File 19 does not say how it imports the module.
*   **Rationale:** The developer must choose a location, a type and an import pattern.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** `lib/calls/` already exists. `tests/system/db.integration.test.ts:10` uses the proposed `db` type. `tests/system/guard.ts:27` exports `ensureSystemReady`.
*   ***Proposed Edit:***
    *   Location: file 16 header and body.
    *   Change: path `packages/xinity-ai-dashboard/src/lib/server/lib/calls/usage-rollup.ts`. Add: "The `db` parameter has the type `ReturnType<ReturnType<typeof preconfigureDB>[\"getDB\"]>` from `common-db`, as in `tests/system/db.integration.test.ts:10`."
    *   Location: file 17, line 796.
    *   Change: import from `$lib/server/lib/calls/usage-rollup`.
    *   Location: file 19, line 814.
    *   Change: add "The test calls `ensureSystemReady()` (`tests/system/guard.ts`) and imports the module by relative path (`../../packages/xinity-ai-dashboard/src/lib/server/lib/calls/usage-rollup`). No system test imports dashboard code today, so this is a new pattern."

### [Issue 11] [`egm-codebase-details`] - Severity: Medium
*   **Affected Scope:** [Lines 726-735](.local/specs/usage-recording-aborted-streams.md#L726-L735) (#### 13)
*   **Discrepancy Description:** `collector.flush()` and `saveResponse` (`generate.ts:210`, `:219`) run before `logChatUsage` (`:220`). If one of them throws, a successful run writes no row.
*   **Rationale:** This breaks "one usage event for each forwarded call".
*   ***AI Suggestion:*** PROPOSE FIX (owner decision: record before the save)
*   ***Justification:*** With D5, `logChatUsage` uses `result.totalUsage` and `responseText`. Neither depends on the collector, so the call can move before `collector.flush()`. The backend did the work, so the row stays `success = true` if the save fails later.
*   ***Proposed Edit:***
    *   Location: file 13, the D5 bullet (lines 734–735).
    *   Change: replace with "  * D5: the final `logChatUsage` uses `result.totalUsage`. It moves before `collector.flush()` (`:210`), so a later failure in `flush` or `saveResponse` does not lose the row. The stored response keeps `finalUsage`."

### [Issue 12] [`egm-style`] - Severity: Medium
*   **Affected Scope:** [Lines 546-556](.local/specs/usage-recording-aborted-streams.md#L546-L556) (### Delivery)
*   **Discrepancy Description:** "Each PR is small, can be reviewed alone, and is useful alone" contradicts "PR 3 depends on PR 2".
*   **Rationale:** Self-contradiction; "small" is not measurable.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** The dependency is real (tracker, `recordFailedRequest` with usage).
*   ***Proposed Edit:***
    *   Location: line 546 and line 556.
    *   Change: line 546 becomes "Each PR can be reviewed alone. PR 3 depends on PR 2 (the tracker and `recordFailedRequest` with usage). PR 1 and PR 2 are useful alone." Delete the sentence at line 556.

### [Issue 13] [`egm-style`] - Severity: Medium
*   **Affected Scope:** [Line 591](.local/specs/usage-recording-aborted-streams.md#L591) (#### 2)
*   **Discrepancy Description:** "The last chunk wins" contradicts "A smaller value never replaces a larger one" (line 575).
*   **Rationale:** The test case states the wrong rule.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** Line 575 is the rule; line 596 tests it.
*   ***Proposed Edit:***
    *   Location: lines 591–592.
    *   Change: "  * One choice: the tracker keeps the largest reported values; `total` equals the prompt plus the completion of the last chunk."

### [Issue 14] [`egm-style`] - Severity: Medium
*   **Affected Scope:** [Line 622](.local/specs/usage-recording-aborted-streams.md#L622), [lines 641-642](.local/specs/usage-recording-aborted-streams.md#L641-L642)
*   **Discrepancy Description:** "Backend error event and no `[DONE]`" reads as one condition. One test bullet joins two cases.
*   **Rationale:** The table lists them as different ends.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** Each end needs its own test (Verification Plan, line 839).
*   ***Proposed Edit:***
    *   Location: line 622.
    *   Change: "Backend error event or no `[DONE]`".
    *   Location: lines 641–642.
    *   Change: two bullets: "  * Backend error event mid-stream: `success: false` with the last usage." and "  * Idle timeout (`\"timeout\"` end, file 21): `success: false` with the last usage."

### [Issue 15] [`egm-style`, `egm-implementation-readiness`, `egm-codebase-details`] - Severity: Medium
*   **Affected Scope:** [Lines 618-620](.local/specs/usage-recording-aborted-streams.md#L618-L620) (#### 4)
*   **Discrepancy Description:** The fallback path does not say which tracker method it calls, or with which choice index.
*   **Rationale:** Unrecognized chunks can have missing or malformed `choices`.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** One rule for both paths keeps the counting in one place (Component 1).
*   ***Proposed Edit:***
    *   Location: lines 618–620.
    *   Change: "The fallback path for unrecognized chunks reads `usage` (if `BackendUsageSchema` accepts it) and gives it to the tracker: `observeFinal` when `choices` is missing or empty, else `observeChunk` with `choices[0].index` (0 when absent). It removes `usage` before forwarding."

### [Issue 16] [`egm-style`] - Severity: Medium
*   **Affected Scope:** [Lines 637-640](.local/specs/usage-recording-aborted-streams.md#L637-L640), [line 744](.local/specs/usage-recording-aborted-streams.md#L744)
*   **Discrepancy Description:** `recordUsageEvent` has no definition. The text changes between "call" and "row".
*   **Rationale:** "Call" also means an inference call in this document.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** Human readers also need to know what the tests count.
*   ***Proposed Edit:***
    *   Location: file 5, start of "Proposed Changes" (line 636).
    *   Change: add "The tests mock `recordUsageEvent` (`src/usageRecorder.ts`). `recordUsage` and `recordFailedRequest` call it one time for each `usage_event` row, so one mock call is one row."
    *   Location: lines 637, 639 and 744.
    *   Change: "one `recordUsageEvent` call with" → "one row with"; "one call with" → "one row with"; "the sum of all `recordUsageEvent` calls" → "the sum over all rows" (already in Issue 5).

### [Issue 17] [`egm-style`, `egm-implementation-readiness`, `egm-codebase-details`] - Severity: Medium
*   **Affected Scope:** [Lines 753-755](.local/specs/usage-recording-aborted-streams.md#L753-L755) (#### 14)
*   **Discrepancy Description:** "Responses stream without `includeRawChunks`: the abort test above fails" is not a test. It does not say which test.
*   **Rationale:** The developer cannot write it.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** The two abort tests already protect the option.
*   ***Proposed Edit:***
    *   Location: lines 753–755.
    *   Change: "  * No separate test protects `includeRawChunks`. The two abort tests above call `runStreaming`. If a change removes the option, the tracker sees no `raw` part, the row has 0 tokens, and both tests fail (D2 risk)."

### [Issue 18] [`egm-style`, `egm-codebase-details`] - Severity: Medium
*   **Affected Scope:** [Lines 823-827](.local/specs/usage-recording-aborted-streams.md#L823-L827) (#### 20)
*   **Discrepancy Description:** The text does not say that the failure branch excludes `499`. The call example uses `auth` and `modelInfo`, not `resolved.auth` and `resolved.modelInfo`.
*   **Rationale:** A reader can expect two rows; the example does not compile.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** Verified: `endpoint-guards.ts:77` has `res.status !== 499`. `ResolvedModel` (`ai-sdk.ts:11-18`) has `auth`, `modelInfo` and `originalModel`.
*   ***Proposed Edit:***
    *   Location: lines 823–827.
    *   Change: "`noteFailedRequest` (`:76-81`) gets a second branch. When `resolved` is set and the status is `499`, it calls `recordUsage({ usage: undefined, auth: resolved.auth, modelInfo: resolved.modelInfo, callStartTime, logCalls: false, deployment: resolved.originalModel })`. The failure branch already excludes `499` (`res.status !== 499`, `:77`), so a call gets one row."

### [Issue 19] [`egm-codebase-details`] - Severity: Low
*   **Affected Scope:** [Lines 561-562](.local/specs/usage-recording-aborted-streams.md#L561-L562)
*   **Discrepancy Description:** Files 15–19 are relative to the repository root.
*   **Rationale:** One base for all paths.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** One sentence removes the doubt.
*   ***Proposed Edit:***
    *   Location: lines 561–562.
    *   Change: "The paths of files 1–14 and 20–23 are relative to `packages/xinity-ai-gateway/src/llm-forward/`. The paths of files 15–19 are relative to the repository root."

### [Issue 20] [`egm-codebase-details`] - Severity: Low
*   **Affected Scope:** [Lines 582-583](.local/specs/usage-recording-aborted-streams.md#L582-L583) (#### 1)
*   **Discrepancy Description:** `BackendUsageSchema` is `.nullable().optional()`.
*   **Rationale:** "without `null`" leaves `undefined` in the type.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** Verified at `backend-schemas.ts:14-24`.
*   ***Proposed Edit:***
    *   Location: lines 582–583.
    *   Change: "`BackendUsage` is `NonNullable<z.infer<typeof BackendUsageSchema>>` (`backend-schemas.ts`)."

### [Issue 21] [`egm-codebase-details`] - Severity: Low
*   **Affected Scope:** [Lines 673-674](.local/specs/usage-recording-aborted-streams.md#L673-L674) (#### 8)
*   **Discrepancy Description:** The fixture must name the dot-path entry.
*   **Rationale:** `extractAllowedRequestParams` takes dot-paths mapped to primitive types (`util.ts:285-311`).
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** Cheap and exact.
*   ***Proposed Edit:***
    *   Location: lines 673–674.
    *   Change: "For chat, also when the model has `requestParams: { \"stream_options.continuous_usage_stats\": \"boolean\" }` and the client sends `stream_options.continuous_usage_stats: false`."

### [Issue 22] [`egm-implementation-readiness`] - Severity: Low
*   **Affected Scope:** [Lines 783](.local/specs/usage-recording-aborted-streams.md#L783), [lines 797-801](.local/specs/usage-recording-aborted-streams.md#L797-L801) (#### 16, 17)
*   **Discrepancy Description:** The per-application query has no `loggedCalls`. Line references are off. The top-5 behavior for applications with only failed rows is not stated.
*   **Rationale:** Precision.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** Verified in `+page.server.ts:187-216`.
*   ***Proposed Edit:***
    *   Location: lines 797–800.
    *   Change: "Daily chart query (`:187-201`): `WHERE` uses the organization only. `totalCalls` and `loggedCalls` use `FILTER (WHERE success)`. Token sums read all rows. Per-application query (`:203-216`): the same `WHERE`. `totalCalls` uses `FILTER (WHERE success)`, `totalTokens` reads all rows, and `ORDER BY` uses the filtered count. An application with only failed rows has 0 calls, so it shows only when fewer than 5 applications have calls."

### [Issue 23] [`egm-implementation-readiness`] - Severity: Low
*   **Affected Scope:** [Lines 602-605](.local/specs/usage-recording-aborted-streams.md#L602-L605) (#### 3)
*   **Discrepancy Description:** The `recordTokenUsage` options are not decided.
*   **Rationale:** With `deployment`, cut streams feed `generationTokensPerSecond`.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** `FailedRequestContext` has no `deployment` (`usage.ts:74-78`). A cut stream does not show a normal generation rate.
*   ***Proposed Edit:***
    *   Location: line 604, after "calls `recordTokenUsage`".
    *   Change: add "with no `deployment`, so a failed call does not add to `generationTokensPerSecond`".

### [Issue 24] [`egm-implementation-readiness`] - Severity: Low
*   **Affected Scope:** [Lines 732-733](.local/specs/usage-recording-aborted-streams.md#L732-L733) (#### 13)
*   **Discrepancy Description:** The cancel `recordUsage` call does not spread `logFields`.
*   **Rationale:** `auth`, `modelInfo` and `callStartTime` come from `logFields`.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** Same form as file 12.
*   ***Proposed Edit:***
    *   Location: lines 732–733.
    *   Change: "call `recordUsage({ ...logFields, usage: result.totalUsage, logCalls: false, deployment: originalModel })`."

### [Issue 25] [`egm-implementation-readiness`] - Severity: Low
*   **Affected Scope:** [Lines 551-552](.local/specs/usage-recording-aborted-streams.md#L551-L552), [lines 771-775](.local/specs/usage-recording-aborted-streams.md#L771-L775)
*   **Discrepancy Description:** PR 2 ships doc text that also covers Responses streams, which PR 3 fixes.
*   **Rationale:** The docs are wrong between PR 2 and PR 3.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** One sentence per PR.
*   ***Proposed Edit:***
    *   Location: file 15, first bullet (line 771).
    *   Change: start the paragraph with "For chat and completions, …" (PR 2). Add: "PR 3 adds one sentence: the same rules apply to the Responses API."

### [Issue 26] [`egm-implementation-readiness`] - Severity: Low
*   **Affected Scope:** [Lines 843-851](.local/specs/usage-recording-aborted-streams.md#L843-L851)
*   **Discrepancy Description:** The manual test covers only a chat abort.
*   **Rationale:** Cut streams and Responses aborts are not checked by hand.
*   ***AI Suggestion:*** DECLINE
*   ***Justification:*** The unit tests cover each table row. The manual test checks the one thing that unit tests cannot: real vLLM per-chunk usage and the `ollama` field acceptance.
*   ***Proposed Edit:*** none.

### [Issue 27] [`egm-style`] - Severity: Low
*   **Affected Scope:** lines 571, 574, 580, 606, 615, 702–704, 718, 726, 730–731
*   **Discrepancy Description:** Unclear wording (ST-11 to ST-17).
*   **Rationale:** Precision.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** Each change is one phrase.
*   ***Proposed Edit:***
    *   571: "`startCall(): void` ends the record of the current backend call and starts a new record."
    *   574: "for the index" → "for that choice index".
    *   580: "It adds all calls." → "It sums the totals of all calls."
    *   606: "and the Prometheus agreement" → "and so that the Prometheus token metrics match `usage_event` (Non-Functional Requirements)".
    *   615: "vLLM sends one choice for each chunk." → "Each vLLM chunk carries one choice (F1)."
    *   702–704: "`start-step` calls …" → "On a `start-step` part, the loop calls `tracker.startCall()`. On a `raw` part, the loop reads `rawValue.usage`."
    *   718: "`idle?.clear()`" → "`idle?.clear()` (`idle` is the idle timer from `createIdleTimeout`, `handle-responses.ts`)".
    *   726: "adds `step.usage`" → "sums `step.usage`".
    *   730–731: "keep their behavior" → "keep their current error handling".

### [Issue 28] [`egm-style`] - Severity: Low
*   **Affected Scope:** [Line 745](.local/specs/usage-recording-aborted-streams.md#L745)
*   **Discrepancy Description:** "The second commit fixes it": "it" is not clear.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** Issue 5 rewrites this text ("The second commit removes the double count").
*   ***Proposed Edit:*** in Issue 5.

### [Issue 29] [`egm-style`] - Severity: Low
*   **Affected Scope:** [Lines 773-777](.local/specs/usage-recording-aborted-streams.md#L773-L777) (#### 15)
*   **Discrepancy Description:** New term "a stream that the backend breaks"; "the usage records".
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** The document uses "cut stream" and "ends without `[DONE]`".
*   ***Proposed Edit:*** "A stream that the backend breaks" → "A stream that ends without `[DONE]` (a cut stream)". "the usage records count" → "the `usage_event` rows count".

### [Issue 30] [`egm-style`] - Severity: Low
*   **Affected Scope:** lines 788, 801, 827
*   **Discrepancy Description:** Informal verbs.
*   ***AI Suggestion:*** PROPOSE FIX for line 788 only; DECLINE the rest.
*   ***Justification:*** "Goes away" is a phrasal verb. Lines 801 and 827 are clear. Issue 18 rewrites line 827.
*   ***Proposed Edit:*** 788: "the `WHERE \"success\"` clause goes away" → "the `WHERE \"success\"` clause is removed".

### [Issue 31] [`egm-style`] - Severity: Low
*   **Affected Scope:** [Lines 814-818](.local/specs/usage-recording-aborted-streams.md#L814-L818) (#### 19)
*   **Discrepancy Description:** Phrase order; the second case has no expected token values.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** A test needs exact values.
*   ***Proposed Edit:*** "insert one success row (100/10) and one failed row (50/5) for the same key and model, both dated 31 days ago." and "A second case: one failed row (50/5) gives `total_calls = 0` and tokens 50/5."

### [Issue 32] [`egm-style`] - Severity: Low
*   **Affected Scope:** lines 836, 844–845
*   **Discrepancy Description:** The dashboard `bun test` has no directory. Step 1 does not say `curl`.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** One phrase each.
*   ***Proposed Edit:*** 836: "`bun test` in `packages/xinity-ai-dashboard`". 844: "Send a streaming chat request with `curl` and `max_tokens: 500`."

### [Issue 33] [`egm-style`] - Severity: Low
*   **Affected Scope:** line 684 vs line 346
*   **Discrepancy Description:** Spread form vs literal.
*   ***AI Suggestion:*** DECLINE
*   ***Justification:*** Component 3 states the value that the backend gets. File 9 states how the code builds it. The spread keeps the client's other `stream_options` fields. The two texts do not conflict.
*   ***Proposed Edit:*** none.

### [Issue 34] [`egm-style`] - Severity: Low
*   **Affected Scope:** line 855
*   **Discrepancy Description:** "*Drafted with EGM*" is tooling metadata.
*   ***AI Suggestion:*** DECLINE
*   ***Justification:*** It is a provenance marker of the EGM workflow. It does not mislead a reader.
*   ***Proposed Edit:*** none.

### [Issue 35] [`egm-style`] - Severity: Low
*   **Affected Scope:** lines 548–554
*   **Discrepancy Description:** PR scope lists have no verbs.
*   ***AI Suggestion:*** DECLINE
*   ***Justification:*** A list of file numbers is clear without a verb.
*   ***Proposed Edit:*** none.

### [Issue 36] [`egm-codebase-details`] - Severity: Low
*   **Affected Scope:** lines 614–615
*   **Discrepancy Description:** `observeChunk` "with the index of each choice" gives one chunk's usage to every choice of a multi-choice chunk.
*   ***AI Suggestion:*** DECLINE
*   ***Justification:*** F1 (lines 220–228) states that a vLLM chunk carries one choice and its usage counts that choice only. Issue 27 links line 615 to F1.
*   ***Proposed Edit:*** none.

### [Issue 37] [`egm-codebase-details`] - Severity: Low
*   **Affected Scope:** lines 820–827
*   **Discrepancy Description:** A `499` from an abort in `processMessageMedia` writes a D3 row, although nothing was forwarded.
*   ***AI Suggestion:*** DECLINE
*   ***Justification:*** D3 (lines 171–177) covers "aborts before the response starts", and a node was already selected. The row is the intended behavior.
*   ***Proposed Edit:*** none.

---

# Round 2

**Target:** `.local/specs/usage-recording-aborted-streams.md` (lines 538–977)
**Summary:** 11 Major: 11 PROPOSE FIX. 12 Nit: 9 PROPOSE FIX, 2 DECLINE, 1 settled (not re-opened).
The Elephant checked each code claim. Each claim was true.

**Owner decisions inside the proposals:** R2-01 (forward the backend's own usage object), R2-04 (record before the final enqueue; `cancel()` only sets a flag), R2-08 (the two dashboard queries move into the new module, so a system test covers them).

### [R2-01] [`egm-implementation-readiness`, `egm-codebase-details`, `egm-style`] - Severity: Medium
*   **Affected Scope:** lines 627–634 (#### 4)
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** Forwarding the backend's own usage object keeps the detail fields, so the bytes do not change (G3). vLLM always sends a usage-only chunk, so this path runs only for a backend without per-chunk usage. For that backend, the last usage object is the final usage.
*   ***Proposed Edit:*** replace the "Usage-only chunk fallback (G3)" bullet with:
    "  * Synthesized usage-only chunk (G3): the loop keeps the last `usage` object that the backend sent, without change (`lastBackendUsage`). When `includeUsage` is true, the stream reaches `[DONE]`, no usage-only chunk arrived, and `lastBackendUsage` and `lastChunk` both exist, the gateway sends one chunk `{ id, object, created, model: originalModel, choices: [], usage: lastBackendUsage }` (`id`, `object` and `created` from `lastChunk`). It goes after the `synthesizeFinal` chunks (`:222-227`) and before `[DONE]`. Otherwise it sends no usage chunk, as today. The test mock (`endpoints/test-helpers.ts:60-66`) puts the final usage on the `finish_reason` chunk, and the existing test `handle-chatCompletion.test.ts:136-164` depends on it."

### [R2-02] [`egm-implementation-readiness`, `egm-codebase-details`] - Severity: Medium
*   **Affected Scope:** lines 721–726 (#### 9), 931–933 (#### 21)
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** A module with no I/O is not mocked, so the tests and the provider use the same function, and the mocked `backend-fetch` surface does not change.
*   ***Proposed Edit:***
    *   New file entry `#### 24. stream-usage-options.ts (Create)`: "TypeScript module, no I/O. Exports `addStreamUsageOptions(args)`: when `args.stream === true`, it returns `args` with `stream_options: { ...args.stream_options, include_usage: true, continuous_usage_stats: true }`; otherwise it returns `args` unchanged. Why: D2, F5. `backend-fetch.ts` and `test-helpers.ts` import it, so `mockBackendFetch` does not need a new export."
    *   File 9: "pass `transformRequestBody: addStreamUsageOptions` (file 24) to `createOpenAICompatible`." Delete the sentence about the exported function in `backend-fetch.ts`.
    *   File 10: add "A direct unit test of `addStreamUsageOptions`: a streaming body gets both flags and keeps other `stream_options` fields; a non-streaming body does not change."
    *   File 21: "`mockBackendFetch` imports `addStreamUsageOptions` from `../stream-usage-options` and passes it as `transformRequestBody`."
    *   Paths sentence: "files 1–14 and 20–24". PR 3 adds file 24.

### [R2-03] [`egm-implementation-readiness`, `egm-codebase-details`] - Severity: Medium
*   **Affected Scope:** lines 819–820 (#### 14), file 21
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Proposed Edit:*** file 21, new bullet: "  * The `createIdleTimeout` mock keeps each controller that it creates. A new export `fireIdleTimeout()` aborts the most recent one with `new DOMException(\"timed out\", \"TimeoutError\")`. By default, no timeout fires, as today." File 14 timeout case: "Responses stream, idle timeout: the mock server holds the stream open after 2 chunks, and the test calls `fireIdleTimeout()`: one row, `success: false`, tracker total."

### [R2-04] [`egm-implementation-readiness`, `egm-codebase-details`, `egm-style`] - Severity: Medium
*   **Affected Scope:** lines 642–648 (#### 4), 669–670 (#### 5), 750–753 (#### 11), 815–816 (#### 14)
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** `readSSEStream` holds the reader, so `cancel()` cannot stop the read at once. In production, Bun aborts `req.signal`, and the backend read throws `AbortError`. The flag covers only the short time between the cancel and that abort. If the code records before the final enqueue, a late cancel cannot change a `[DONE]` or cut result.
*   ***Proposed Edit:***
    *   File 4: replace the "One row for each call" bullet with three bullets:
        "  * Record first: on the `[DONE]` path and the cut path, the code records the row before the final `enqueue` and `controller.close()`."
        "  * One row for each request: a local `recorded` flag. Each recording function checks and sets it, so a second invocation does nothing."
        "  * Client cancel: the `ReadableStream` gets a `cancel()` callback that only sets `clientCancelled = true`. Bun then aborts `req.signal`, and the backend read throws `AbortError`. The `catch` treats `isAbortError(e) || clientCancelled` as a client abort: it records the row, logs at `info` level, and closes the controller in a `try`. It does not call `handleStreamError`, which logs every other error at error level (`util.ts:171-175`)."
    *   File 5 cancel case: "The backend stream is gated after chunk 2 (file 21). The test reads 2 chunks, calls `reader.cancel()`, then releases chunk 3. The gateway's `enqueue` of chunk 3 throws a `TypeError`: exactly one row, `success: true`."
    *   File 11: "the same three rules as file 4. `onFinished` already runs before `emitResponseLifecycle` and `controller.close()` (`stream.ts:225-228`)."
    *   File 14: replace the Responses cancel case with "  * No separate test for the `recorded` flag in `stream.ts`: the race (a client cancel between `onFinished` and `response.completed`) cannot be made on purpose in a unit test. The file 5 cancel test covers the same rules in `openai-forward.ts`."
    *   File 21, `makeControlledSseStream`: add an option `gateAfter: n`. The stream sends chunk n+1 and later chunks only after the test calls the returned `release()`.

### [R2-05] [`egm-implementation-readiness`, `egm-codebase-details`] - Severity: Medium
*   **Affected Scope:** lines 925–934 (#### 21), file 14 backend error case
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Proposed Edit:*** file 21: "The `\"abort\"` and `\"timeout\"` ends use `controller.error()`. Only file 5 uses them, with a `Response` that the test builds directly, because `controller.error()` escapes `Bun.serve` on Linux (`handle-chatCompletion.test.ts:1068-1071`). Endpoint tests (files 8, 14, 23) use `\"hold\"` with an `AbortController` on the `Request` for a client abort, `fireIdleTimeout()` for a timeout, and `\"cut\"` or an HTTP `500` for a backend failure." File 14 backend error case: "Responses stream with a tool, the mock server answers step 2 with HTTP `500`: one row, `success: false`, usage of step 1 (F6)."

### [R2-06] [`egm-implementation-readiness`, `egm-codebase-details`] - Severity: Medium
*   **Affected Scope:** file 21, file 8, file 23
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Proposed Edit:*** file 21: "`clearAll()` also calls `recordUsageEvent.mockClear()`. Each test that starts a background run waits for the run's final status before it ends, so no row arrives in the next test." File 8 and file 23: "`handle-completions.test.ts:50` and `handle-embeddings.test.ts:43` change to a named `recordUsageEvent` mock with `mockClear()` in `beforeEach`, as `handle-rerank.test.ts:41-64` does."

### [R2-07] [`egm-implementation-readiness`, `egm-codebase-details`] - Severity: Medium
*   **Affected Scope:** lines 888–900 (#### 19)
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Proposed Edit:*** file 19: "Fixtures: one organization, one application and one API key, created as in `tests/system/db.integration.test.ts:12-45`. Case 1 uses model `model-a`. Case 2 uses model `model-b`, so `ON CONFLICT` (`+page.server.ts:62-68`) keeps the two summary rows apart. `afterAll` deletes the test rows from `usage_summary` and `usage_event`, then the fixtures."

### [R2-08] [`egm-implementation-readiness`] - Severity: Medium
*   **Affected Scope:** files 3, 16, 17, 19
*   ***AI Suggestion:*** PROPOSE FIX (owner decision: move two queries)
*   ***Justification:*** D1 lists "a test" as the control for its known risk. A SvelteKit `load` function is not easy to test. The queries in a plain module are easy to test.
*   ***Proposed Edit:***
    *   File 16: the module also exports `dailyUsage(db, orgId)` and `topApplications(db, orgId)`, moved from `+page.server.ts:187-216` with the new SQL. Rename the module to `usage-queries.ts`.
    *   File 17: the load function calls the two new functions.
    *   File 19: a third case: one success row (100/10) and one failed row (50/5) today. `dailyUsage` gives `totalCalls = 1` and tokens 150/15. `topApplications` gives `totalCalls = 1` and `totalTokens = 165`.
    *   New file entry `#### 25. usage.test.ts (Create)` (gateway): "`recordFailedRequest` with usage writes the tokens, `success: false` and `logged: false`, and calls `recordTokenUsage` with no `deployment`. Without usage, it writes 0/0." PR 2.

### [R2-09] [`egm-style`] - Severity: Medium
*   **Affected Scope:** lines 572–583, 642–643
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Proposed Edit:*** file 1: "record" → "entry" ("ends the entry of the current backend call and starts a new entry"; "starts an entry if none is open"); "For each call" → "For each backend call"; "the totals of all calls" → "the totals of all backend calls"; "if no call has usage" → "if no backend call has usage". File 4: R2-04 already uses "request", "recording function" and "invocation".

### [R2-10] [`egm-style`, `egm-codebase-details`, `egm-implementation-readiness`] - Severity: Medium
*   **Affected Scope:** lines 617–626 (#### 4), 743–747 (#### 11), file 1
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** One function keeps the counting rules in one place, as Component 1 promises.
*   ***Proposed Edit:***
    *   File 1, new bullet: "  * `observeParsedChunk(tracker, chunk: unknown): void`: if `chunk` is an object and `BackendUsageSchema` parses its `usage` to a non-null value, it calls `observeFinal(usage)` when `choices` is missing or empty, else `observeChunk(usage, choices[0].index ?? 0)`. It ignores every other value. Each vLLM chunk carries at most one choice."
    *   File 4: replace the first tracker bullet and the fallback text with "Each parsed chunk, and each unrecognized chunk, goes to `observeParsedChunk` (file 1). The fallback path then removes `usage` before forwarding."
    *   File 11: "On a `raw` part, the loop calls `observeParsedChunk(tracker, part.rawValue)`."
    *   File 2: add cases: a chunk with `usage: null`, a chunk without `choices`, a value that is not an object.

### [R2-11] [`egm-style`] - Severity: Medium
*   **Affected Scope:** lines 911–912 (#### 20)
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Proposed Edit:*** "Tests: file 8 (abort before the headers, for chat and completions; body-read abort and stream abort after the `200`, for chat) and file 23 (embeddings and rerank)."

### [R2-12 … R2-21] Nits - Severity: Low
*   ***AI Suggestion:*** PROPOSE FIX for R2-12, R2-13, R2-15, R2-16, R2-17, R2-18, R2-19, R2-20, R2-21. DECLINE for R2-14 and R2-22. R2-23 is settled.
*   ***Proposed Edits:***
    *   R2-12: `:198` → `:199`; "70000/5000" → "70000 input / 5000 output tokens".
    *   R2-13: file 13 D5 bullet: "It moves, with the `responseText` line (`:212`), before `collector.flush()` (`:210`), so a later failure in `saveResponse` does not lose the row."
    *   R2-15: file 5: "Add `mock.module(\"../usageRecorder\", ...)` with a named `recordUsageEvent` mock before the dynamic import at `openai-forward.test.ts:5`. An `\"abort\"` end simulates the backend fetch that `req.signal` aborts."
    *   R2-16: file 1: "After `observeFinal`, the tracker ignores `observeChunk` for the same backend call."
    *   R2-17: file 15: "PR 3 adds one sentence: the same rules apply to the Responses API, including blocking and background runs (D4)."
    *   R2-18: Delivery PR 1: "The two commits merge together."
    *   R2-19: Verification: "`bun test src/` in `packages/xinity-ai-dashboard`."
    *   R2-20: Delivery: "PR 1 and PR 2 can merge without the others. PR 3 must merge after PR 2." File 2 case 2: "One choice: `total()` equals the prompt plus the completion of the last chunk."
    *   R2-21: "Open Question 7" → "background runs with no request signal" (files 12 and 14); file 13 "Why": "D3, D4, D5"; doc comment: "Failed calls are excluded from call counts. Their tokens are included in token sums."; "fewer than 5 applications have calls (`LIMIT 5`)".
    *   R2-14 DECLINE: the plain collector has no counter. One counter for both collectors is simpler than two code paths. The imports follow from the named functions.
    *   R2-22 DECLINE: each pair is clear in context, and `:37-70` includes the doc comment and signature.
