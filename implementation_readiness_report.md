# Implementation Readiness Report (Stage 9, Round 1)

**Target:** `.local/specs/usage-recording-aborted-streams.md`, `DetailedRange` = lines 542–855 ("Detailed Implementation Plan" to the end)
**Preset:** Implementation plan only
**Goldfish context:** none (reviewers read the files that the document references)
**Dispatch:** direct (three reviewers in parallel, fresh contexts)

## Reviewer Status

| Reviewer | Standard | Status | Raw findings |
| --- | --- | --- | --- |
| `egm-implementation-readiness` | `implementation-readiness-standard.md` | completed | 1 🔴, 6 🟡, 9 🟢 |
| `egm-codebase-details` | `implementation-readiness-standard.md` | completed | 1 🔴, 10 🟡, 6 🟢 |
| `egm-style` | none (persona rules) | completed | 1 🔴, 7 🟡, 13 🟢 (the persona numbered its findings 1–25) |

**Verdict:** not ready to implement. Two reviewers said this. The style reviewer did not give a verdict. The round is **not clean**: it has 1 Blocker and 17 Major findings that are not settled.

The Elephant (main context) checked each code claim in the repository before it classified the finding. Each code claim that the table cites was true.

## Consolidated Findings

Raw ids: `IR` = implementation readiness, `CD` = codebase details, `ST` = style. The number is the reviewer's own number.

### 🔴 Blocker

| Id | Lines | Finding | Raw findings |
| --- | --- | --- | --- |
| R1-01 | 728–731 | File 13 says that a blocking-run client abort records nothing. D3 (187–188), Component 4 (375–377), table row 271 and the file 14 test (761–762) all say it records the finished steps with `success = true`. | IR-B1, CD-B1, ST-1 |

### 🟡 Major

| Id | Lines | Finding | Raw findings |
| --- | --- | --- | --- |
| R1-02 | 616–618, 646–647 | The output filter removes `usage` from every chunk with choices. The shared mock puts the final usage on the `finish_reason` chunk (`endpoints/test-helpers.ts:60-66`). The existing test `handle-chatCompletion.test.ts:136-164` asserts that `"usage"` is in the output, so it will fail. A backend with this chunk shape gives a client no usage, which breaks G3. | IR-M1, CD-M1 |
| R1-03 | 633–653, 738–765 | The plan needs test infrastructure changes that it does not list. `setupResponseTestMocks` does not return its `recordUsageEvent` mock (`test-helpers.ts:269`). No SSE helper sends per-chunk usage, or cuts or aborts a stream. The `mockBackendFetch` provider has no `transformRequestBody` (`test-helpers.ts:212-213`). `openai-forward.test.ts` does not mock `usageRecorder`. The plan does not say how a test makes a client abort or a `TimeoutError`. | IR-M2, CD-M3, CD-M2 (part), CD-N6 (part) |
| R1-04 | 650–653 | Two file 5 cases need `withEndpointGuards`. `openai-forward.test.ts` calls `forwardOpenAIStream` directly, so the guard never runs. | IR-M3, CD-M2 |
| R1-05 | 742–746 | The PR 1 numbers (200/20 steps) cannot start a compaction. The mock model has `maxContextLength: 131072`. The existing compaction test needs 70000/5000 (`deep-research.test.ts:198-200`). The mock server always runs three steps and returns 5/5 for a compaction call. | CD-M4, IR-M2 (part) |
| R1-06 | 267, 628–631, 839–840 | `handle-embeddings.ts:50-54` and `handle-rerank.ts:43-47` turn an `AbortError` during `.json()` into `502`. So the guard records a node failure, and the 499 path of D3 never runs. No file fixes or tests this. The coverage claim (839–840) fails for table row 267. It also fails for the Responses timeout part of row 270. | CD-M5, IR-M4, ST-10 |
| R1-07 | 621–627, 706–709 | Nothing makes sure that a call gets exactly one row. In `responses/stream.ts:225-228`, `onFinished` runs before `emitResponseLifecycle` and `controller.close()` in the same `try`. If the enqueue throws, the new `onFailed` writes a second row. After a client cancel, `enqueue` throws a `TypeError`, not an `AbortError`, so `isAbortError` records the abort as a failure (also `openai-forward.ts`). | IR-M5, CD-M7 |
| R1-08 | 763–765 | The Open Question 7 test has no assertion, and the plan does not decide the fix. A `Request` that a test creates never aborts its `signal` by itself, so the plan must also say how the test makes the abort. | IR-M6, CD-M8, ST-8 |
| R1-09 | 715 vs 348–350 | File 12 sets `includeRawChunks` at the `streamText` call. Component 3 says that `buildGenerationParams` sets it. `generation-params.ts` is not a target file. | CD-M6, IR-N1 |
| R1-10 | 780–790, 811–818 | `src/lib/server/usage-rollup.ts` breaks the rule in the dashboard `CLAUDE.md:68` (helpers go in topic folders under `src/lib/server/lib/`). The new `db` parameter type is not given. The plan does not say how file 19 imports the module. | CD-M9, IR-N3 |
| R1-11 | 728–731 | In `generate.ts:210-220`, `collector.flush()` and `saveResponse` run before `logChatUsage`. If one of them throws, a successful run writes no row. | CD-M10 |
| R1-12 | 546, 556 | "Each PR … is useful alone" contradicts "PR 3 depends on PR 2". "Small" is not measurable. | ST-2 |
| R1-13 | 591 vs 575, 596 | "The last chunk wins" contradicts the rule "a smaller value never replaces a larger one". | ST-3 |
| R1-14 | 622, 641 | "Backend error event and no `[DONE]`" reads as one condition. The table lists these as different ends. One test bullet joins two cases. | ST-4 |
| R1-15 | 618–620 | The fallback path for unrecognized chunks does not say which tracker method it calls, or with which choice index. | ST-5, IR-N6, CD-N3 (part 1) |
| R1-16 | 637–640, 744 | `recordUsageEvent` has no definition in the document. The text changes between "one call with" and "one row with". | ST-6 |
| R1-17 | 753–755 | "Responses stream without `includeRawChunks`: the abort test above fails" is not a test that a developer can write. It does not say which test. | ST-7, IR-N2, CD-N6 (part) |
| R1-18 | 823–827 | The text does not say that the `>= 400` branch excludes `499`, so a reader can expect two rows. The call example uses `auth` and `modelInfo`; the code has `resolved.auth` and `resolved.modelInfo`. | ST-9, CD-N4 (part 1) |

### 🟢 Nit

| Id | Lines | Finding | Raw findings |
| --- | --- | --- | --- |
| R1-19 | 561–562 | Files 15–19 are relative to the repository root, not to `llm-forward/`. | CD-N1 |
| R1-20 | 582–583 | `BackendUsageSchema` is `.nullable().optional()`, so `BackendUsage` must also exclude `undefined`. | CD-N2 |
| R1-21 | 673–674 | The file 8 fixture must name the dot-path entry (`"stream_options.continuous_usage_stats": "boolean"`). | CD-N5 |
| R1-22 | 783, 797–801 | The per-application query has no `loggedCalls`. Line references are off by one or two. The plan does not say if an application with only failed rows can show in the top 5. | IR-N4 |
| R1-23 | 602–605 | The plan does not say if `recordFailedRequest` gives `deployment` and `durationMs` to `recordTokenUsage`. | IR-N5 |
| R1-24 | 732–733 | The cancel `recordUsage` call does not spread `logFields`. | IR-N7 |
| R1-25 | 551–552, 771–775 | PR 2 ships doc text for aborted streams in general, but Responses streams are fixed only in PR 3. | IR-N8 |
| R1-26 | 843–851 | The manual test covers only a chat abort. | IR-N9 |
| R1-27 | 571, 574, 580, 606, 615, 702–704, 718, 726, 730–731 | Unclear wording: "closes the current backend call", "adds all calls", "the Prometheus agreement", "`start-step` calls", `idle` not defined, "keep their behavior". | ST-11, 12, 13, 14, 15, 16, 17 |
| R1-28 | 745 | "The second commit fixes it": "it" is not clear. | ST-18 |
| R1-29 | 773–777 | The user doc text uses a new term ("a stream that the backend breaks") and "the usage records". | ST-19 |
| R1-30 | 788, 801, 827 | Informal verbs: "goes away", "stay", "stays as it is". | ST-20 |
| R1-31 | 814–818 | File 19: phrase order, and the expected tokens of the second case are not given. | ST-21 |
| R1-32 | 836, 845 | The dashboard `bun test` has no directory. Step 2 says "Stop `curl`", but step 1 does not say `curl`. | ST-22 |
| R1-33 | 684 vs 346 | File 9 spreads `...args.stream_options`; Component 3 shows a fixed literal. | ST-23 |
| R1-34 | 855 | "*Drafted with EGM*" is tooling metadata. | ST-24 |
| R1-35 | 548–554 | The PR scope lists have no verbs. | ST-25 |
| R1-36 | 614–615 | `observeChunk` "with the index of each choice" gives one chunk's usage to every choice of a chunk with more than one choice. | CD-N3 (part 2) |
| R1-37 | 820–827 | A `499` from an abort in `processMessageMedia` (`handle-chatCompletion.ts:238`) also writes a D3 row, although nothing was forwarded. | CD-N4 (part 2) |

## Traceability Matrix

| Raw finding | Consolidated id |
| --- | --- |
| IR-B1, CD-B1, ST-1 | R1-01 |
| IR-M1, CD-M1 | R1-02 |
| IR-M2 | R1-03, R1-05 |
| IR-M3 | R1-04 |
| IR-M4 | R1-06 |
| IR-M5 | R1-07 |
| IR-M6 | R1-08 |
| IR-N1 | R1-09 |
| IR-N2 | R1-17 |
| IR-N3 | R1-10 |
| IR-N4 | R1-22 |
| IR-N5 | R1-23 |
| IR-N6 | R1-15 |
| IR-N7 | R1-24 |
| IR-N8 | R1-25 |
| IR-N9 | R1-26 |
| CD-M2 | R1-03, R1-04 |
| CD-M3 | R1-03 |
| CD-M4 | R1-05 |
| CD-M5 | R1-06 |
| CD-M6 | R1-09 |
| CD-M7 | R1-07 |
| CD-M8 | R1-08 |
| CD-M9 | R1-10 |
| CD-M10 | R1-11 |
| CD-N1 | R1-19 |
| CD-N2 | R1-20 |
| CD-N3 | R1-15, R1-36 |
| CD-N4 | R1-18, R1-37 |
| CD-N5 | R1-21 |
| CD-N6 | R1-03, R1-17 |
| ST-2 … ST-9 | R1-12, R1-13, R1-14, R1-15, R1-16, R1-17, R1-08, R1-18 |
| ST-10 | R1-06 |
| ST-11 … ST-17 | R1-27 |
| ST-18 | R1-28 |
| ST-19 | R1-29 |
| ST-20 | R1-30 |
| ST-21 | R1-31 |
| ST-22 | R1-32 |
| ST-23 | R1-33 |
| ST-24 | R1-34 |
| ST-25 | R1-35 |

The classification of each finding and the proposed edits are in `goldfish_review_report.md`.

---

# Round 2

**Target:** `DetailedRange` = lines 538–977 (after the round 1 fixes)
**Dispatch:** direct, three fresh reviewers

## Reviewer Status

| Reviewer | Status | Raw findings |
| --- | --- | --- |
| `egm-implementation-readiness` | completed | 0 🔴, 8 🟡, 7 🟢 |
| `egm-codebase-details` | completed | 0 🔴, 6 🟡, 6 🟢 |
| `egm-style` | completed | 0 🔴, 4 🟡, 13 🟢 |

**Verdict:** not ready yet (two reviewers). The round is **not clean**: 11 merged Major findings are not settled.
**Trend:** Blockers 1 → 0. Merged Majors 17 → 11. The production-code steps now pass. Most open findings concern the test infrastructure that round 1 added.
**Churn:** yes. R2-01, R2-03, R2-04, R2-05 and R2-10 are at the scope of round 1 fixes (R1-02, R1-03, R1-06, R1-07, R1-15). Each one asks for more detail on the fix. None of them asks to revert the fix.
**Cap:** Stage 9 allows one re-audit. Round 2 used it.

## Consolidated Findings

Raw ids: `IR2`, `CD2`, `ST2` = round 2 reviewers.

### 🟡 Major

| Id | Lines | Finding | Raw findings |
| --- | --- | --- | --- |
| R2-01 | 627–634 | The usage-only chunk that the gateway makes is not fully specified: there is no rule for no usage, the detail fields (`prompt_tokens_details`, `completion_tokens_details`) are lost, there is no rule when `lastChunk` is undefined, and the order relative to the `synthesizeFinal` chunks is not given. "Some backends" has a test mock as its only evidence. | IR2-M5, CD2-M1, ST2-M3, ST2-N5 |
| R2-02 | 721–726, 931–933 | `addStreamUsageOptions` is in `backend-fetch.ts`, which `mockBackendFetch` replaces. The mock must export the full module surface (`test-helpers.ts:196-197`). The plan does not say how the mock gets the real function. | IR2-M1, CD2-M2 |
| R2-03 | 819–820 | The Responses idle-timeout test cannot fire. The mocked `createIdleTimeout` never aborts (`test-helpers.ts:211`). | IR2-M2, CD2-M4 |
| R2-04 | 642–648, 669–670, 815–816 | The client-cancel tests cannot reach the `TypeError` path, because no helper paces the chunks. The `[DONE]` and cut paths enqueue before they record. A client-cancel `TypeError` still goes to `handleStreamError`, which logs it at error level (`util.ts:171-175`). | IR2-M3, IR2-N (record order), CD2-N4, ST2-N6 |
| R2-05 | 925–934 | The `"abort"` and `"timeout"` ends use `controller.error()`, which escapes `Bun.serve` on Linux (`handle-chatCompletion.test.ts:1068-1071`). The plan does not say how file 14 makes a backend error. | IR2-M4, CD2-N6 (part 1) |
| R2-06 | 919–920, 701–716, 946–951 | The plan does not reset the new `recordUsageEvent` mock in `clearAll()` (`test-helpers.ts:283-294`). `handle-completions.test.ts:50` and `handle-embeddings.test.ts:43` use unnamed mocks, so a test cannot count rows. | IR2-M6, CD2-M3, CD2-M5 |
| R2-07 | 888–900 | File 19: the two cases merge through `ON CONFLICT` (`+page.server.ts:62-68`) if they share key, model and date. The fixtures (org, application, key) and the cleanup are not given. | IR2-M7, CD2-M6 |
| R2-08 | 600–610, 866–878 | No test covers the changed dashboard queries (D1's risk depends on a test) or `recordFailedRequest` with usage. | IR2-M8 |
| R2-09 | 572–583, 642–643 | "Call" has four meanings and "record" has two meanings in this range. | ST2-M1 |
| R2-10 | 617–626, 743–747 | The plan states the rule for passing a chunk to the tracker three ways (file 4 main path, file 4 fallback path, file 11). "If `BackendUsageSchema` accepts it" also accepts `null` and `undefined`. A `raw` part can carry a value that is not an object (`index.mjs:678-684`). | ST2-M2, ST2-N4, CD2-N5, IR2-N (rawValue) |
| R2-11 | 704–716 vs 911–912 | File 8 and file 20 state the D3 test scope differently. | ST2-M4 |

### 🟢 Nit

| Id | Lines | Finding | Raw findings |
| --- | --- | --- | --- |
| R2-12 | 803, 804 | The test starts at `deep-research.test.ts:199`, not `:198`. "70000/5000" does not name input and output. | IR2-N, CD2-N1, ST2-N13 |
| R2-13 | 788–791 | Moving `logChatUsage` also moves `responseText` (`generate.ts:212`). `flush` cannot reject (`generate.ts:69-79`); only `saveResponse` can. | IR2-N, CD2-N2 |
| R2-14 | 788–791 | The new `stepUsage` duplicates the research collector's counter. The new imports are not listed. | CD2-N2 |
| R2-15 | 658–662 | The `mock.module` text reads like the current state, and "(line 5)" does not name its file. | CD2-N3, ST2-N7, ST2-N8 |
| R2-16 | 574–579 | No rule for `observeChunk` after `observeFinal` in the same backend call. | IR2-N |
| R2-17 | 839–848 | The docs sentence for PR 3 does not name blocking and background runs. | IR2-N |
| R2-18 | 545–548 | The "failing test first" commit leaves a red suite unless both commits merge together. | IR2-N |
| R2-19 | 957–958 | `bun test` in the dashboard also runs `e2e/`, which needs a running instance. | CD2-N6 (part 2) |
| R2-20 | 542–543, 593–594 | "Useful alone" is vague. Test case 2 mixes "largest" and "last". | ST2-N1, ST2-N2 |
| R2-21 | 766, 831, 792, 863, 876–877 | References to "Open Question 7" after the question was removed. File 13 "Why" does not name D3. The doc comment repeats itself. "Fewer than 5" does not name `LIMIT 5`. | ST2-N9, ST2-N10, ST2-N12, ST2-N13 |
| R2-22 | 592–593, 856, 916–917, 659 | `total` vs `total()`, `:37-70` vs `:42-69`, repeated PR assignment, "one time" vs "once". | ST2-N3, ST2-N11, ST2-N13 |
| R2-23 | 977 | "*Drafted with EGM*". **Settled** in round 1 (R1-34, declined). Not re-opened. | ST2-N13 |

The classification and the proposed edits are in `goldfish_review_report.md`, section "Round 2".

---

# Conclusion

* **Outcome:** concluded at the cap. The owner chose "Apply fixes and conclude" after round 2.
* **Rounds:** 2 (not converged; Stage 9 allows one re-audit).
* **Round 2 fixes:** all 11 Major and 9 Nit fixes in `goldfish_review_report.md` ("Round 2") are applied. The plan now has 25 file entries (new: 24 `stream-usage-options.ts`, 25 `usage.test.ts`). The dashboard module is now `usage-queries.ts`, and the system test is now `usage-queries.integration.test.ts`.
* **Accepted risks (open, recorded as trade-offs):**
  * No fresh reviewer checked the round 2 edits.
  * R2-14 and R2-22 are declined Nits. R2-23 is settled.
  * The `recorded` flag in `responses/stream.ts` has no direct test (file 14 states the reason).
* **Document after the review:** `.local/specs/usage-recording-aborted-streams.md`, 1081 lines. `DetailedRange` is 538..1081.
