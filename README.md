# openai-compat-plugin-cc

A Claude Code plugin that delegates work to models you host yourself — anything speaking the
OpenAI-compatible `/v1/chat/completions` API: [LM Studio](https://lmstudio.ai), oMLX,
Unsloth Studio, vMLX, MTPLX, Splash, or a remote compatible endpoint.

Inspired by [`openai/codex-plugin-cc`](https://github.com/openai/codex-plugin-cc), but the transport
is plain HTTP and the providers are configuration rather than code, so adding one is a config edit.

## Install

Clone it and load it into a Claude Code session:

```sh
git clone https://github.com/kkieranm/openai-compat-plugin-cc.git
claude --plugin-dir ./openai-compat-plugin-cc/plugins/oai -p "/oai:setup"    # try it in one session
```

Or add it as a plugin marketplace and install from there:

```
/plugin marketplace add kkieranm/openai-compat-plugin-cc
/plugin install oai@openai-compat
```

Foreground `/oai:task` and `/oai:review` run on Node 18.18+. Background jobs (`/oai:task
--background`) additionally need `node:sqlite`, available unflagged on Node 22.13+.

## Commands

| Command | What it does |
| --- | --- |
| `/oai:setup` | Probes every configured provider and reports which are reachable and what models they have loaded. Seeds the config file on first run. |
| `/oai:task` | Delegates one request to a local model and returns its answer verbatim. |
| `/oai:review` | Has a local model review your diff, then checks each finding against the code and fixes the real ones. |

```
/oai:setup
/oai:task summarize what this module is responsible for
/oai:task --file src/parser.js --file src/lexer.js where would an off-by-one hide here?
/oai:task --provider omlx --model mlx-community/Qwen3-8B draft a docstring for this function

/oai:review                      # working tree + staged + untracked, vs HEAD
/oai:review --staged
/oai:review --base main          # the whole branch
/oai:review --commit 1ea398f
/oai:review --file src/parser.js pay attention to the error paths
```

Useful flags: `--provider <name>`, `--model <id>`, `--base-url <url>`, `--file <path>` (repeatable),
`--prompt-file <path>`, `--timeout <seconds>`, `--max-tokens`, `--temperature`. `/oai:review` adds
`--staged`, `--base <ref>` and `--commit <ref>` (one commit), and takes any trailing text as extra instructions
for the reviewer. For a merge, `--commit` reviews its combined diff; files the merge took as another parent
had them are counted in a note, not sent; for a parsed report `/oai:review` then runs one more single-pass review with `--json` to list them (`mergeOmitted`), naming them when that list arrives whole. Under `--diff-only`, or
when only hunks are sent, a file that differs from every parent yet matches one of them in every region it changes, as after a clean combine or a conflict resolved to different sides in different regions, is neither sent nor named.

## Configuration

`~/.config/oai-plugin/providers.json`, created on first run (override the location with
`OAI_PLUGIN_CONFIG`):

```json
{
  "defaultProvider": "lmstudio",
  "providers": {
    "lmstudio": { "baseUrl": "http://localhost:1234/v1", "contextLength": 8192 },
    "omlx":     { "baseUrl": "http://localhost:8000/v1" },
    "unsloth":  { "baseUrl": "http://localhost:8888/v1" }
  }
}
```

Per-provider options: `defaultModel`, `contextLength`, `timeoutSeconds`, `prefillTokensPerSecond`,
`generationTokensPerSecond`, `servedModelIds` (below), and `apiKeyEnv` (name of an environment variable
holding the key — preferred) or `apiKey`. All are optional: `contextLength` is detected where possible,
and `defaultModel` is only needed when a server offers more than one chat model. Setting
`contextLength` is worth it for `/oai:review`: without a window figure it sends the diff-covered
changed files as hunks alone rather than building a request nothing can size, so a review is narrower
than it needs to be (it says so when it does). Files covered by no diff — untracked, or given with
`--file` — still go whole either way, because withholding the only copy of that code would review
nothing.

The two rate options exist only so `/oai:task` can tell you roughly how long a request will take
**before** it spends it — prefill is silent and can run to minutes on a large input, which is exactly
when you would rather have used `--background`. They are yours to measure, and nothing is estimated
without them: a rate copied from someone else's hardware would be acted on as confidently as a real
one, so the plugin says nothing rather than guessing. Take them from a run's own footer, which
reports prefill, generation and tokens separately. The seeded ports are each project's documented default; correct them if your server listens
elsewhere.

`servedModelIds` is for a server whose replies name a model under a different id than the one it
lists. Unsloth Studio, for example, lists `lmstudio-community/Qwen3.8-27B-MLX-4bit` but every reply
reports `Qwen3.8-27B-MLX-4bit`, so each run is reported as a substitution. Map the requested id to the id the server reports:

```json
"unsloth": {
  "baseUrl": "http://localhost:8888/v1",
  "servedModelIds": { "lmstudio-community/Qwen3.8-27B-MLX-4bit": "Qwen3.8-27B-MLX-4bit" }
}
```

A reply naming exactly the declared id for the requested id is then not a substitution; every other
pair is still compared exactly. The mapping is your assertion that the two ids are the same model,
not proof of it — nothing the plugin can query confirms it — so `--json` records it as
`declaredServedModel` beside `requestedModel` and `model`, the `/oai:task`, `/oai:review` and
`/oai:result` footers show such a reply as `model: <served> (declared for <requested>)`, the
review-sweep reports name each pairing a sweep entry relied on, and the
sweep reproduction reader discloses such a run as provenance-unverifiable. Declare only an id the
server does not also list as a model of its own: if it does, a real swap to that model would be
accepted as the requested one. The declaration describes the provider's own endpoint: it does not
apply under `--base-url` to a different endpoint, or to a bare `--base-url` with no `--provider`.

MTPLX is not in the seeded config. Its documented default port, 8000, is oMLX's too, so start its API server on
another port and add a profile for it:

```sh
mtplx serve --port 18083
```

```json
"mtplx": { "baseUrl": "http://localhost:18083/v1" }
```

MTPLX needs no API key by default. It lists one chat model and answers a request naming any other id
with that model, so the plugin refuses an id MTPLX does not list rather than send it. MTPLX thinks by
default; the plugin's `--enable-thinking false` turns that off.

Splash is not in the seeded config either. Its default port, 8000, is also oMLX's, so serve it on another
port and add a profile for it:

```sh
splash serve --model unsloth/Inkling-2-Mini-GGUF:UD-Q4_K_M --port 18084 --default-reasoning-effort medium
```

```json
"splash": { "baseUrl": "http://localhost:18084/v1", "timeoutSeconds": 1800 }
```

Splash requires an API key only when it is started with `--api-key` or with `SPLASH_API_KEY` set in its
environment; then give the profile an `apiKeyEnv` naming a variable that holds the key, set where Claude
Code runs. It serves the one model it was started with, and the plugin reads its window from that model's
`max_model_len` in `/v1/models`. After ten idle minutes it frees the model's weights (`--idle-release`), so
the next request first waits for them to load again. The profile's `timeoutSeconds` raises the wait for the
first token, which covers reading the prompt and any reload, above its 600-second default: a very large
request can outlast the default, and one near the detected window may need more than 1800.

The command's `--default-reasoning-effort medium` makes medium the effort of every request that names no
effort. Without it, Inkling-2-Mini thinks at effort `high`: in a single test, a `/oai:review` whose request
was about 35,000 tokens reasoned until the plugin cut it off near its reply budget, without a usable answer,
while the plugin's `--reasoning-effort medium` completed it, and a single-file review completed at `high`.
With the command's flag, the same review completed without the plugin's effort flag, also in a single test.
In a one-word-prompt test, neither the plugin's `--enable-thinking false` nor the plugin's
`--reasoning-effort none` stopped it thinking (its `/v1/models` lists `minimal` to `xhigh` as this model's
efforts). Splash's own `--reasoning-effort none`, given when the server starts, is documented to turn
thinking off for every request whatever it asks; that was not tried with the plugin.

Unsloth Studio lists every model on disk in its `/v1/models`, and marks the one it has loaded. With
several listed and none named, the plugin picks the loaded one once Studio confirms it is a chat model,
says none is loaded, or lists the several that are and asks. A model is loaded in Studio or with its
`POST /api/inference/load`. A model that is listed but not loaded is refused by Studio unless its
"Switch model by request" setting (Settings > API) is on. Studio answers an id it does not list with
the loaded model, so the plugin refuses such an id rather than send it.

Provider precedence is `--base-url` > `--provider` > `defaultProvider`. Model precedence is `--model` >
the profile's `defaultModel` > the server's sole chat model (on Unsloth Studio, only one it reports
loaded and confirms is a chat model). If a server offers several chat models and none is named, the
plugin lists them and asks rather than picking one for you — unless the server reports every model's
loaded state (LM Studio, Unsloth Studio), when it picks the one reported loaded, says none is, or lists
the several that are and asks. Models the server reports as embeddings (LM Studio's model type, or a
loaded model Unsloth Studio confirms is one) are never chosen; on Unsloth Studio, a loaded model it
gives no clear answer about leaves the plugin listing the models and asking, and a sole model it lists
as not loaded is reported rather than picked. **`--model` selects which model is requested; it does not
configure how the server loads it.** Whether an id that is downloaded but not resident gets loaded on
demand is the server's decision, and observed behaviour differs — observed on LM Studio 0.4.20, which
attempts the load, sizes it by its own settings, and may refuse for want of memory (a 7.15 GB model it
sized at 44.87 GB), and on oMLX 0.5.7, which loads on demand successfully. Those are two observations
at two versions, not an account of every server: if yours is neither, nothing here predicts what it
will do — including whether it refuses at all, since a server may instead answer from whatever it
already has loaded. `/oai:setup` says why it picked a model: reported loaded, the one offered for a chat
request, or the one offered and not reported loaded. Only a model a server identifies as an embedder is
excluded, so on a server that gives no model type a sole embedder is selected. A named provider must exist
even when `--base-url` overrides its endpoint, and if
that URL points at a different host the profile's API key is **not** sent with it.

Flags go before the request text; from the first word of the request onward, everything is taken
verbatim, so apostrophes, quotes and backslashes need no escaping. To ask about a flag by name, put
the request after a bare `--` (`/oai:task -- explain the --file flag`) or use `--prompt-file`.

## Notes

- **Oversized input is refused, never truncated.** The plugin refuses work that cannot fit the
  model's context window, quoting both numbers, rather than silently sending half the input. The
  size is an estimate. Non-ASCII text (accented Latin, CJK, emoji, …) is counted conservatively —
  about threefold for Chinese prose — so input dense in it can be refused before the window is
  actually full; the refusal usually notes when that may be the cause.
- **A refused reply budget is retried once, at the budget the server names.** A server can refuse a
  request's `max_tokens` with HTTP 413 and state the largest it would take — vMLX sends
  `safe_cap=<N>` when the budget exceeds its projected memory headroom, a figure that moves with load.
  `/oai:review` then plans the whole request again with `N` as its reply budget, says so on stderr, and
  sends it once, inside the same `--max-seconds` deadline. A second refusal is final, and so is a
  stated budget below the 4,096 tokens a review's reserve shrinks to for a large input, or no smaller
  than the one refused. `/oai:task` does not retry; its error names the budget to pass as
  `--max-tokens`, unless the request already asked for no more than that. An HTTP 413 is reported
  with the reason `request-too-large`, and each attempt in the `--json` record carries the
  `maxTokens` it asked for. A cap stated with any other status is not read.
- **The window is detected automatically** on LM Studio, oMLX, vMLX, MTPLX, Unsloth Studio, Splash, vLLM,
  llama.cpp and TGI, and `/oai:setup` shows where the number came from. On MTPLX it is
  `execution_window.tokens` from its `/health`, the window it actually serves — lower than the figure
  its `/v1/models` lists when `--context-window` is set above what fits in memory without
  `--allow-swap`, since MTPLX then refuses longer prompts (with `--allow-swap` it admits them and
  `tokens` is the configured window) — and without that reading no window is detected. On vMLX it is
  the server's prompt cap, for the model under the name the server lists (another name the server also
  accepts gets none), read only while a model is loaded so that probing does not wake a sleeping vMLX
  (for a `baseUrl` at the server's root; one with a query string is sent `/v1/models` without it once
  `/health` identifies vMLX, while an unidentified `/health`, or a 401/403 for `/v1/models` without the
  query, sends `/v1/models` with it, which can wake the model); a cap set with `--max-prompt-tokens`
  above the model's own context is taken as given, so set `contextLength` in that case. Only the window
  a server is *actually serving* counts — a model's theoretical ceiling is ignored, since guarding on
  it would admit input the server rejects. Where nothing can be detected the plugin warns instead of
  guessing, and `contextLength` on a profile overrides detection. An undetected window is not treated
  as a large one: `/oai:review` stops sending the diff-covered changed files whole rather than shipping
  a request it cannot size, and reports the skip. Files covered by no diff still go whole — see the
  review command's docs.
- **Review findings are claims, not conclusions.** They come from a small model asked to report
  findings in a fixed shape — requested in prose and parsed leniently by default, or as a strict JSON
  schema under `--structured-output`. Each one is checked against the real code before anything is
  changed, and a finding that cannot be reproduced is reported as refuted rather than fixed. Expect
  false positives.
- **A schema-constrained reply arrives in the model's reasoning channel**, not `content` — the
  grammar leaves it unable to close its thinking block. The plugin reads it there, but only under a
  schema, where parsing proves what it is. Without one, an empty answer is an error, never silence.
- **A foreground call blocks, and prints nothing until it is done.** The transport itself reads the
  reply as an SSE stream, but the command buffers it: a slow local model prints a `Contacting …` line
  to stderr, then the whole answer at once with a footer of provider, model, duration and token
  counts. Nobody sees output arrive incrementally.
- **Work that would outlast your patience goes in the background.** `/oai:task --background` prints a
  job id instead of an answer, and the request — including the full text of every `--file` — is frozen
  at submission, so editing those files afterwards does not change what the model was asked. The job
  outlives the session that made it. `/oai:status` says what it is doing, `/oai:result <id>` prints
  its answer, `/oai:cancel <id>` asks it to stop. One background job runs at a time; the rest queue.
- **`oai:oai-delegate` is a subagent that does the choosing for you.** Give it a bounded task and it
  selects the files, submits one background job, and hands back a short account plus the job id —
  keeping both the file reading and the model's full reply out of your session. The verbatim answer
  stays one `/oai:result <id>` away.

## Privacy

Your prompts and any files you attach are sent only to the model server you configure — there is no
other network destination. A background job persists its request (including the full text of every
attached file) in a local SQLite database under your state directory (`$XDG_STATE_HOME`, or
`~/.local/state` by default), created with restrictive permissions; the provider config lives in
`~/.config/oai-plugin/providers.json`. Prefer an `apiKeyEnv` entry over putting a credential in a
provider's URL. A credential in the query string of a *configured* provider is committed to the jobs
database as a hash rather than stored; but a credential in the URL path — or in an ad-hoc `--base-url`
query — is stored as given, and a path-embedded one is also shown back to you on `/oai:status` and in
interactive error output.

## Development

```sh
npm test    # network-free; runs against an in-process fake OpenAI-compatible server
```

The test suite requires `zsh` on `PATH`. See [`CLAUDE.md`](CLAUDE.md) for architecture and conventions,
and [`CHANGELOG.md`](CHANGELOG.md) for shipped capabilities.

### Review benchmark

`bench/review-bench.mjs` scores `/oai:review` on local models and Claude models side by side. Every
model is handed the same request: the companion's review prompt for each case, captured once at a
fixed context window (61,696 tokens by default). Local models get it through the real companion;
Claude models get it through `claude -p` with settings, tools, MCP and slash commands switched off,
after a gate confirms the CLI adds only a small fixed block to the input.

```sh
node bench/review-bench.mjs --cases ~/cases --out ~/results/run1 \
  --local lmstudio:qwen/qwen3.6-35b-a3b --claude claude-sonnet-5-5 --reps 3 --claude-budget 20
node bench/compare-bench.mjs --cases ~/cases --out ~/results/run1
```

`--local PROVIDER:MODEL[@EFFORT]` and `--claude MODEL[@EFFORT]` read `@EFFORT` only for `none`,
`minimal`, `low`, `medium`, `high`, `xhigh` and `max`; any other `@` suffix is part of the model id
(`lmstudio:qwen/qwen3.6-27b@4bit` names that model at the server's default effort), and
`lmstudio:qwen/qwen3.6-27b@4bit@high` gives both. A `--claude` arm takes only `low`, `medium`, `high`,
`xhigh` and `max`, the efforts the Claude CLI accepts; `none` and `minimal` are refused before any call. Other
flags: `--reps`, `--window`, `--case ID` (repeatable), `--claude-budget USD`, and `--filler TOKENS` (Claude
arms only: prepends neutral filler to the input, to check that the harness does not move a model's score).
`compare-bench.mjs` takes `--judge-budget USD`, `--exclude ARM` and `--inertness DIR` (the `--filler` run's out
directory). A local run answered by a model other than the one requested is
recorded as `substituted`, never scored, and tried again on resume, whether the reply was an answer or
a failure that followed it (a reasoning-only, length-capped or cut-short reply carries the served id on
the `--json` failure envelope of a single-pass review as `model` and `modelReported`). A scored run that named no served model
the server confirmed (the server reported none, or lists no per-model catalogue, as llama.cpp and TGI do)
cannot be checked, and the report counts those per arm. A run whose first reply failed model-side and was
answered by a salvage follow-up is `retried`: final, never scored or ranked, whichever model replied, and
counted per arm in the report. A scored run whose only attempt failed model-side, with no follow-up sent,
has no timing, so it is left out of the response-time and generation-speed columns.

A case is a directory holding `case.json` (its answer key) and the `before/` and `after/` trees of the
change; `bench/lib/case-schema.mjs` defines the format and `bench/fixtures/synthetic/` has examples.
`--cases` and `--out` must be outside this repository. `compare-bench.mjs` has two Claude judges
(Opus and Sonnet) score each run; an item counts as found only when both agree, and splits are listed
for a ruling. The report ranks models by defects found among those a later fix commit proved real, on
the cases every ranked model has a scored run of (`--exclude ARM` drops a sparse arm). It refuses to
rank records, or judge verdicts, made with different windows, plugin commits, uncommitted plugin code,
canonical inputs or Claude CLI versions; `--allow-dirty` lets `review-bench.mjs` run on uncommitted
`plugins/` or `bench/` code, but those records can never be ranked. The local arms stop when the
plugin code changes during a run (a commit under `plugins/`, or `plugins/` going from clean to
uncommitted or back), and the cell in flight writes no record. Every run reads that identity at the
start, and each canonical-request capture is bracketed by readings: one taken under changed code is not
saved and stops the run (a capture behind the Claude gate stops the Claude arms). Every run captures
each case's request afresh and refuses, before any arm, when it differs from the one saved for that case
(use a fresh `--out`, or delete that case's canonical file and its records); an identical one is kept and
its recorded basis refreshed, so a key-only edit to `case.json` keeps its records. Not detected: a further uncommitted edit to an already uncommitted `plugins/`, or an
edit made and reverted within one capture or cell. Both drivers refuse to start unless
`git config core.hooksPath` is `.githooks` and that directory holds an executable `pre-push`, so a clone
that produces results scans its own pushes; results copied by hand into a clone that never ran the bench
are not scanned there. The hook reads its denylist from `~/Code/review-cases/denylist.txt`, or from the file
named by `OAI_LEAK_DENYLIST`, and refuses every push when that file is missing or empty. A
Claude CLI change during a call keeps no result and stops the Claude arms, or the judging. Set `DISABLE_AUTOUPDATER=1` for the whole of a
benchmark run so the Claude CLI does not update mid-run. Claude runs bill your plan; both drivers
take a dollar budget and resume where they stopped.

## License

[MIT](LICENSE).
