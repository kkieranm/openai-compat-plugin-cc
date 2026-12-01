# Changelog

All notable changes to this project are documented here, loosely following the
[Keep a Changelog](https://keepachangelog.com) convention.

## Unreleased

### Added

- Splash is documented, with a profile on port 18084 since its default port is oMLX's; the existing
  `/v1/models` `max_model_len` detection reads its window.
- MTPLX is supported, with its context window detected from `/health`'s `execution_window`: the window
  it actually serves, which is smaller than the one its `/v1/models` lists when `--context-window` is set
  above what fits in memory without `--allow-swap`. Without that reading no window is detected, and an
  id MTPLX does not list is refused either way. The README shows a profile on port 18083, since MTPLX's
  documented default port is oMLX's.
- A provider in `providers.json` can declare `servedModelIds`, mapping a requested model id to the id its
  server reports in replies — for Unsloth Studio, which lists `lmstudio-community/Qwen3.8-27B-MLX-4bit`
  and answers as `Qwen3.8-27B-MLX-4bit`. A reply under the declared id is no longer reported as a
  substitution by `/oai:task`, `/oai:review`, `/oai:result` or the benchmark; every other pair is still
  compared exactly. The declaration is the operator's assertion, not a check: `--json` carries it as
  `declaredServedModel`, the `/oai:task`, `/oai:review` and `/oai:result` footers show such a reply as
  `model: <served> (declared for <requested>)`, the benchmark report names each pairing a scored run
  relied on, the review sweep's report names each pairing an entry was accepted under, and the sweep
  reproduction reader (`bench/sweep-reproduction.mjs`) counts a run accepted that way as
  provenance-unverified.
- `/oai:task` and `/oai:review` take `--enable-thinking true|false`, sent as the chat template's thinking
  switch (`chat_template_kwargs.enable_thinking`). Checked with Qwen3.8-27B (MLX 4-bit): `false` turned
  thinking off on oMLX, vMLX and Unsloth Studio; on LM Studio `true` did not make the model think, and
  there it thought when `--reasoning-effort` was sent and not otherwise. The `--json` envelope records the
  switch as requested, not as honoured: whether a reply reasoned is still read off the reply.
- `npm run bench` accepts `/oai:review`'s sampling and reasoning flags — `--reasoning-effort`, `--top-p`,
  `--top-k`, `--min-p`, `--presence-penalty`, `--enable-thinking` — forwards them to every review, states
  each one set in the report, and declines to rank two runs that differ in any of them. Unset, each server
  uses its own defaults, which may differ from server to server.
- The context window is now detected on vMLX, from the prompt cap it enforces, so the size check works
  there without a `contextLength` in the config. The window is read only while vMLX has a model
  loaded, so checking it does not wake a sleeping vMLX into reloading its model (for a `baseUrl` at
  the server's root; one with a query string is sent `/v1/models` without it once `/health`
  identifies vMLX, while an unidentified `/health`, or a 401/403 for `/v1/models` without the query,
  sends `/v1/models` with it, which can wake the model). A cap set with `--max-prompt-tokens` above
  the model's own context is taken as given; set `contextLength` in that case.
- A failed review's `--json` envelope reports `salvaged`, which request's reply the review could not use, and
  `multiPass: true` when its cause fields are ORed across passes.
- A multi-pass review's findings carry `severities`, one per pass that flagged the location, and the text tag
  lists them when they differ. A readable pass's line names that pass's own caveats, where the union's notes
  say only "in at least one pass".

### Changed

- A `/oai:review` that sent the changed files whole and ended with reasoning but no answer
  (`token-reserve-cutoff` or `reasoning-only`, with no salvage answer) now suggests `--diff-only` (warning
  that less surrounding code can miss defects), changing or omitting `--reasoning-effort` when it was
  passed, or a smaller target, instead of the previous hint, which could advise raising `--max-tokens`.
  Reviews whose tracked changes went as the diff alone (for example `--diff-only`, or a target with no
  tracked changes), and a salvage the deadline ended, keep their hints. A whole-file reply the server
  stopped at its token limit with reasoning but no content (`token-exhaustion`, unless the reply came
  under a `--structured-output` schema) keeps its budget hint, now led by the same `--diff-only` remedy
  and `--reasoning-effort` clause.
- `/oai:review --max-seconds` (or a profile's `maxSeconds`) now bounds salvage follow-ups too: each runs
  inside the review's deadline instead of on a fresh 300s budget of its own, so salvage no longer adds up
  to 600s per pass beyond the cap. A `deadline-timeout` is therefore no longer salvaged — it is reported
  with its partial reasoning — and a review whose deadline ends a salvage follow-up is reported as a
  `deadline-timeout` too, keeping the original reply's partial reasoning and naming its original reason;
  salvage still recovers a reasoning-cutoff or reasoning-only reply. A salvage follow-up the
  server refuses as too large (`request-too-large`) now ends salvage — no larger, untrimmed follow-up is
  sent after it — and the review reports its original failure, with the refusal kept in the attempt
  record.

### Fixed

- A background job that waited for the queue's lock now records its start, and judges the jobs ahead of it, as of
  the moment it obtained the lock rather than when it began waiting, which could be up to 10 seconds earlier.
  `/oai:abandon` likewise stamps the row it writes off, or hands back to recovery, with the moment it obtained the
  lock.
- `/oai:review --commit` on a merge no longer tells the model it holds every changed file whole when the merge took
  a file as another parent had it, in neither its combined diff nor the files sent. A note now counts such files
  and points at `--json` for the list (`mergeOmitted`), which `/oai:review` then fetches, for a parsed report, with
  one more single-pass review; a merge whose files cannot be compared with its first parent says so, with git's
  error or the reason (`mergeOmitted: null`, `mergeListError`). Either drops the claim; the failure envelope
  carries both fields once the review target was collected. A merge's diff no longer hides a deletion as a rename.
  The unreadable-file note and "Nothing to review" quote a path unless it is plain ASCII letters, digits and
  `._/+@=-`, writing each character outside printable ASCII as `\uXXXX`; `--json` carries it as is. `/oai:review`
  and `/oai:task` `--json` escape control, bidi and line-separator characters in every string; git's error text in
  a message is stripped of them, runGit joins its lines with `; `, and the merge note carries its first line.
- `/oai:review` no longer tells the model it holds every changed file whole when an untracked file it
  sends is, on disk, the file at a path the change removes under another spelling. On a case-insensitive
  volume, a tracked `Dir/gone.txt` whose directory was renamed to `dir` and which was removed from the
  index was sent as untracked `dir/gone.txt`, and when another changed file was sent whole beside it the
  request kept that claim. The two paths are now matched by the file the volume resolves each to, as well
  as by name.
- `/oai:review` and `/oai:review --base` on a branch with no commits say the branch has no commits yet,
  and name `--staged`, which reviews only what is staged, and `--file`, instead of failing with git's error
  naming `HEAD`. A branch whose ref points at a missing object still gets git's own error.
- `/oai:review --base` refuses a value beginning with `-`, naming the flag. Git read most such values as
  an option: `--base --octopus` (or `--independent`, `--fork-point`, or an abbreviation of one such as `--oct`)
  reported nothing to review, and other such values failed with an error from git. `--commit` refuses one in
  the same words; it was already refused, as a value that could not be resolved to one commit. A ref whose
  name begins with `-` is given by its full refname or its commit id.
- `/oai:review` refuses an empty `--base` value, naming the flag, when it arrives as `--base=` in an
  argument of its own or as `--base ""` in a single-string command line. Either reviewed uncommitted
  changes (or staged changes with `--staged`) as if `--base` had not been given. `--commit` and `--file`
  still take precedence over `--base`, whatever its value.
- The review sweep's `--from` pins the one commit its revision names, and refuses a revision that does not
  name exactly one, naming the flag. A range (`A..B`) swept from its tip; `^X` swept no commits; a `:/<text>`
  search was refused, or, with `|` in the pattern, could sweep from a different commit; and a revision git
  could not resolve, beside a file named `<name>^{commit}` in the directory it reviews (the repository root,
  or the one `--repo` names), failed with git's own error.
- The review sweep (`npm run review-sweep`) no longer stops when the directory it reviews (the
  repository root, or the one `--repo` names) holds a file named after a commit it walks. Git read the
  commit id as ambiguous between a revision and that file.
- A default `/oai:review` now sends the staged content of a changed file marked skip-worktree or
  assume-unchanged, which is what its diff shows. It sent the file on disk instead, or listed the file
  unreadable when sparse checkout had left it off disk.
- `/oai:review` run in a repository whose directory name ends in whitespace (a space, tab, newline, carriage
  return, no-break space or similar) now reviews that repository. Every mode that reads the repository (all
  but `--file`) resolved the root with that whitespace removed and read the directory named without it.
  When that directory was another repository or sat inside one, that repository was read and sent: its
  uncommitted changes by default, its staged changes under `--staged`, or the commits `--commit` or `--base`
  named when they resolved there. Otherwise the review failed with "Could not run git" or a git error.
- `/oai:review` no longer fails when a file in the repository root is named after the revision it reads:
  `HEAD` for the default review, the commit's full id for `--commit`, or `<merge-base>..HEAD` for `--base`.
  Git refused each such review as ambiguous between a revision and a file. On a branch with no commits, git
  read `HEAD` as a path when a file of that name existed: an ignored or staged one made the default review
  report nothing to review although changes were staged, and an untracked one made it fail on an unrelated
  option-order error. That review now gets the same refusal as it does without the file.
- `/oai:review`'s default target (uncommitted changes) no longer follows a path it sends when that path is
  itself a symlink. Any path it listed that was a symlink to a readable text file, whether untracked, staged
  as new, renamed, pointed somewhere new or replacing a tracked file, was sent as the target's bytes,
  labelled as the link's own path; the target could sit outside the repository or be a file git ignores. A
  symlink is now sent as its link text, the text git stores for a link; for a tracked link that is what the
  diff shows and what `--staged`, `--base` and `--commit` already sent. A link that was listed as
  unreadable, such as a dangling link, a link to a directory or a link to a binary file, is now sent the
  same way. A path that turns into a FIFO or a device after git lists it is listed as unreadable instead of
  being waited on or read.
- On macOS, `/oai:review --commit`, `--base` and `--staged` read a file tracked under a decomposed (NFD)
  name from its own blob, so it is sent whole whenever the review sends whole files. Git looked the name up
  composed: the lookup failed, so the file was listed as unreadable and only its hunks were sent, or, when
  the tree also tracked the composed spelling of the same name, it silently returned that other file's body,
  which then went out as this file's whole content.
- `/oai:review --staged` reads a staged file whose name begins with a stage number and a colon, such as
  `0:foo.txt`, from its own index entry. Git read such a name as a stage of another path, so it was sent
  with that path's body (`0:foo.txt` with `foo.txt`'s, when `foo.txt` was tracked) or listed as unreadable.
- `/oai:review --staged` no longer reads a file with unresolved conflicts as a pathspec. When the
  file's name held `*`, `?` or `[`, or the repository root held a file named after the read of its index
  entry (such as `:<path>`), git took that read as a pathspec, and its output, the HEAD commit's text or
  nothing, was sent as the conflicted file's complete body; such a file is now listed as unreadable. And
  `--staged`, `--base` and `--commit` read a file's committed or staged body even when a file in the root
  is named after that read (such as `HEAD:<path>`), where git refused it as ambiguous and the file was
  listed as unreadable. Those three modes no longer read a changed file whose path holds `..` (such as
  `notes..main`) as a revision range: when both sides of the `..` resolved (the text before it naming a
  tracked file or directory, the text after it empty or naming a revision), git sent what that range
  produced, such as its log and patches with other branches' commits, as the file's body.
- `/oai:review` of a tree whose only change is untracked files that cannot be read or are binary names
  those files instead of reporting that there is nothing to review because the change is empty.
- The review sweep (`npm run review-sweep`) reads a commit's paths NUL-delimited, so a path holding a
  newline or leading space is matched against `--include` by its real name.
- `/oai:review` sends an untracked file whose name holds a tab, a newline, a double quote or (under the
  default `core.quotePath`) a non-ASCII character in a UTF-8 name. Git quoted such a name, so the file could
  not be read and its body, the request's only copy, was left out. On macOS, a file the change removes from
  the index under a decomposed (NFD) name, while its disk copy is sent as untracked, now withdraws the claim
  that the request holds every changed file whole. Also on macOS, git lists a file tracked under an NFD name
  as untracked under its composed spelling, so that file is now sent as an extra whole-file block, and a tree
  with nothing else changed is reviewed rather than reported as having nothing to review.
- A reasoning-only reply on a review's retry at a server's stated cap no longer advises raising `--max-tokens`,
  which the server has ruled out.
- A server's stated error is shown when the stream then fails before finishing. The failure keeps its reason
  and its retries, and the final error of a foreground task or single review request now carries the
  server's words on stderr.
- Model discovery ignores a listing entry with no usable id. Such an entry could be selected, so that setup
  printed `selected: undefined` and said Ready; crash setup outright; or hide what the server's other
  endpoints report, letting an embedding model be picked for chat.
- A review no longer claims it holds every changed file's content after the change when a file it sends
  is one the diff removes, as after `git rm --cached` beside another edit.
- `--commit` takes one commit. A range such as `A..B` is refused instead of reviewing a list that
  disagreed with the diff, with empty file bodies, and an empty value is refused instead of falling
  through to uncommitted work. The review notes also now stay true of an untracked file, an added file,
  a gitlink and a mixed target.
- A bench report can no longer lose text between two blank values: an empty code span's backticks
  paired with the next one on the line, swallowing what lay between. A blank value now prints `(none)`
  or the site's own wording, or leaves the attribution out.
- The review prompt no longer calls a file's body "current": on `--commit`, `--base` and `--staged` it is the
  file after the reviewed change, not the working tree. A sweep's hunks-only note drops its hedge about files
  no commit review can send.
- `/oai:review` no longer advises raising `--max-tokens` on a reasoning-only reply when the window held the
  reply budget below the ceiling, whatever cut it. A reasoning-only `/oai:task` failure now reports
  `reason: reasoning-only` in `--json`, as a review does.
- `/oai:setup` gives a reason for a sole model it picks, in text and `selectedModelReason`, and says when the
  server does not report that model loaded.
- `/oai:review` no longer says the model saw only diff hunks when a change only deletes files. A file
  removed with `git rm --cached` and kept on disk still goes whole on a default review, unless it is ignored.
- An error a server states inside a successful response is now read as one. A reply that states
  one and carries no text is reported as `stream-error-frame`, with the server's own message where it
  gave one, and not re-sent, instead of `empty-completion` retried twice with the message lost; that covers a chunk
  carrying `choices`, as MTPLX sends, and a non-streamed reply. A chunk with an error and a `finish_reason`
  of `error` now ends a reply before any text, whatever follows it. After text, a reply that stated an
  error and gave no finish reason, or ended on one, is `stream-unfinished` and re-sent, instead of being
  returned as a finished answer that exits 0. A connection that fails after a stated error is still
  reported as a transport failure and re-sent, without the server's text (#42).
  On `/oai:review` such a reply with reasoning and no content no longer goes to salvage: it is re-sent,
  and fails with a partial if every attempt ends the same way.
- With several models on disk and none named, `/oai:task` and `/oai:review` select the one Unsloth
  Studio has loaded, once Studio confirms it is a chat model, say none is, or list the several that are
  and ask, and detect the selected model's context window from the budget Studio advertises for it;
  `/oai:setup` reports the same selection. A loaded model Studio reports as an embedding model is not
  selected, and a sole model Studio lists as not loaded is reported rather than picked. Previously no
  model was selected and no window detected. An id Studio does not list is refused, since Studio would
  answer it with whatever model is loaded.
- A line of a finding's evidence in the sweep report can no longer open a list, a heading, a rule or a
  code block. The reproduction report's run stamps and the sweep report's outcome tally, which follow a
  bare `- `, now render as code spans, so they cannot open a nested list. A run with no stamp reads as
  `unstamped run` and a missing outcome as `no outcome recorded`, plain text outside any span. A
  whitespace-only count of dropped findings now reads "an unknown number of" rather than opening a
  bullet. Bare URLs in model text can still render as links under a linkify renderer.
- A multi-pass review whose passes all failed no longer says every pass returned an unreadable reply;
  the terminal error is classified from the first pass alone, and later passes may have thrown, so the
  message now says none produced readable findings and that the first pass's reply was unreadable. A
  stray newline in the bench's `--lens` or `--passes` no longer splits the report's heading, which now
  shows the validated values.
- A review that ran out of tokens, or answered with reasoning alone, after the conservative non-ASCII
  count cut its reply budget no longer suggests raising `--max-tokens`, which could not have been sent.
  On a salvaged review, the reserve note says it was the review request's budget that was cut, without
  claiming the answer had less room.
- `/oai:review`'s hunks-only note now says the model saw only the diff hunks for the diff-covered
  changed files: files no diff covers, such as untracked ones, are still sent whole.
- The bench report no longer lets a provider, a model id or a model's finding text inject Markdown into
  its heading or its unmatched-findings list: those values render as code spans, and a value that is not
  a string no longer crashes the render. A failed run's stderr renders as a code block, so server text
  echoed into it can no longer render as links, HTML or headings.
- A failed `/oai:review` now says when the conservative non-ASCII count shaped the request it sent — as
  notes on stderr and as cause fields in `--json` — and a multi-pass report names it on a failed pass's
  own line. A salvage follow-up that runs out of tokens is now named as such, without suggesting
  `--max-tokens`, which cannot reach its fixed budget; a reasoning cutoff no longer says it is
  attempting to conclude after that attempt is over.
- A multi-pass `/oai:review` (`--passes` or `--lens`) no longer states a salvaged, cut-off,
  findings-limit or hunks-only caveat as true of the whole run: each now says it held in at least one
  pass. A single-pass reply that could not be parsed now also says when the model saw only the diff
  hunks.
- `/oai:review --passes` and `--lens` reports no longer imply that differently worded findings at one
  line are different defects: findings merge by file and line, so differing summaries there may
  describe one defect or several. The `--passes` and `--lens` docs say the same, and say the
  served-model check covers only the passes that were counted.
- `/oai:review` retries once when a server refuses its reply budget with HTTP 413 and states a smaller
  one it can take — vMLX's `safe_cap=<N>`. The review re-plans with that budget under the same deadline;
  a second refusal is final, as is a stated budget below the 4,096 tokens a review's reserve shrinks
  to or no smaller than the one refused. A refusal the retry answered is recorded as `refused`, not as
  a failed attempt. `/oai:task` does not retry but names the budget to pass as `--max-tokens`, unless
  the request already asked for no more than that. An HTTP 413 now carries the reason
  `request-too-large` rather than none, and each attempt record carries the `maxTokens` it asked for;
  the review sweep therefore no longer counts a commit refused with a 413 toward stopping the night
  as a server outage.
- The benchmark's warm-up request now carries the run's `--temperature` and sampling flags, so the model
  is warmed with the settings its cases are sent with; it keeps its own 16-token reply cap.
- `npm run bench:compare` reads `--temperature`, `--timeout`, `--max-seconds`, `--max-tokens`,
  `--max-attempts` and `--passes` as the bench validated them, so `--temperature ' '` ranks with
  `--temperature 0`, and a value the bench would refuse keeps two records from ranking.
- `bench/run.mjs` and `bench/task-run.mjs` refuse a word that is not a flag, as the review sweep does,
  instead of running every case with the flags after it ignored.
- The benchmark, comparison and review-sweep reports print a model id, path or other value inside a code
  span as written — `qwen3_coder` no longer reads `qwen3.coder` — and replace a backtick, `|` or line
  break in it, so the value cannot end the span or split a table row. The benchmark's case column and
  failure-count tables, and the task benchmark's model column (now a code span) and case column (now
  escaped as prose), printed such values unescaped before.
- `npm run bench -- --temperature=` (an empty value, accepted as 0) no longer makes every review fail: the bench
  forwards `--max-tokens`, `--temperature` and the sampling flags as one `--flag=value` argument each,
  which the review's parser does not drop.
- `/oai:review` now says when the conservative count of non-ASCII text shaped an admitted review: when
  the diff-covered changed files went as diff hunks only although a typical count of the non-ASCII
  text would have fitted, and when the reply budget was cut materially further than a typical count
  would have cut it. Both appear as notes in the text report and as `skippedConservativeCount` and
  `conservativeReserveCut` in `--json`, including multi-pass runs. What is sent is unchanged.
- The benchmark drivers (`bench/run.mjs`, `compare.mjs`, `review-sweep.mjs` and the rest) now run
  when invoked through a path that contains a symlink, such as `node /tmp/<checkout>/bench/run.mjs` on
  macOS; all but `task-run.mjs` previously exited 0 having done nothing.

## 0.1.1

### Changed

- The installed plugin is now only its runtime — commands, agent, scripts, manifest and licence —
  instead of the whole repository with its tests and benchmark fixtures (adding the marketplace still
  clones the repository). The plugin lives in `plugins/oai/`; to load a checkout directly, use
  `claude --plugin-dir <checkout>/plugins/oai`.

### Fixed

- The context-size check no longer badly under-counts text in non-Latin scripts and emoji (Chinese,
  Japanese, Korean, …), which could let a prompt through that the server then rejected for exceeding
  its window. Non-ASCII text (accented Latin included) is now counted conservatively — about
  threefold for Chinese prose — so a prompt dense in it may be refused before the window is actually
  full, and the refusal usually notes when that may be the cause; text that is entirely ASCII is
  sized exactly as before.
- The test suite and the `bench/task-run.mjs` and `bench/ttl-challenge.mjs` drivers now work from a
  checkout whose path contains a space, `#` or `%`; `ttl-challenge` previously did nothing when run
  from such a path.

## 0.1.0

### Task delegation

- `/oai:task` sends a request to your own local (or otherwise self-hosted) model and prints its
  answer, with a footer of provider, model, duration and token counts.
- `--background` submits a task asynchronously and returns a job id instead of blocking your
  session — useful for anything slow enough that you'd rather not wait on it.
- `--json` produces a machine-readable answer envelope (content, timing, model, errors) in place of
  the normal text output.
- `--max-seconds` caps how long a single model call is allowed to run.
- Sampling and reasoning behavior is tunable per call: reasoning effort, temperature, top-p, top-k,
  min-p and presence penalty.
- `--template advisor` (and other templates) gives you a ready-made request shape with its own
  answer structure and caveats, instead of hand-writing the same prompt every time.
- A companion subagent can delegate a bounded task on your behalf — it picks the relevant files
  itself, submits the job in the background, and hands you back a short account plus the job id
  rather than dumping the raw reply into your session.

### Diff review

- `/oai:review` has a local model review your working tree, a staged diff, a commit, or a whole
  branch, then checks each finding against the real code before reporting it — a finding that can't
  be reproduced is marked refuted rather than acted on.
- Changed files are sent in full where the context window allows, not just the diff hunks, for a
  more accurate review; the plugin falls back to hunks-only or diff-only automatically when the
  input is too large, and says so.
- `--structured-output` opts into a strict JSON response schema for servers that support it well;
  the default instead asks for the shape in plain language, since a schema-enforcing grammar can
  crash or badly degrade some local servers.
- A review that ends without a visible answer may get up to two bounded follow-up attempts per review
  pass to recover a real answer from its reasoning — clearly labeled as recovered, not a normal
  result. Salvage can add up to 600s per pass beyond `--max-seconds`.
- Findings are read reliably regardless of small formatting differences in the model's reply — a
  JSON list, a differently-named field, a bare array, or a plain-language "no defects found" — rather
  than treating a real answer as unreadable.
- `--cache-buster` / `--cold` force an uncached run, for accurate timing measurements.

### Multi-pass and multi-lens review

- `--passes N` runs several independent review passes and merges the results, showing how many
  passes independently agreed on each finding — a cheap way to separate signal from one-off noise.
- `--lens correctness,security[,edge-cases,...]` runs one focused pass per named lens and merges the
  findings, tagging each one with which lens(es) caught it.

### Background jobs

- Background jobs are queryable from any session or directory, not just the one that submitted
  them: `/oai:status` reports progress, `/oai:result` prints the answer, `/oai:cancel` asks a job to
  stop.
- One job runs at a time; the rest queue automatically, and `/oai:status` names the specific job
  actually blocking yours rather than a generic "something's queued" message.
- `/oai:cancel` is cooperative — the worker confirms it actually stopped, so a crash mid-cancellation
  is reported honestly as a failure rather than shown as a clean cancel.
- `/oai:abandon [--force]` lets you force-terminate a job whose worker can no longer be confirmed
  alive, so a stuck job can't wedge the queue indefinitely.
- A submitted job's request — including the full text of every attached file — is frozen at
  submission time, so editing those files afterwards never changes what the model was actually asked.

### Provider and model selection

- Providers are plain configuration, not code: point the plugin at any server speaking the
  OpenAI-compatible `/v1/chat/completions` API by adding an entry to your config file.
- `/oai:setup` probes every configured provider, reports which are reachable, and shows what models
  each one has loaded.
- When no model is named, the plugin picks whichever model the server reports as already loaded, and
  never guesses between two equally plausible chat models or considers an embedding model a
  candidate.
- The plugin detects and reports when a server answers with a different model than the one you
  requested — a known quirk of some local servers — instead of silently trusting the requested name.

### Context-window handling

- The server's real usable context window is auto-detected (not just its advertised maximum) across
  several common local-serving stacks, and can be overridden per provider in config.
- Oversized input is refused up front whenever the window is known, with both numbers quoted, rather
  than being silently truncated or left for the server to reject.
- Where the window can't be detected, the plugin says so and warns rather than guessing — an
  unknown window is never treated as a generous one.
- A run's machine-readable output records the effective context window, its source, and other
  server configuration actually in effect, so a slow or failed run can be diagnosed after the fact.

### Reliability

- The different ways a local server can fail mid-request — a dropped stream, an empty or malformed
  completion, a transport error, or a refusal disguised as a normal response — are told apart, and
  the ones safe to retry are retried automatically, with the real cause reported rather than a
  generic error.
- A malformed piece of a model's reply (for example, a garbage field on a single finding) no longer
  discards the whole reply — the bad piece is dropped and the rest is kept.
- Sensitive detail — endpoint URLs, credentials, raw server response bodies — is kept out of
  persisted failure records and background-job logs; it appears only in the interactive command's own
  terminal output.

### Benchmarking

- `npm run bench` scores `/oai:review` against a labelled corpus of real historical commits with
  known defects, with options for run count, case selection, diff-only mode, cold-cache timing, and
  sampling parameters.
- An overnight sweep mode reviews many commits unattended (optionally against a different
  repository), writing results continuously so a crash doesn't lose the whole run; an interrupted
  sweep can be turned into a full report afterward.
- Comparing multiple benchmark or sweep runs side by side automatically withholds a ranking, rather
  than producing a misleading one, when the runs aren't genuinely comparable.
- Reports show which model actually answered, whether it visibly reasoned, and which review depth
  and context window were used per case, so results are never silently compared apples-to-oranges.

### Configuration and security

- The provider config file and the background-jobs database are created with restrictive file
  permissions, repaired automatically if ever found loosely permissioned.
- A queued background job is pinned to the exact endpoint and credential it was authorized against
  at submission time, so editing your config afterward can't redirect it to a different server or
  send the wrong credential; ordinary credential rotation still works as expected.
- For a background job, a credential in the query string of a *configured* provider's URL is
  committed to the jobs database as a verifiable hash rather than in plaintext, and re-resolved from
  your config when the job runs. A credential in a URL path, or in an ad-hoc `--base-url` query, is
  stored as given instead — and a path-embedded one is shown back to you on `/oai:status` and in
  interactive error output. Prefer an `apiKeyEnv` entry for any credential.

### Known limitations

- The token-size estimate used to size prompts is tuned for code and diffs, so very dense non-Latin
  text can still overflow a server's context window despite the built-in guard.
- `/oai:setup`'s compatibility check can occasionally disagree with whether `/oai:task` actually
  succeeds against that same provider and model, in cases involving model substitution or fallback
  selection.
