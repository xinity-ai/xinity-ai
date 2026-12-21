# Integrating a model

This guide walks through adding a new model to Xinity by hand: researching it, writing its model
entry, and verifying it actually runs before you publish it. The end product is an entry (shape:
`ModelSchema`) in a file under `models/`, describing **one model on one engine**. Confirm the
entry by running it, not by reasoning about it.

(The Claude Code `integrate-model` skill points here too, so an agent and a human follow the same
steps.)

## Before you start, read

- [`README.md`](../README.md), the model format with examples.
- [`docs/model-fields.md`](./model-fields.md), every field, its default, and the blocked-args list.
- `bun run run-model -- --help` (in `packages/xinity-ai-daemon`), the runner you verify with.

## Steps

1. **Survey the variants before committing to one.** A model is rarely one artifact, and each
   variant is a separate entry. Finding them after you have written and verified one means doing
   the work again, so spend the ten minutes up front:
   - List the publisher's repos
     (`https://huggingface.co/api/models?author=<org>&search=<name>`) to find every official
     quantization, and look for reputable third-party ones.
   - Read the vendor's vLLM recipe (e.g. `https://recipes.vllm.ai/<org>/<model>`) **end to end**
     and harvest *every* recommendation, not only the one you came for: parser names, quant
     choices, speculative-decoding config, context flags. Recipes routinely name variants you did
     not know existed, and it is wasteful to read one twice.
   - Read `config.json` and `quantization_config` **before downloading anything**. The `ignore` /
     `modules_to_not_convert` list tells you what stayed at full precision, which is usually why a
     "4-bit" checkpoint is nowhere near 4-bit. If speculative decoding is on the table, check for
     `mtp_*` config keys and `mtp.*` tensors in `model.safetensors.index.json`.
   - Grep `models/` for an entry with the same `architectures` value. A sibling on the same
     architecture hands you the KV geometry, the parser names and a version-floor precedent for
     free, and its numbers cross-check yours.

   Then agree the list with whoever asked. Ambiguity about base vs instruct, size or quantization
   is a question to ask, not a guess to make.
2. **Research the fields** (table below) from the HuggingFace model card and the repo's
   `config.json`. Where a value is genuinely unknowable, use the documented default and note it.
   The structural sizing facts are not researched by hand. Run
   `bun run derive-sizing <repo>@<sha>` in `packages/xinity-infoserver` for a pinned entry or
   `bun run derive-sizing <repo>` for the current head. Paste the printed block
   into `sizing`. Its comments say what to adjust for the entry. It reads only `config.json` and the
   safetensors headers, never the weights, and also takes a local model directory. A gated repo
   needs `HF_TOKEN`.
3. **Write the entry** into its model line's file, `models/<publisher>/<model-line>.yaml` (see
   [`models/README.md`](../../../models/README.md) for the layout), keyed by a specifier that
   carries the engine (e.g. `qwen3-coder-30b-vllm`). Start with the required fields; add optional fields only
   when research or a failure justifies them. For editor autocomplete and validation, add the schema
   header from the README's "IDE validation" section. Once a family has more than one entry, factor
   the shared values into YAML anchors from the first draft rather than retrofitting them. See
   "Sharing values between entries" below.
4. **Verify it runs** (next section): iterate using the failure table until the gate passes, the
   server comes up, and it **serves a real request** (not just `/health`). Also **validate every
   declared capability**, so test tool calling and vision if research says the model has them. While
   there, pin down the `engineVersions.min` floor by the procedure below, and confirm the derived
   KV-cache floor actually starts.
5. **Write the description last**, once the measurements exist. It is the one field a user reads
   before choosing, so write it for someone deciding between variants: what the model is good at,
   how to prompt it, what it costs, and when to pick a sibling entry instead. Keep the mechanics
   out. Block sizes, tensor counts, kernel names and GiB-vs-GB conversions belong in the PR, not in
   a model picker. Writing this early, from the model card, reliably produces claims you then have
   to correct.
6. **Publish.** Open a PR. In the description, record which hardware you verified it on and any
   constraints you found (`engineVersions.min`, `platforms`). CI loads `models/` the way the server
   does, so a file the server could not serve fails the build.

## Researching the fields

| Field | Where it comes from |
|-------|---------------------|
| `engine`, `engineSpecifier` | `vllm` plus the HuggingFace repo id. An Ollama variant of the same model is a second entry with `engine: ollama` and its own tag, weight and KV floor. |
| `sizing.weightGb` | VRAM the weights actually occupy, in GB. Estimate it to plan the download (FP16 ≈ params(billions) × 2; ~4-bit ≈ params × 0.5), then **replace the estimate with the measured figure** once it loads: vLLM logs `Model loading took X GiB`, and this field is decimal GB, so record `X × 1.074`. Do not sum the safetensors file sizes, which read high (~0.7 GB on a 27B) because not everything on disk becomes resident weight. |
| `sizing.weightBits` | The method's headline width: `torch_dtype` in `config.json` for an unquantized repo, the `quantization_config` bits for AWQ/GPTQ, or the digit in an Ollama tag (`q8_0` → 8, `q4_K_M` → 4). Do not try to work out the real average across the checkpoint: parts of the network stay wider than the headline width, and the field is documented as approximate for exactly that reason. |
| `sizing.activeWeightGb` | MoE only. `derive-sizing` sums what one token reads: the routed share of every expert tensor, and everything else in full except the embedding tables and encoders, which are not read per token. Omit it for dense models. On a speculative-decoding entry the read per token is amortized over the accepted tokens, so derive it from measured single-stream decode instead. |
| `sizing.layers`, `sizing.attentionLayers`, `sizing.stateLayers`, `sizing.nonLayerWeightGb` | From `derive-sizing`. Add the draft layer to `attentionLayers` when the entry enables speculative decoding. Sliding-window layers count toward `stateBytesPerSequence`, not toward `attentionLayers`. |
| `sizing.hostWeightGb` | Leave it out until the entry has passed a run across two nodes, see "Verify it across nodes" below. `derive-sizing` prints the figure as a comment. |
| `placement.limits` | `splitSizes` from `derive-sizing` where FP8 block quantization leaves only some splits valid. Add `nodes` or `cards` limits only for a failure you observed, with the reason. |
| `sizing.minKvCacheGb` | Leave it out on a plain attention model: `kvBytesPerToken` derives the floor exactly and rounds it up, so authoring both only invites the two to disagree. Author it when you want **more** cache than the floor, or when the derived value is **short of what the engine demands**, which happens legitimately on hybrid and speculative-decoding entries. See "Confirm the KV-cache floor" below. Then confirm it starts. |
| `sizing.kvBytesPerToken` | The `2 × num_hidden_layers × num_key_value_heads × head_dim × dtype_bytes` product from `config.json`, in bytes. The cache floor and the concurrency estimate both come from it, so it is the one KV figure worth getting right. Use the cache dtype the engine will actually run with, which is not always the weight dtype. |
| `sizing.attentionWindow` | `sliding_window` in `config.json`, when the model sets one and does not disable it (`use_sliding_window: false`). Leave it out for full attention. |
| `sizing.stateBytesPerSequence` | The cache a request holds regardless of its length: recurrent state (Mamba, gated deltanet, short conv), sliding-window KV, or a Whisper decoder's cross-attention to the encoder output. `derive-sizing` computes it for the families it knows. For any other, sum the per-layer state by hand and confirm it against the number vLLM reports at startup, because on these models it is what a concurrency cap has to respect. Omit it for pure full-attention models. |
| `sizing.attentionHeads`, `sizing.kvHeads` | `num_attention_heads` and `num_key_value_heads` in `config.json`. On a multimodal model take the language model's figures, usually under `text_config`, not the vision tower's. |
| `sizing.mlaAttention` | `true` only when the architecture uses multi-head latent attention, e.g. DeepSeek V2/V3 (`kv_lora_rank` in `config.json`). Omit it otherwise. |
| `type` | `chat` (default), `embedding`, `rerank`, or `transcription`, from what the model does. |
| `tags` | `vision` if multimodal, `tools` if it supports tool/function calling. **Research both and validate them** (see "Validate declared capabilities" below). For `tools`, also set `engineArgs: ["--tool-call-parser", "<name>"]`: the tag makes the daemon add `--enable-auto-tool-choice`, but vLLM additionally needs a model-specific parser or it won't start. Registered parser names live in the image under `vllm/tool_parsers/` (e.g. `gemma4`, `lfm2`, `hermes`, `llama3_json`, `mistral`, `pythonic`). Do **not** add `custom_code` preemptively; only after a load failure shows it needs `--trust-remote-code`. |
| `family`, `name`, `url` | Model card; `url` is the HuggingFace page. |
| `sizing.maxContextLength` | `max_position_embeddings` in `config.json`, unless the model card documents a lower supported window. |
| `license` | The model card's license field, then the license text itself. If it is one of the well-known identifiers, name it and you are done (check [model-fields](./model-fields.md) for details). Otherwise read it for limits on **use** (revenue or user thresholds, non-commercial clauses, acceptable-use policies) and write those into `summary`, which is what a user reads before deploying. Do not assume permissive just because the weights are downloadable. |
| `description` | Purpose, strengths, limitations, in your own words. Multiple paragraphs as a block scalar, not a one-line label. Write it **last** (step 5): it is sourced from the model card *and* from what you measured, and it is aimed at a user choosing between variants, not at a maintainer. State what changes for them, meaning which values a parameter takes and what they do, and when to pick a sibling entry. Leave the mechanics to the PR. YAML comments do not reach anyone, so nothing a user needs may live in one. |
| `createdAt` | The day the creator published the model: the initial commit on the HuggingFace repo, or the announcement date the model card cites. Not a later revision, and identical across every engine variant of one model. |
| `registeredAt` | The day you are adding the entry, i.e. today. It records integration, not the model's age, so never copy it from `createdAt` and never backdate it: entries registered in the last 14 days are flagged as new in the dashboard. |
| `engineVersions` | `min` for new model families / quant formats. Do not guess. **Establish the floor empirically** by running on older vLLM builds until it stops loading ("Confirm the version floor" below). Add a `blocked` rule when a release above the floor fails and a later one works again ("Block a release that fails above the floor"). |
| `platforms` | Set when the variant needs a specific GPU vendor (e.g. CUDA-only quant kernels → `[nvidia]`). A `wrong_platform` failure is evidence. |
| `engineArgs` | Extra serve flags (e.g. `["--max-model-len", "8192"]`). Note the blocked-args list in `model-fields.md`; system-managed flags are stripped. Carry a flag only once you can show it does something on **this** architecture. See "Vendor-recommended flags are not all universal". |
| `requestParams` | Allowlist for the **non-standard** request fields this model needs forwarded: `top_k`, `min_p`, `repetition_penalty`, `chat_template_kwargs.*` and the like. Standard OpenAI fields are the gateway's responsibility, so do **not** list one here just because the gateway does not forward it today. An entry states facts about the model; a gap elsewhere in the stack is a bug to fix there, and a workaround encoded here outlives the bug silently and becomes wrong data nobody re-examines. Validate anything you list ("A 200 is not proof" below). |
| `requestDefaults` | Values the model needs on **every** request that the engine does not take as server configuration, such as processor settings a model only produces correct output with. Leave a default out of `requestParams` when another value would break the model, and list it there too only when users have a real choice. Same rules as `requestParams`: a fact about the model, never a workaround, and validated by its effect ("A 200 is not proof" below). |
| `downloadFilter` | Globs applied after the daemon's default filter, the last matching rule winning. A plain glob excludes (`*.gguf`), and a leading `!` adds a file the defaults leave out (`!*.py`). |

## Verify it runs

For a pinned vLLM entry, set `revision` beside `engineSpecifier` to the same quoted, full lowercase
commit SHA used for sizing. The daemon downloads that snapshot and passes its SHA to vLLM for
the weights, tokenizer and code. When several entries use different commits of one repository,
select the public entry name with `--model`. Keep the pin for the life of the entry and create a
new entry for a newer commit. Editing a pin takes effect on redeployment.

From `packages/xinity-ai-daemon`, point `run-model` at your YAML. It detects the host's hardware,
gates the model against the installed vLLM (version and GPU platform), downloads the weights (on the
host, outside vLLM), and starts the server. No daemon, database or cluster is involved:

```bash
# Inspect the plan: what it resolved, whether it can run here, and the exact start command.
bun run run-model -- --models ../../models/<publisher>/<model-line>.yaml --model <specifier> --image <vllm-image> --plan

# Run it. Downloads on the host first, then starts the container.
bun run run-model -- --models ../../models/<publisher>/<model-line>.yaml --model <specifier> --image <vllm-image> --start
```

With the docker backend (`--image`), the container always runs **egress-blocked and offline**: it
joins a masquerade-off bridge (published port reachable via DNAT, no outbound internet) with
`HF_HUB_OFFLINE=1`/`TRANSFORMERS_OFFLINE=1`. Weights are pre-downloaded on the host, so the server
never needs the network, and there is deliberately no option to run it with egress. `--start` launches
the container **detached** and prints a `docker logs -f <container>` command to follow the load plus
the stop command, then returns. The container is kept after exit so logs survive a crash. (Base
images whose default command is a shell work too: the runner invokes the vLLM binary via
`--entrypoint`, using `VLLM_PATH` if set, otherwise `vllm` on the image's PATH.)

Because the container is offline, **everything vLLM needs at runtime must be on the host
beforehand**, not just the weights. The downloader fetches the model's own repo; use a per-model
`downloadFilter` to re-include extra files within that repo that it needs (e.g. `*.py` for
`trust_remote_code` / `custom_code` models, whose modeling code would otherwise be missing).
**Known limitation:** an entry that points vLLM at a *second* repo will fail offline. That covers
`--tokenizer <other-repo>` in `engineArgs` and a `config.json` `auto_map`
pointing elsewhere, because only the model's own repo is pre-downloaded and `downloadFilter` only selects
files within it. Such a model must have that second repo made available offline by other means; the
daemon does not fetch it.

The `--plan` output ends with a `Gate:` line: either `ok`, or a reason such as `version_too_old`.
Map failures with the table below. If you are scripting this, add `--json`: it emits the same facts
as a structured object (`{ gate: { ok, reason }, sizing, startCommand, followLogsCommand, ... }`)
and exits non-zero with an error `code` on failure.

**Tip: check arch support before a big download.** New models can be tens of GB, and `--start`
downloads before it loads, so for an unfamiliar architecture first confirm the image's vLLM even
registers it. Grep the registry inside the image for the `architectures` value from `config.json`:

```bash
docker run --rm --entrypoint sh <vllm-image> -c \
  'P=$(python3 -c "import vllm,os;print(os.path.dirname(vllm.__file__))"); \
   grep -c <ArchFromConfigJson> "$P/model_executor/models/registry.py"'
```

`0` means that build can't load it (treat it like `version_too_old` and try a newer image); a match
means it's worth downloading. Registration is necessary but not sufficient, so still verify by serving.

### One server at a time, and check which one answered

`run-model` publishes on `127.0.0.1:8000`, so only one server runs at a time, and the failure mode
when two collide is silent. It produces wrong answers rather than an error. A container that is still
shutting down, or one from an earlier run whose cleanup never ran (a script killed with `-9` skips
its `trap`), keeps the port. The new `docker run` then fails, but `/health` still answers, and it
answers from the **old** server. Every request after that measures the previous model.

This is worth guarding in any script, because the results look entirely plausible:

- **Before starting**, wait until nothing publishes the port. Checking only your own container name
  does not catch it, since the squatter has a different name:
  `docker ps --format '{{.Ports}}' | grep -q ':8000->'`
- **After `/health`**, assert the server is the one you meant, before believing any result:
  `curl -s localhost:8000/v1/models` and compare the `id` against the entry's `engineSpecifier`.

Treat a self-contradictory result as a symptom of this rather than as a finding. If a flag appears
to have an effect it cannot have, or a defect vanishes without a plausible cause, check what is on
the port before writing anything down.

### Confirm it actually serves (not just `/health`)

A healthy `/health` is not proof, so send a real request and read the output. This catches models that
load but can't serve: a missing chat template (HTTP 400, *"default chat template is no longer
allowed"*), or quantization that loads but emits gibberish (a known failure mode for some FP8 Gemma
variants). For a chat model:

```bash
curl -s localhost:8000/v1/chat/completions -H 'Content-Type: application/json' \
  -d '{"model":"<engineSpecifier value>","messages":[{"role":"user","content":"Say OK."}],"max_tokens":10}'
```

The served model name is the `engineSpecifier` value (the HF repo id), not your public specifier.

For a reasoning / chain-of-thought model (e.g. VibeThinker), expect long `<think>`-style output -
a short `max_tokens` will stop it mid-thought with `finish_reason: length`. That's not a failure;
judge the serve check by whether the output is coherent, and give it generous `max_tokens`.

**Third-party requantizations get a harder check than official ones.** A community repack can load
cleanly, answer one prompt correctly, and still emit intermittent empty or single-token responses.
Before publishing one, run a battery of 6-12 varied prompts covering arithmetic, sequence reasoning,
translation, code, time arithmetic and factual recall, and require every one to come back correct
with no empty and no single-token replies. Where the answers are objectively checkable, check them
rather than eyeballing fluency.

### Validate declared capabilities (tools, vision)

Capability tags are **not** optional to verify. During research, determine whether the model supports
**tool/function calling** and **vision (image input)**; if there's a realistic chance it does, add the
tag and **test it against the running server**. Only skip a test when research shows no realistic
chance (e.g. a pure translation model has no tool calling), and note that you checked.

Judge the *model*, not its base or chat template. A model built on a tool-capable base, or whose chat
template can format tool calls, is **not** necessarily tool-capable itself. It must have been
trained/tuned for it. Check the model card for an explicit statement. Example: VibeThinker-3B is built
on Qwen2.5-Coder and the Qwen2 template formats tool calls, yet WeiboAI says it was not trained on
tool calling and don't recommend it, so no `tools` tag. When the card is explicit that it's
unsupported, that counts as "no realistic chance"; don't tag it just because the base could.

**Tools** needs `tags: [tools]` (the daemon adds `--enable-auto-tool-choice`) **and**
`engineArgs: ["--tool-call-parser", "<name>"]` (see the `tags` row above). Send a request with a
`tools` definition and `tool_choice: "auto"`; a working setup returns `finish_reason: tool_calls` and a
structured `tool_calls[]`, not the call buried in `content`:

```bash
curl -s localhost:8000/v1/chat/completions -H 'Content-Type: application/json' -d '{
  "model":"<engineSpecifier value>",
  "messages":[{"role":"user","content":"What is the weather in Paris? Use the tool."}],
  "tools":[{"type":"function","function":{"name":"get_weather","description":"Get weather",
    "parameters":{"type":"object","properties":{"location":{"type":"string"}},"required":["location"]}}}],
  "tool_choice":"auto"}' \
  | python3 -c 'import sys,json;c=json.load(sys.stdin)["choices"][0];print(c["finish_reason"], c["message"].get("tool_calls"))'
```

**Vision** needs `tags: [vision]`. Send an image and confirm a relevant description. The container is
egress-blocked, so it can't fetch a remote URL. Pass the image as a `data:` base64 URL:

```bash
curl -s localhost:8000/v1/chat/completions -H 'Content-Type: application/json' -d '{
  "model":"<engineSpecifier value>",
  "messages":[{"role":"user","content":[{"type":"text","text":"Describe this image."},
    {"type":"image_url","image_url":{"url":"data:image/png;base64,<...>"}}]}],"max_tokens":50}'
```

A tag whose test fails, or a missing parser, means the entry is wrong. Fix it or drop the tag.

### A 200 is not proof that a parameter did anything

Everything in `requestParams` and `requestDefaults`, and every request-level control the
description tells a user to set, needs the same treatment as a capability tag: show that it
changed something. Servers accept and ignore unknown fields routinely, so `HTTP 200` is not
evidence, and neither is a single side-by-side generation where the difference could be sampling
noise.

Two checks that give a real answer:

- **Send a deliberately invalid value.** If the chat template validates the field it raises, and
  the template's error text is distinguishable from the server's own schema error, which also
  tells you *which layer* actually saw the field.
- **Read the rendered prompt.** Asking the model to quote the relevant line of its system prompt
  works when nothing else does. Do **not** use `/tokenize` for this: it does not carry fields like
  `reasoning_effort` and renders the default regardless, so it reports a confident false negative.

Check the model's real accepted values rather than assuming the standard set. A chat template may
accept only a subset and reject the rest with HTTP 400, so a client sending an ordinary OpenAI
value can get an error rather than a result, which is exactly the kind of thing the description
has to warn about. A value the enum allows may also be implemented as *no* instruction rather than
as a distinct level; that can be deliberate design (an unsteered middle setting) rather than a
missing branch, so read the template before calling it broken.

### When a question needs many requests, run them concurrently

Some questions are statistical, such as an intermittent empty completion or a defect that shows up
in a fraction of structured-output replies, and they need tens of requests per configuration. Two things make
the difference between minutes and hours:

- **Send them concurrently.** The server batches happily; a probe that sends one request at a time
  wastes almost all of the card. A dozen workers is a reasonable default.
- **Size `max_tokens` to the symptom, not to the model.** Ask how many tokens the defect actually
  needs to become visible. A malformed JSON *opening* shows up in the first few tokens; a runaway
  string needs the whole budget. Generation here runs on the order of tens of tokens per second, so
  a 2000-token budget on a thinking model is minutes per request, and most of it buys nothing.

A worked case: a serial sweep at `max_tokens: 2000` took ~45 minutes per configuration; the same
question, twelve at a time with the budget cut to what exposed the defect, answered three
configurations in ~5 minutes.

Keep the failing case in the loop as its own bucket. Counting "bad" replies without separating
`finish_reason: length` from a genuine grammar violation will point at the wrong cause. Truncation
at the token cap and a malformed opening look alike in a summary and have nothing in common.

### Vendor-recommended flags are not all universal

A recipe's flag list is written for the vendor's own deployment. Some flags only do something for
certain architectures, or only above tensor-parallel 1, and vLLM will often accept one and
silently do nothing, so an unchecked flag becomes noise in the entry that implies behaviour the
model does not have.

`--mm-encoder-tp-mode data` is the worked example: it applies only to models whose vLLM
implementation sets `supports_encoder_tp_data` (it defaults to `False`, and relatively few
architectures opt in). Confirm support in the image before carrying it:

```bash
docker run --rm --entrypoint sh <vllm-image> -c \
  'P=$(python3 -c "import vllm,os;print(os.path.dirname(vllm.__file__))"); \
   grep -c supports_encoder_tp_data "$P/model_executor/models/<arch_file>.py"'
```

`0` means vLLM downgrades it and logs `Falling back to ...`; leave the flag out. When you do check
a log for a fallback, match on a distinctive substring and case-insensitively, because a grep that misses
is indistinguishable from a flag that worked.

### `maxContextLength` is not passed to the engine

Nothing derives `--max-model-len` from `maxContextLength`. The daemon manages
`--kv-cache-memory-bytes`, `--gpu-memory-utilization`, `--runner`, `--enable-auto-tool-choice` and
`--max-num-seqs`, and leaves the context window to vLLM, which reads it from the model's own
config. That is a deliberate choice rather than an oversight: for most entries the two figures are
the same number, so injecting the flag would be a no-op that also overrode any considered value
already sitting in `engineArgs`.

So when you clip a model below its architectural window, write the figure **twice**:
`maxContextLength` for the catalog, and `--max-model-len` in `engineArgs` for the engine. Both
directions fail if you write only one.

- Missing from `engineArgs`: vLLM sizes its cache for the config's larger figure and then refuses
  to start against the smaller floor the entry declares. `qwen3-embedding-4b-vllm` is the worked
  example, where `config.json` allows 40960 and Qwen document 32K.
- Missing from `maxContextLength`: the gateway advertises and admits a window the engine rejects,
  so the failure lands on a user's request rather than at start-up.

`maxContextLength` also drives the derived KV floor, so an entry that clips its context only in
`engineArgs` reserves cache for a window it will never serve, and reads as needing more VRAM than
it does.

### Confirm the KV-cache floor (`minKvCacheGb`)

The floor is the KV cache one request at the model's full context length needs, below which vLLM
refuses to start. Stating `kvBytesPerToken` computes it, so this section is a check rather than a
hunt: `--start` the entry and confirm it comes up. The log shows
`Maximum concurrency for N tokens per request: 1.00x` when the allocation sits right at the floor.

If it aborts, vLLM names the figure it wanted: `To serve at least one request with the model's max
seq len (N), X GiB KV cache is needed`. That is **GiB** (binary) against our decimal GB, so compare
it as `X × 1.074`. Usually a derived value below what vLLM asks for means `kvBytesPerToken` is
wrong, and it is the field to fix. `minKvCacheGb` remains the *minimum*, and a deployment can
allocate more.

**A hybrid that states `attentionLayers` and `stateLayers` gets this floor derived.** The catalog
then pages it the way vLLM 0.31 does (block alignment, padding, `align` state pages, the null
block), per split size, and reproduces the bracketed floors of Qwen3.8 27B, Qwen3.6 35B A3B and
Nemotron 3 Super. Bracket it once anyway to confirm, and author `minKvCacheGb` only where the
derivation does not cover the model, such as a sparse-attention indexer with a cache of its own.
The rest of this section is how the derivation works and how to check it by hand.

**Without layer counts a hybrid's derived floor is short, because hybrids block-align.** On a
model that mixes attention with recurrent layers, vLLM raises the attention block size until an
attention page is at least a mamba page, then pads the mamba page to match. It logs both:

```
Setting attention block size to 784 tokens to ensure that attention page size is >= mamba page size.
Padding mamba page size by 0.13% to ensure that mamba page size and attention page size are exactly equal.
```

That rounds `max_model_len` up to a whole number of blocks, so the true floor sits above what
`kvBytesPerToken × max_model_len + stateBytesPerSequence` derives, by a few hundredths of a GB
which is enough for vLLM to refuse to start. Do **not** inflate `kvBytesPerToken` to compensate: it
is physically correct and it feeds the concurrency estimate. Take the block size and padding from
those two log lines and compute the real requirement:

```
ceil(max_model_len / blk) × (blk × kv_heads × head_dim × 2 × dtype_bytes) × n_full_attn_layers
  + padded_page × n_recurrent_layers
```

then author `minKvCacheGb` **alongside** `kvBytesPerToken`, at the ceiling of that in decimal GB.
Getting the arithmetic to reproduce vLLM's `X GiB is needed` exactly is how you know the number is
right rather than merely large enough, and it lets you predict which values fail, which is worth
confirming with one run at the value just below.

**The floor is engine-version-dependent, so measure it on the newest engine you support.** vLLM
changes how it accounts for the cache between releases, and a floor measured on an older build can
be too small to start on a newer one, which is a hard startup failure, not a warning. Measured on
Qwen3.8-27B between 0.26 and 0.29, where the floor rose 17.37 → 17.58 GB for the same model,
context and weights, from two independent changes:

- **Prefix caching defaults changed.** 0.26 ran that architecture with `enable_prefix_caching=False`
  (mamba cache mode `none`, one block per recurrent group); 0.29 enables it, which selects mamba
  cache mode `align`, and `align` reserves **two** blocks per recurrent group. Check the engine
  config line vLLM logs at startup rather than assuming, and note that `align` also honours
  `num_speculative_blocks` and `num_prefill_checkpoint_blocks` on top.
- **0.29 holds back the BlockPool null block before the capacity check** (`check_memory =
  avail_mem - _pool_bytes_per_block(groups)` in `v1/core/kv_cache_utils.py`), so one pool block of
  the cache you allocate is not available to serve with.

Both are counted in **pool blocks**, not per layer, and that is the part worth internalising: vLLM
splits layers into groups of equal size (group size = the smallest layer bucket, unless the largest
is under 1.5x it), and **every group is charged a whole pool block sized by the largest group**. A
model with 16 attention and 48 recurrent layers becomes 4 groups of 16, so a block costs
`16 × page_size`. That one divides evenly; a model whose buckets do not pays for padding layers it
never uses. vLLM warns when it pads
(`Add N padding layers, may waste at most X% KV cache memory`). The requirement is then:

```
pool_block = page_size × max_group_layers
needed     = pool_block × ( ceil(max_model_len / blk)            # the attention group
                          + blocks_per_recurrent_group × n_recurrent_groups )
```

Reproducing vLLM's `X GiB is needed` exactly is still the test that the number is right.

**Author the largest floor that works across the versions you support.** `minKvCacheGb` is a
minimum, so the largest measured figure is the one with the best coverage: an engine that needs
less simply over-allocates a little, while an entry carrying a smaller figure does not boot at all
on an engine that needs more. Write it as the model's floor, not as a diff against whichever
release you happened to measure on. A comment saying "version X needs more" reads as noise once
that release is old, whereas the bracket that produced the number (which value aborts, which
starts) stays useful. Re-bracket after an engine upgrade rather than deriving the figure again.

**Speculative decoding raises the floor too.** An MTP or draft head is an extra decoder layer with
its own KV, so an entry enabling `--speculative-config` needs both a higher `minKvCacheGb` and a
higher `weightGb` than the same checkpoint without it. Measure both; do not inherit the base
entry's numbers. Choose `num_speculative_tokens` by measuring throughput at more than one value
instead of copying the recipe: vLLM logs per-position draft acceptance, and the benefit flattens
once acceptance at the last position drops off.

The floor scales with the model's `max_model_len`, and per-request KV is independent of parameter
count, so a *small* model with a *huge* native context can have a surprisingly large floor (e.g.
Hunyuan MT2 **1.8B** at its native **256K** context needs **16 GiB** of KV). When that floor is
impractical for the model's size, cap the context with `engineArgs: ["--max-model-len", "N"]`;
the floor drops roughly proportionally. A useful pattern is to publish **several entries of the same
model at different `--max-model-len` caps**, each one a context/footprint trade-off (shorter context →
smaller floor → more requests fit in the same cache). Note: for models with sliding-window or hybrid
attention (e.g. Gemma 4), the real floor is well below the dense formula above, so trust the
empirical `X GiB needed` figure rather than the estimate.

### Verify it across nodes (`hostWeightGb`)

An entry without `hostWeightGb` is placed on one node only. Stating it, 0 included, says the entry
has run as one installation across nodes, so state it only after that run. Start one `run-model`
per node with the same `--nnodes` and a `--node-rank` each. Rank 0 serves and the other ranks run
headless. Each node needs a coupled RDMA port with a neighbour on it (`xinity stack doctor` shows
why one is missing). run-model takes the member addresses on those ports itself, so there is no
address to pass. Then put the entry through the same checks as on one node: a real request, every
declared capability. Copy the `hostWeightGb` that `derive-sizing` prints.

The usual failure is an `engineArgs` flag that only works within one machine. Such a flag starts
fine on one node and breaks a rank on another, for example `--mm-processor-cache-type shm`, which
needs `lru` across nodes. Fix the flag rather than adding a `nodes` limit, unless the model itself
cannot be split.

**Bracket an authored `minKvCacheGb` again across nodes.** The daemon gives each rank the floor times
the share of KV heads a card holds, which is half the floor across two ranks of a model with two KV
heads. Cache that every rank holds whole is not shared out that way, for example a sparse-attention
indexer's keys, so such a rank can need more than its share and abort with `X GiB KV cache is
needed`. Pass the same `--kv-cache` to every rank, bracket the figure that starts, and keep the
larger of the one-node and the multi-node floor.

### Confirm the version floor (`engineVersions.min`)

Don't guess the floor. Establish it by running on the oldest vLLM you intend to support. Using the
image assortment below, `--start` against progressively older versions and, on each, **send a real
request and check the response**. Set `engineVersions.min` to the oldest version that *serves a
correct response*, not merely the oldest that loads. Loading is not proof: a version can start
cleanly (quant kernels selected, `/health` 200) yet **500 on the first request**, for example an
attention-kernel shape error for the model's head-dim layout. (Real example: Mistral-Small-4 NVFP4
loads on vLLM 0.20.2.dev with NVFP4 kernels selected, but the first request crashes the engine on a
Triton attention shape mismatch; 0.21.0 serves correctly, so 0.21.0 is the floor.) The gate enforces
this only when it can detect the node's vLLM version; detection runs `vllm --version` inside the
image **with GPU access** (without a GPU, `vllm --version` aborts on device inference and the version
reads as unknown). If detection fails, the gate reports `version_unknown` rather than risk an
unverified placement.

### Block a release that fails above the floor (`engineVersions.rules`)

The floor only moves one way. When a release *above* it stops serving a model and a later one
serves it again, that is not a floor change, and raising `min` past it would throw away every
working release in between. Record it as a rule instead:

```yaml
    engineVersions:
      min: "0.21.0"
      rules:
        - range: "0.27.1"
          effect: blocked
          reason: Engine aborts on the first request with a Triton attention shape mismatch. Fixed in 0.27.2.
```

Tell the two apart by what is on either side. A floor has nothing working below it, and a
blocked release is bracketed by releases that work. If you have not tested above the
suspect release, you do not yet know which you have, so test one release further before
writing either.

Prefer a range over a single version when a run of releases is affected
(`">=0.27.0 <0.27.3"`), and write the fixing release into the `reason` when you know it, so
the rule can be narrowed later by whoever reads it. The `reason` is shown to operators in
the model picker and is the whole point of the rule: without it they know a model cannot be
placed but not whether to upgrade, pin or wait.

Ranges are checked when the file loads and a malformed one fails the load. That check is not
cosmetic. The underlying matcher reads a range it cannot parse as matching *everything*, so
an unvalidated typo would block the entire fleet rather than one release.

### vLLM images to test against

`--image` selects the vLLM build. **Prefer official images**; use community images only where an
official one doesn't yet cover your hardware, and then review the Dockerfile and pin by digest.

| Image | Source | Notes |
|-------|--------|-------|
| `vllm/vllm-openai:v<X.Y.Z>` | Official (vLLM project) | Version-pinned, and the canonical way to test a specific vLLM version. x86_64; `:cu130-nightly` is the CUDA-13 track for the newest GPUs (nightly tags move, so pin a digest). |
| `nvcr.io/nvidia/vllm:<tag>` | Official (NVIDIA NGC) | Trustworthy, but typically lags upstream by several releases. |
| `timothystewart6/vllm-gb10:v<X.Y.Z>-gb10.N` | Community (TechnoTim) | Built natively for DGX Spark / GB10 (sm_121, arm64). Reproducible builds (GitHub Actions + a verify-reproducible workflow), immutable version tags and a public Dockerfile, which is unusually auditable for a community image. It is still third-party, so review it and pin by digest. Handy for bisecting the version floor on GB10 across vLLM `0.20`-`0.23` (tags e.g. `v0.20.1-gb10.0`, `v0.21.0-gb10.0`, `v0.23.0-gb10.0`, `latest`). |

## Sharing values between entries

A family usually ends up with several entries that differ in only a few fields, and duplicating the
rest makes the real differences hard to see. Factor the shared values into YAML anchors as soon as
there is a second entry, in a top-level block: `ModelFileSchema` is a non-strict object, so a key
it does not know is dropped on load and the anchors resolve at parse time.

```yaml
x-shared:
  identity: &identity
    license: apache-2.0
    engine: vllm
    type: chat
    family: qwen3
    engineVersions:
      min: "0.19.2"
  args: &args
    - --tool-call-parser
    - qwen3_coder

models:
  some-model-vllm:
    <<: *identity
    engineArgs: *args
    # ...
  some-model-variant-vllm:
    <<: *identity
    engineArgs:            # engineArgs is deeply flattened, so the shared list composes
      - *args
      - --language-model-only
```

`engineArgs` and `downloadFilter` are deeply flattened for exactly this reason, so a variant can
nest the shared list and append to it. Merge keys let an entry override a shared value by stating
it explicitly (a variant with a different `minKvCacheGb`, say). Confirm the result with
`--plan --json` and read the emitted `startCommand`: that is the flag list the engine will actually
receive.

## Failure → fix

| Symptom (gate reason / log) | What it means | Action |
|-----------------------------|---------------|--------|
| `resolution_error` | Entry missing `engineSpecifier`, or name not found | Fix the entry / specifier |
| `missing_driver` | No vLLM available on this host | Install vLLM, or pass `--image <vllm-image>` for the docker backend |
| `version_too_old` | Host vLLM older than the model needs | Record the real floor in `engineVersions.min`, then verify on a node that meets it |
| `version_blocked` | Host vLLM is named by a `blocked` rule on this entry | Read the rule's `reason`. Move to a release outside the range, or narrow the rule if it is wider than the evidence |
| `version_unknown` | Couldn't detect the vLLM version (image not pulled locally, or `vllm --version` failed, since it needs GPU access to run) | Pull the image and ensure a GPU is visible, pass `--vllm-path`, or `--force` to bypass the gate (which then won't enforce `engineVersions.min`) |
| `wrong_platform` | Model needs a GPU vendor this host lacks | Record `platforms`; verify on matching hardware |
| `missing_feature` | Node's vLLM install lacks a Python module a required capability needs (e.g. `transcription` models need `soundfile` for the `audio` feature) | Install the missing dependency into the vLLM environment, or run on a node that has it |
| `insufficient_capacity` | `sizing.weightGb` + KV-cache exceeds available VRAM | Re-check the `weightGb` estimate, lower KV-cache via `--kv-cache`, or choose a smaller/quantized variant |
| Server exits at load: "trust_remote_code" / "requires --trust-remote-code" | Model ships custom loading code | Add `custom_code` to `tags`  |
| Server load: unknown/unsupported architecture | vLLM too old for this model | Set `engineVersions.min` and run on a newer node |
| Server load aborts: `weights not initialized from checkpoint: {visual.*}` | A vision-language architecture shipped as a **text-only** checkpoint (`config.json` `language_model_only: true`, no vision weights), but vLLM built the vision tower | Pass `--language-model-only` in `engineArgs`. The config field is not the switch, the CLI flag is. Not a `custom_code` case. Vision is off, so no `vision` tag |
| Request fails HTTP 400 "default chat template is no longer allowed" | Model ships its chat template as a standalone `chat_template.jinja` and it isn't in the cache | The host downloader keeps `*.jinja` by default; if missing, re-run `--download`. Surfaces only if you `/health`-check but never send a real request. See "Confirm it actually serves" |
| Load aborts on KV cache with `X GiB is needed ... available (Y GiB)` where X is only slightly above Y, on a hybrid model | The derived floor is short because vLLM block-aligned the attention page to the mamba page | Compute the real floor from the block size in the log and author `minKvCacheGb`. Do **not** change `kvBytesPerToken`. See "Confirm the KV-cache floor" |
| Loads but output is gibberish | Quant format/kernel mismatch (e.g. some FP8 Gemma variants) | Try a different quant of the same model (e.g. compressed-tensors instead of ModelOpt FP8), or a newer vLLM |
| Intermittent empty or single-token responses from a community requant | Bad repack; a single-prompt check will miss it | Run the 6-12 prompt battery above; if any come back empty, do not publish the entry |
| Load aborts: `tie_weights` `NotImplementedError` | Quant method can't tie embeddings for a tied-embedding model (e.g. ModelOpt FP8 + Gemma) | Use a compressed-tensors FP8 variant (keeps `lm_head` unquantized) instead |
| HF download 401/403 (gated/private repo) | Needs auth | Provide a token via `--hf-token` (or `VLLM_HF_TOKEN`) |
| OOM during load | Too large for the device at this utilization | Lower `--gpu-util` or KV-cache, or pick a smaller variant |
| `docker run` fails with a port conflict, or results describe a model you are not testing | An earlier container still holds `127.0.0.1:8000`; `/health` answers from it | Wait for the port to clear and assert `/v1/models` names the expected `engineSpecifier` before trusting a result. See "One server at a time" |

Treat each `engineVersions.min` / `platforms` / `custom_code` discovery as a **fact about
the model** to bake into the entry, not a one-off workaround. The goal is an entry that the cluster
scheduler can place correctly, which is exactly what these constraints feed (see the README's
"How scheduling uses model data").

The converse matters just as much: **an entry records what is true of the model, never a
compensation for a gap somewhere else in the stack.** If a standard API parameter does not reach
the engine, or the daemon does not yet emit a flag the model would benefit from, that is a bug in
that component, so report it and fix it there. Encoding the workaround here produces data that
quietly outlives the bug and that nobody thinks to re-examine. Ask of every field: *is this a fact
about the model, or a fact about our current implementation?* Only the first belongs in `models/`.

Finally, be careful what counts as verified. Most of the ways an entry ends up wrong are ways of
believing something on weaker evidence than it seemed at the time: a remembered fact restated
instead of re-checked, an `HTTP 200` read as confirmation, a grep that failed to match, a vendor
recommendation adopted without testing whether it applies, or a probe that was talking to the
wrong server. When a number matters, build a model of
it that predicts what *should* fail, then run that case too. A figure that only ever succeeded has
been observed; a figure whose neighbours were shown to fail has been measured.
