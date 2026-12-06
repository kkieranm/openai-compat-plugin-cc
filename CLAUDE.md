# openai-compat-plugin-cc

A Claude Code plugin (in the style of `openai/codex-plugin-cc`) that delegates work to models on any
OpenAI-compatible server — LM Studio, oMLX, Unsloth Studio, or anything else serving
`/v1/chat/completions`.

This file orients an agent or contributor working in the repo. User-facing behaviour is documented in
[`README.md`](README.md); shipped capabilities are summarised in [`CHANGELOG.md`](CHANGELOG.md).

## Architecture

Providers are **config data, never code paths**. `plugins/oai/commands/*.md` shell out to
`plugins/oai/scripts/oai-companion.mjs`, which resolves a profile from
`~/.config/oai-plugin/providers.json` and makes one `fetch` call. Adding a provider is a config edit,
not a code change.

There is no build step: the plugin is markdown command definitions + JSON manifests + ESM scripts.
The installed plugin is `plugins/oai/` alone — the marketplace `source` names it, so `tests/` and
`bench/` never reach the plugin cache; `tests/plugin.test.js` pins what may live there.

Key modules under `plugins/oai/scripts/lib/`:

- **`config.mjs`** — loads and normalises `providers.json`; `normalizeBaseUrl` validates the endpoint
  (a bare `host:port` is *not* a valid base URL — the protocol must be http(s)).
- **`model-info.mjs`** — detects a provider's context window and model types by probing vendor
  endpoints and trusting the window a server actually serves over a model's theoretical ceiling;
  `discoverModels` owns the order and query string of every discovery request.
- **`model-selection.mjs`** — the single authority on which model a task uses: picks the server's
  loaded model when several are offered and none is named, and refuses an id no catalogue lists.
- **`sampling.mjs`** — `SAMPLING_PARAMS` is the one registry of vendor sampling/reasoning parameters a
  request may carry (`reasoning_effort`, `top_p`, `top_k`, `min_p`, `presence_penalty`,
  `chat_template_kwargs`); validation, request-body assembly and the DTO all iterate that one table,
  so a parameter can't be admitted in one place and dropped in another.
- **`http.mjs` / `stream-collect.mjs`** — the only place the repo speaks HTTP: streamed chat
  completions read as SSE, with explicit first-token and idle budgets that mean "the model is
  working".
- **`structured.mjs`** — can request a strict JSON `response_format` schema, but does **not** by
  default: a schema builds a grammar in some servers (LM Studio) whose lexer can crash on long
  generations, so the default path asks for the shape in prose and parses leniently.
  `--structured-output` opts back in for servers without that grammar engine.
- **`git-diff.mjs`** — for `/oai:review`, sends each changed file whole alongside the diff when the
  window can be sized, and falls back to the diff alone when it can't; `--diff-only` sends the diff alone.
- **`job-store.mjs`** and the `job-*.mjs` family — background jobs (`/oai:task --background`). The
  concurrency design is a SQLite transaction, not a file protocol: one job runs at a time, the rest
  queue. Requires `node:sqlite` (see the footgun on Node versions below).

`bench/` holds the opt-in harnesses that need a real model server: the overnight review sweep
(`review-sweep.mjs`, with `recover-sweep.mjs` and `sweep-reproduction.mjs` reading its ledgers) and the
task benchmark (`task-run.mjs`, cases under `bench/task-cases/`). The review benchmark
(`review-bench.mjs`, judged and reported by `compare-bench.mjs`) hands every model the canonical request
`capture-server.mjs` records from the real companion; its cases and results live outside this repo
(`path-guard.mjs`), and `.githooks/pre-push` refuses a push carrying any token from the private case
repo's denylist (`~/Code/review-cases/denylist.txt`, or the file `OAI_LEAK_DENYLIST` names) — enable it per
clone with `git config core.hooksPath .githooks` (`review-bench` and `compare-bench` refuse to start
without it).

## Settled product decisions

- `/oai:review` reviews uncommitted work by default; Claude verifies each finding and fixes only the
  confirmed ones (`plugins/oai/commands/review.md`).
- A server that rejects `response_format` gets the request retried without it (`review-request.mjs`).

## Commands

- **Test:** `npm test` (`node --test` over `tests/**/*.test.js`). The `tests/**/*.test.js` scope is
  load-bearing — see the footgun below. Requires `zsh` on PATH: `tests/delegate-containment.test.js`
  runs the delegate recipes under zsh, the shell they meet in practice.
- **Review benchmark:** `node bench/review-bench.mjs --cases DIR --out DIR --local PROVIDER:MODEL --claude MODEL`,
  then `node bench/compare-bench.mjs --cases DIR --out DIR` (opt-in, needs a real model and the Claude CLI;
  both refuse to start until `git config core.hooksPath .githooks` is set).
- **Overnight review sweep:** `npm run review-sweep -- --minutes N` (opt-in, needs a real model).
- **Load the plugin in a scratch session:** `claude --plugin-dir plugins/oai -p "/oai:setup"` (from
  the repo root).

## Session footguns (repeat offenders)

- **The shell cwd resets between separate Bash calls** — use absolute paths, or chain with
  `cd x && …` in one command.
- **`node --test` with no path walks the whole repo**, running any file named like a test, including
  one inside a benchmark case tree (a case's `before/` or `after/` holding a `*.test.js`). The `tests/**/*.test.js` scope prevents this;
  a test asserts the scope survives. Recent Node also rejects a bare directory (`node --test tests/`).
- **Never `spawnSync` in a test that talks to the in-process fake server** — the sync spawn blocks the
  event loop, the server never answers, and the run hangs until the client timeout. `tests/helpers.mjs`
  `runCompanion` is async for this reason; `await` it.
- **A detached worker must not inherit or be handed a descriptor** — `runCompanion` resolves on
  `'close'`, which waits for every descriptor the child holds open, so a grandchild holding an
  inherited pipe turns `--background` into a foreground run and hangs the suite. Background jobs use
  `['ignore', log, log]`.
- **`new URL('localhost:1234')` parses** (scheme `localhost:`, null origin) — URL parsing alone does
  not validate a base URL, so `normalizeBaseUrl` also checks the protocol is http(s).
- **A model's usable window is `loaded_context_length`, not `max_context_length`** — these can differ
  several-fold for the same model. `model-info.mjs` encodes this; do not "simplify" it to the larger
  field.
- **Background jobs need `node:sqlite`**, which is available unflagged only on newer Node (22.13+).
  On older Node, background execution is unavailable and the sqlite-dependent tests skip; foreground
  `/oai:task` and `/oai:review` work regardless.
- **Plugin command markdown needs `allowed-tools: Bash(node:*)`** or the companion call fails at
  runtime.
- **A schema-constrained reply arrives in `reasoning_content` with `content` empty** — the grammar
  stops the model ever closing its think block. Reading that channel is legitimate only under a
  schema, where parsing proves what it is; without one it is scratchpad and is refused.
- **Tests must stay network-free** — the suite spins up a fake OpenAI-compatible server on an
  ephemeral port. Use the stub for manual runs when nothing is listening.

## Conventions

- **A code comment states current behaviour, not the process that produced it.** Write a comment only
  when the *why* is non-obvious.
- **Shared temp-dir cleanup lives in `tempDir()`'s `process.on('exit')` handler (`tests/helpers.mjs`),
  never a helper-level `after()`** — an import-time `after()` runs before a test file's own `after()`
  hooks and would delete directories those hooks inspect. A bare `mkdtempSync(` anywhere in `tests/`
  but `helpers.mjs` fails `tests/structure.test.js`.
- **Every recurring defect class graduates from a review note to a structural test** —
  `tests/structure.test.js` holds these, and `tests/plugin.test.js` guards the markdown command
  surface (a missing `allowed-tools` entry or a renamed script would otherwise break silently).

## Verifying and reviewing changes

- Prove a change with the repo's **`verify`** skill (`.claude/skills/verify/SKILL.md`) — tests, a real
  plugin load, and a delegation round trip.
- Review with the built-in **`/code-review`**.
- Commit gate: tests green and the `verify` skill passed before committing.
- Commit directly to `main`; there is no per-feature branch.

## Grilling checklist — schema/shape questions worth surfacing early

- ids: type and provenance (e.g. who mints job ids, where they are stored).
- migration story for any persisted state (the providers config, the jobs database).
- Provider selection: config profile vs ad-hoc `--base-url` vs auto-detect by probing ports.
- Model selection: pinned in config vs whatever is loaded vs load-by-name.
- Sync vs async delegation, and whether a job model is warranted.
- Context handling: fail loud vs truncate vs chunk; where the window figure comes from.
- How much session context is shipped to a local model, given small windows.

## Tracker

Open work lives in `BACKLOG.md` (ordered, stable global IDs). Completed items move to
`BACKLOG_DONE.md`; blocked/refuted/not-worth-doing items to `BACKLOG_PARKED.md`. "Pick next item" =
the lowest-ID open item; "mark done" = move its entry to `BACKLOG_DONE.md`. IDs are never reused and
continue the GitHub issue/PR numbering (`#1`–`#48`), which is no longer used for the owner's own
work. Shipped work is also summarised in [`CHANGELOG.md`](CHANGELOG.md).
