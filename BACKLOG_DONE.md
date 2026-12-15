# BACKLOG — done

Completed (or dropped) items, newest first. Each keeps its stable ID. Items closed before the
tracker moved into the repo are listed by title only; their full record is the GitHub issue of the
same number. Shipped work is also summarised in `CHANGELOG.md`.

- **#51. Find each local model's best settings for /oai:review on the review benchmark** (closed 2026-12-15)

  Opened 2026-12-06 at the owner's request, after #50's first runs. Every local model so far ran with the
  server's defaults (thinking on, default sampling). On Unsloth Studio, gemma-4-12b wrote 5,600-14,300 output
  tokens per review at about 35-40 tok/s, so a case took 3-7 minutes, against a 28 s median for
  qwen3.6-35b-a3b on LM Studio. Memory was not the cause: no swap-outs during the run.

  Settings to vary per model: thinking on or off (`--enable-thinking`), reasoning effort, sampling (each
  model's generation_config versus server defaults), and the window. Each setting is its own arm, and runs
  are compared on readable reviews, bugs found and response time over the same cases. Depends on #50's case
  repo and harness.

  Observed 2026-12-07: lmstudio-community/Qwen3.6-35B-A3B-MLX-4bit on Unsloth Studio failed 8 of its first 25
  cases with `idle-timeout` ("stopped after 1 characters, with no further output for 60s"), mostly the larger
  prompts. The server sends one byte, then stays silent through prefill past the 60 s idle budget, so the
  review never runs. The idle budget per server is a setting to cover here.

  ### Qwen4-35B-A3B GGUF on Unsloth Studio (2026-12-10)

  Scope set by the owner: this model only. Loaded at the 61,696 window with speculative decoding off, the
  vision projector off and one parallel slot (the settings it needs to fit). Unsloth already applies the
  model's own sampling (temperature 1.0, top_p 0.95, top_k 20), so the levers were reasoning effort and a
  thinking budget (`reasoning_budget` on Studio's load request, which caps thinking and then tells the model
  to answer). Sampling defaults saved per model in Studio (`PUT /api/settings/model-sampling-defaults`) fill
  the fields a request leaves unset, and the companion sends none, so they reach the model: with temperature
  2.0 saved, replies turned to gibberish, as they did with 2.0 sent in the request.

  Arms on the 27 real-bug cases (35 bugs). A run that spent its whole reply budget (30,848 tokens) thinking
  gets a salvage follow-up and is unscored; here it counts as finding nothing. Local model, so no API cost.

  | Setting | Bugs found (of 35) | Runs out of reply budget | Response time, median (s) | Reply tokens, median |
  |---|---|---|---|---|
  | low effort | 13, repeat 14 | 1, repeat 0 | 143, repeat 161 | 6.2k |
  | default (high), thinking capped at 24k | 14 | 0 | 325 | 14.0k |
  | default (high) | 11, repeat 12 | 4, repeat 4 | 272, repeat 255 | 11-12k |
  | xhigh, thinking capped at 24k | 11 | 4 | 423 | 17.1k |
  | xhigh | 10 | 11 | 370 | 16.5k |
  | thinking off (`none`) | 4 | 0 | 32 | 0.4k |

  Repeat runs of one setting differ by one bug, so differences of one or two are noise. More thinking found
  no more bugs; its cost was runs that never answered. Best setting: **low effort**, uncapped. On all 43
  cases it found 13 of 34 scored real bugs and 27 of 48 scored keys overall (default: 11 of 30 and 23 of 44),
  with 3 of 43 runs out of reply budget (default: 6) and a 137 s median (default: 263 s). Judging cost about
  $5 for the whole tuning round.

  Low effort is now the server's default for this model: a saved launch override in Studio adds
  `reasoning_effort: "low"` to `--chat-template-kwargs`, and survives a reload. A run sending no effort used
  5.3k reply tokens per review (low 6.2k, high 10.9k) and found 13 of 35.

  Follow-up arms (2026-12-10), the same 27 cases, low effort. MTP is the model's own speculative-decoding
  head: it now fits the 61,696 window (it did not in #50) and is meant to change speed only.

  | Setting | Bugs found (of 35) | Runs out of reply budget | Generation speed (tok/s) | Response time, median / p90 (s) | Reply tokens, median |
  |---|---|---|---|---|---|
  | low, MTP off (no effort sent) | 13 | 0 | 46.4 | 139 / 315 | 5.3k |
  | low, MTP 2 draft tokens | 11 | 1 | 53.1 | 139 / 188 | 6.0k |
  | low, MTP 3 draft tokens | 14 | 0 | 47.2 | 146 / 316 | 7.3k |
  | low, MTP 2, presence penalty 1.5 | 13 | 0 | 50.4 | 124 / 216 | 5.4k |
  | low, MTP 2, temperature 0.6 | 12 | 0 | 56.3 | 156 / 253 | 7.5k |

  None of these moved bugs found beyond the one-or-two noise, so no sampling change is adopted. MTP with 2
  draft tokens (Studio's default) is 14% faster to generate; a third draft token was accepted 11.5% of the
  time (first 73%, second 37%) and lost the gain. The model now loads with MTP on at 2 draft tokens. Four
  split judgments (one capped-xhigh, one presence penalty, two temperature 0.6) await owner rulings; none
  can change these conclusions. Judging the follow-up arms cost about $3.

  Three runs of each effort x MTP setting (2026-12-11), the same 27 cases; averages, with the range in
  brackets. A run out of reply budget is unscored and counts as finding nothing.

  | Setting | Bugs found (of 35) | Runs out of reply budget | Generation speed (tok/s) | Response time, median (s) | Reply tokens, median |
  |---|---|---|---|---|---|
  | low, MTP off | 13.3 (13-14) | 0.3 (0-1) | 46.4 | 148 (139-161) | 5.9k |
  | low, MTP on | 13.3 (11-15) | 0.7 (0-1) | 53.3 | 139 (135-142) | 6.1k |
  | high, MTP off | 11.7 (11-12) | 3.7 (3-4) | 46.1 | 265 (255-272) | 11.2k |
  | high, MTP on | 14.0 (12-15) | 1.7 (1-2) | 55.5 | 230 (227-235) | 11.7k |

  The bug ranges overlap, so no effort or MTP setting finds measurably more bugs. Low with MTP is as
  accurate as any and the fastest, and stays the default. High with MTP took 1.65 times as long as low with
  MTP.

  **Closed 2026-12-15 by the owner: no more tuning.** Qwen4-35B-A3B keeps low effort with MTP at 2 draft
  tokens. The other local models were not tuned. The idle-timeout failure seen on Qwen3.6 MLX moved to #52.
  Results, judgments and run logs are in the review-cases repo (`b4ec431`).

- **#50. Rebuild the review benchmark from real cross-repo cases, local and Claude models side by side** (closed 2026-12-10)
  Opened 2026-12-04 at the owner's request. Base SHA `0709445`; expected diff about +5,000 / −33,000 lines
  (deletion-dominated). Work dir `~/.cache/feature/oai-50-nb9WzB` (grill record `grill.md`, plan, verdicts).

  **Why.** The old corpus (10 cases, this repo only, pre-0.1.0) has three cases that review the fix commit
  rather than the bug, a line-range scorer that credits off-target findings, and results that carry no plugin
  commit, so runs from different code cannot be told apart.

  **Settled decisions** (owner 2026-12-04; grill forks converged with a second and a third reviewer):
  - Cases: diffs Claude's review ladder reviewed across several private repositories and this one, plus
    bug-introducing commits found through later fix commits. Keys tagged by source; the fix-commit stratum is
    the headline. Ladder-sourced items count only on cases whose pre-fix tree passes the reconstruction gate;
    a blind verifier of a different model family confirms every item; dismissed findings become negative keys;
    the owner spot-checks samples.
  - Every model gets identical one-shot input. Claude models run through `claude -p` with every
    customisation off and tools disabled, gated on a constant hidden-input overhead.
  - Cases and results live in a new private repo; harness code stays generic in `bench/`, guarded by an
    allowlist test, in-repo path refusal and a pre-push denylist hook.
  - Two blind judges (Opus 5.5, Sonnet 5.5) must agree; disagreements go to owner rulings.
  - Replace only the old review bench; keep the review-sweep family and task-run; retire ttl-challenge.

  **Rejected:** porting the Codex-era review-bench cases (27 of 33 not diff reviews, most need tools);
  `--bare` (no OAuth); the Messages API (no API credentials here); keeping the old bench alongside.

  **Feasibility results (2026-12-04):**
  - `claude -p` overhead: pass. Differenced overhead 601-602 tokens at about 10, 20k and 80k-token payloads
    (spread 1, limit 20); one-token total input 590 (limit 650); every call one turn, no tool use; 9 of 9
    synthetic review replies parsed with the plugin's parser. The runner re-gates each Claude model before it
    gets runs.
  - Qwen4-35B-A3B: fail, dropped from P7. Splash 1.7.4 refuses the architecture; LM Studio refuses both the MLX
    and the GGUF copy on its resource guardrail on this 36 GB machine. The guardrail was not overridden. The
    weights (about 67 GB) remain in the HF cache for the owner to delete.
  - Reconstruction of pre-review trees from transcripts: fail (1 of 6 features exact, needs 80%), so
    reconstruction is off and keys come from fix commits only; `review-fixed` keys are not mined. The windows
    edit the repos almost wholly through Bash, which cannot be inverted. Capturing the tree at review time
    would work where reconstruction does not.

  **State (2026-12-06).** The harness is built: `bench/review-bench.mjs`, `bench/compare-bench.mjs` and
  `bench/lib/`, with synthetic fixtures, tests and docs. The review ended on the owner's ship-as-is decision
  after six passes, with the remaining scope cut to fixes affecting scores, leaks and crashes (dropped cases
  are listed in the commit message). Committed as e9e2bf3 on local main; not pushed. Next: P5, building the
  private case repo (mining real cases, blind key verification, owner spot-check). Then P7a/P7, whose Claude
  spend needs owner approval.

  **Case sources (owner 2026-12-06).** Strict fix-commit mining across about 1,700 commits gave 6 cases (62 candidates,
  56 rejected as features, policy, config or outside-change fixes). Agreed: loosen the miner (a dominant introducing
  commit at 30% of blamed lines; oversized commits trimmed to the files holding blamed lines) and add `seeded` keys
  (one planted bug in a real commit, counted among all keys, never the headline) to reach about 30 cases. Filed for
  later: have the review ladder save the tree it reviews, so its fixed and dismissed findings become `review-fixed` and
  `review-dismissed` keys; until then the false-findings column has no keys.

  **Results (2026-12-10).** 43 cases from four private repositories and this one: 27 real-bug cases (35
  fix-commit keys, the headline) and 16 seeded. Window 61,696, plugin 85ebe3f, one run per case, judged by
  Opus 5.5 and Sonnet 5.5 with four owner rulings on split judgments. Local models are scored on their own
  scored runs (retried and failed runs are unscored), Claude on all 43.

  | Model | Real bugs found | Response time (median, s) | Cost for 43 cases ($) |
  |---|---|---|---|
  | Claude Sonnet 5.5 | 22 / 35 | 18 | 6.62 |
  | Claude Opus 5.5 | 19 / 35 | 16 | 12.18 |
  | Qwen4-35B-A3B MLX 4-bit (Unsloth Studio) | 14 / 33 | 701 | 0 |
  | Qwen4-35B-A3B GGUF UD-Q4_K_M (Unsloth Studio) | 11 / 30 | 263 | 0 |
  | Claude Haiku 5.5 | 10 / 35 | 14 | 0.36 |
  | Qwen3.8-27B GGUF (Unsloth Studio) | 9 / 28 | 831 | 0 |
  | Inkling-2-Mini GGUF (Unsloth Studio) | 8 / 22 | 926 | 0 |
  | qwen3.6-35b-a3b (LM Studio) | 1 / 35 | 28 | 0 |

  Nine other local models found 0-6. The Claude gate passed for all three models (fixed block 588-612
  tokens). The inertness check (3 cases, 8 repeats plain and with 600 tokens of filler) labels Sonnet
  harness-confounded on one miss in 8 padded runs against a zero repeat spread; Haiku showed the mirror
  image and passed, so the label reflects the rule's zero-spread case rather than an effect. Qwen4 GGUF needs
  speculative decoding, the vision projector and extra parallel slots off to fit the window on this 36 GB
  machine. Total Claude spend about $43 (runs $25, gates about $8, judging about $10). Settings tuning
  continues as #51.

- **#49. Benchmark Splash (Inkling-2-Mini) and document its config** (filed 2026-11-30, owner request)
  Expected diff: ~30 lines (README Splash paragraph + detected-window list, one CHANGELOG bullet), base
  76e3fd5. Work dir: `~/.cache/feature/oai-49-o7pH7C`. Grill (fable+sonnet, 2 rounds, converged):
  Splash/Inkling arm only, all 10 review cases, `--runs 2 --cold --max-seconds 1800`, plus
  `bench/task-run.mjs` x3; capped cases reported as timeouts; 2026-10-05 multi-server results cited as
  non-comparable context only (different model, thinking off, low-power mode). Rejected: a same-session LM
  Studio Qwen3.8-27B control arm (one noisy run cannot beat the bench's spread and confounds model, server
  and thinking) — worth a follow-up only if recall clears the historical 0–2 floor in both runs. Effort:
  the default-effort (`high`) control on `caps` reasoned for 476 s until the first attempt ended as
  `token-reserve-cutoff` (`max_tokens` 32,768); the salvage follow-up (2,048 tokens) answered but was cut
  short, so the run's reason is `token-exhaustion` and it was not graded. The owner then chose "the
  highest effort that scores" (second-opinion's pick, over "the lowest"): `medium` completed on `caps` (0
  of 1 defect found), so the full run is at `--reasoning-effort medium`. `config-origin` (2,226 tokens)
  completed at the default effort (scorer: 1 of 2; by hand 2 of 2: its
  `credential-inherited-across-origin` match describes that defect itself, where the medium runs' matches
  on that anchor line describe a different problem, and its unmatched finding that the base URL's query
  string is dropped is the other symptom of `url-origin-strips-credentials`), so the default-effort
  failure is scoped to the large review; on `config-origin`, the one case graded at both efforts, the
  default found more by hand (medium 1 of 2 per run) and fewer by scorer (medium 2 of 2 per run).
  Preflight: per-request `--enable-thinking false` and `--reasoning-effort none` did not stop thinking
  (reasoning tokens 33 and 44 against 54 at the default, `minimal` 23, on a one-word prompt). After 600 s
  idle Splash frees the weights; the next request's prefill was 3.9 s for 71 tokens against 0.1–0.2 s
  warm. Measurements (Splash 1.7.4, M3 Max 36 GB, `--reasoning-effort medium`, `--cold`, 2 runs per case):
  20 of 20 runs answered and were graded, no retries, no timeouts.

  | Case | Prompt tokens | Prefill (s) | Generation (s, per run) | Generation speed (tok/s) | Known defects found, scorer count (both runs) |
  |---|---|---|---|---|---|
  | caps | 35,303 | 51 | 225–349 | 54.5–54.9 | 0 of 2 |
  | config-origin | 2,227 | 3 | 87 | 71.9–76.5 | 4 of 4 |
  | docs-only (control) | 5,098 | 6 | 28–69 | 70.2–80.8 | — (3 false positives) |
  | hold1-exit-code | 16,888 | 22 | 39–147 | 60.7–64.1 | 0 of 8 |
  | hold2-hostile-coercion | 16,912 | 22 | 62–72 | 62.2–66.2 | 0 of 2 |
  | hold3-docs-only (control) | 92,570 | 168–170 | 137–156 | 58.3–58.8 | — (3 false positives) |
  | hold4-unref-order | 13,521 | 18 | 94–116 | 62.3–62.4 | 0 of 2 |
  | model-info | 48,403 | 73 | 371–469 | 51.4–55.3 | 2 of 4 |
  | scaffold | 56,505 | 88 | 415–480 | 52.3–54.3 | 2 of 6 |
  | structured | 70,043 | 115–116 | 374–503 | 47.8–48.4 | 1 of 6 |

  Recall per run (scorer match counts): 5 of 17 and 4 of 17. By hand, four of those nine matches —
  `credential-inherited-across-origin` in both `config-origin` runs and both `scaffold` runs — quote the
  defect's anchor line but describe a different problem on it (an unknown `--provider` with `--base-url`
  building a profile, not a credential sent to another origin); the other five hold, and none of the
  medium runs' unmatched findings names a further defect. Hand counts are therefore 3 of 17 and 2 of 17
  (`config-origin` 2 of 4, `scaffold` 0 of 6), and the scorer can overcount as well as undercount. The
  historical 0–2 floor is the bench's scorer count over the eight 2026-10-05 records (the vMLX re-run
  excluded), graded over 6 to 17 defects per run. Re-judging its seven matches by hand, one holds
  (`credential-inherited-across-origin` in `2026-10-06T01-22-22-007Z`); the other six describe a different
  problem, so its hand floor is 0–1. Those runs used a different model with thinking off and its own
  sampling settings, so neither count compares like for like; the control-arm follow-up condition above
  reads as met in both runs on scorer counts (5 and 4 against 0–2) and on hand counts (3 and 2 against
  0–1, a floor from its matches alone: its unmatched findings were not searched, so it could only rise).
  It will be decided against the WORTH bar when #49 closes, naming which count it used. Prefill ran at
  about 550–700 tok/s on the large cases. Server-side default (2026-12-01, owner-approved review
  widening): restarted with `--default-reasoning-effort medium`, `/v1/models` reported default `medium`,
  and `caps` with no effort flag completed (35,304 prompt tokens, prefill 51 s, generation 156 s at 56.9
  tok/s, 0 of 1 defect found).

  Task bench (`prototype-lookup`, 3 runs per arm, 2026-11-30 before the restart, server default `high` as
  `/v1/models` reported it): neutral 3 exact; pointed 1 exact, 2 partial; none failed.

  Closed 2026-12-01: shipped in 2affa9c (README Splash section serving on port 18084 with a `splash`
  profile, the detected-window list, the intro naming vMLX and Splash; one CHANGELOG bullet). Review: 13
  passes, dual-approved at full pass 13 (digest 2550155014b1); no finding open, unresolved or deferred.
  Control-arm follow-up, decided against the WORTH bar on hand counts (3 and 2 of 17 against the
  2026-10-05 hand floor of 0–1): the condition reads as met, but it is not filed. No dated instance of a
  wrong decision made for want of a same-session comparison exists, and its absence destroys no
  evidence. Per-pass ledger:
  - pass 1 diff | acceptance-checklist raised 3 fixed B0 T0 D0 deferred 0 dismissed 2 below-bar 0 open 0 (1 merged into F2) | fork-opener raised 4 fixed B0 T0 D2 deferred 0 dismissed 0 below-bar 1 open 0 (F3 widening fixed as D) | opus-adversarial raised 2 fixed B0 T0 D2 | agent-closer raised 5 (refinements to intended fixes; F1 re-dispositioned below-bar) | accepted 5 prev-batch 0 | gaps none
  - pass 2 full | acceptance-checklist raised 0 | acceptance-whole raised 5 fixed B0 T0 D1 dismissed 4 | fork-opener raised 3 fixed D2 dismissed 1 (superseded) | opus-adversarial raised 6 (deduped) fixed D6 | agent-closer raised 8 (refinements) fixed D6 widening 1 | accepted 10 prev-batch 0 | gaps none
  - pass 3 diff | acceptance-checklist raised 0 | fork-opener raised 4 fixed D2 below-bar 1 dismissed 1 (steer) | opus-adversarial raised 1 fixed D1 | agent-closer raised 4 (refinements) | accepted 3 prev-batch 1 (ADV3-1 was introduced by batch 2's "includes one match" sentence) | gaps none
  - pass 4 diff | acceptance-checklist raised 0 | fork-opener raised 3 fixed D1 below-bar 1 dismissed 1 (dup steer) | opus-adversarial raised 1 fixed D1 | agent-closer raised 6 fixed D6 (refinements folded) | accepted 2 prev-batch 0 | gaps none
  - pass 5 diff | acceptance-checklist raised 1 fixed D1 | fork-opener raised 3 fixed D1 dismissed 1 (verification, no defect) open 0 (F5-3 steer recorded for close) | opus-adversarial raised 2 fixed D2 | agent-closer raised 5 fixed D5 | accepted 9 prev-batch 4 (A5-1, ADV5-2, C5-4, F5-1 in batch-4 text) | gaps none
  - pass 6 diff | acceptance-checklist raised 0 | fork-opener raised 3 fixed D2 dismissed 1 (steer, resolved by acceptance) | opus-adversarial raised 1 fixed D1 (merged with F6-1) | agent-closer raised 3 fixed D2 below-bar 1 | accepted 5 prev-batch 3 (F6-1, F6-2, ADV6-1) | gaps none
  - pass 7 diff | acceptance-checklist raised 0 | fork-opener raised 0 | opus-adversarial raised 0 | agent-closer raised 0 | accepted 0 prev-batch 0 | gaps none
  - pass 8 full | acceptance-checklist raised 0 | acceptance-whole raised 3 dismissed 3 | fork-opener raised 0 | opus-adversarial raised 2 fixed D2 | agent-closer raised 8 fixed D5 dismissed 3 (confirmations/observation) | accepted 7 prev-batch 0 | gaps none (s4 partial read closed by retry shard s4r)
  - pass 9 diff | acceptance-checklist raised 0 | fork-opener raised 1 fixed D1 | opus-adversarial raised 0 | agent-closer raised 5 fixed D2 below-bar 2 dismissed 1 (confirmation) | accepted 3 prev-batch 2 (F9-1, C9-2 ambiguity created by batch 8) | gaps none
  - pass 10 diff | acceptance-checklist raised 0 | fork-opener raised 0 | opus-adversarial raised 1 below-bar 1 | agent-closer raised 2 below-bar 1 dismissed 1 (confirmation of F9-1/C9-1) | accepted 0 prev-batch 0 | gaps none
  - pass 11 full | acceptance-checklist raised 1 dismissed 1 | acceptance-whole raised 8 dismissed 7 open→accepted via closer 1 | fork-opener raised 0 | opus-adversarial raised 1 dismissed 1 | agent-closer raised 1 fixed B1 | accepted 1 prev-batch 0 | gaps none
  - pass 12 diff | acceptance-checklist raised 0 | fork-opener raised 2 dismissed 2 (steer recorded; plan prose) | opus-adversarial raised 1 below-bar 1 | agent-closer raised 0 | accepted 0 prev-batch 0 | gaps none
  - pass 13 full | acceptance-checklist raised 1 below-bar 1 | acceptance-whole raised 7 dismissed 7 | fork-opener raised 0 | opus-adversarial raised 0 (5 shards, 26/26 members covered) | agent-closer raised 4 dismissed 4 | accepted 0 prev-batch 0 | gaps none

  Recorded, not filed (none clears the WORTH bar):
  - The control-arm follow-up above.
  - Port 18084 itself was never run live. The README command ran on 8001 with otherwise identical flags.
  - Splash's server-side `--reasoning-effort none` was not tried with the plugin; the README says so.
  - Ten below-bar wording findings: "every request" vs the help's "Chat and Responses requests";
    `SPLASH_*_REASONING_EFFORT` env vars unmentioned; "serves the one model" vs `--served-model-name`;
    "the command's flag"; this entry's unowned "no effort flag"; 2,226 vs 2,227 tokens; table header
    width; a ragged line; the 2026-10-05 floor's unmatched findings unsearched; no structural test
    pinning README example ports.
  - A full review pass's one-hop consumer rule does not pull in the code a docs change's claims
    describe; the pass-13 finders read that code anyway.

- **#48. Residue from #47 onward: collectTarget path and claim gaps, test isolation, structural guards** (filed 2026-11-08)

  The live list is the 2026-11-17 backlog sweep (issue comment 6941016378). It judged every open item
  against four keep criteria: a recorded incident; wrong model input with no warning, reproduced in an
  ordinary workflow; a recurring class with two or more fixed occurrences and no structural test; or an
  outstanding verification obligation. The sweep's numbering is used below. Each item's full text and
  measurements are in the comment that filed it.

  Done or parked from the original filing:
  - Original entry 2 (`git show` of an NFD path) was fixed in eafb174 and 5b27ceb.
  - Original entry 3 (bench listing without `-z`) was fixed in eafb174, with a structural test.
  - Original entry 6's "Nothing to review ignores `unreadable`" half was fixed in eafb174.
  - The sweep covered 72 IDs: 8 live (below), 7 merged into another item, 54 parked, 3 removed as process
    notes, plus 2 refuted sub-claims. The parked, refuted and removed entries, among them original entry 1
    (NFD alias sent twice), entry 6's Linux non-UTF-8 half and entry 7 (newline in the FILE header), are in
    `BACKLOG_PARKED.md` with their evidence.
  - Items 26, 36, 37, 53 and 85-88 were parked by the 2026-11-28 sweep (no real occurrence), in
    `BACKLOG_PARKED.md`.
  - Item 73 (the pending live check) was closed on 2026-11-28 by a live run; see `BACKLOG_DONE.md`.

  Closed 2026-11-28 by the owner: item 73 is done (above) and item 83 is parked, so nothing is live.

- **#48 sweep item 73. The live LM Studio check was pending for 13 commits** (2026-11-28): closed by a
  live run at 6338f73, which contains all 13. `/oai:task --file plugins/oai/scripts/lib/errors.mjs` via
  `check-load.mjs`: `LOADED: oai:task from oai@inline`; LM Studio JIT-loaded `qwen/qwen3.8-27b`; the answer
  named `ERROR_BODY_CHARS` (400) and `UserError`, matching the file's two exports; footer `23.1s | prefill
  15.4s | tokens: 319 in / 138 out`. The window was reported unknown because nothing was loaded when
  the probe ran. #48 stays open.
  Original entry:
    - **73. The live LM Studio check is pending** for 3e59bf7, e7a14ae, 94ee785, 042ac83, 83c109c, 8c19e34, 1c6a5e3, 15459ff, 87e1258, 04dd5d1, c40ae10, 915babf and 85dc920.

- **#33. Job-test and runtime-comment residue: stale claims, narration, unexercised races** (filed 2026-10-08)

  Residue from #25 (740c2f7), extended by later runs. Done: entry 2 (history comments, 2bc2cdb and
  02c4112's `run-buckets.mjs` sweep), entry 4 (1c6a5e3; its G1-G3 parked), entry 5 (fb554ce), entry 6 (15459ff), entry 7 (87e1258), entry 8 (04dd5d1), entry 9 (c40ae10), entry 10 (915babf) and entry 11 (85dc920). Entries 1 and 3 and review residuals R5 and
  R7-R10 were dropped on 2026-11-14, and entry 12 parked on 2026-11-28; all are in `BACKLOG_PARKED.md`. Entries below keep their numbers and
  are as recorded on 2026-11-15 (issue comment 6896151922), not re-verified since unless marked.

  Closed 2026-11-28 by the backlog sweep: entries 2 and 4-11 are done (above), entries 1, 3, 12-14 and
  R5, R7-R10 are in `BACKLOG_PARKED.md`.

- **#33 entry 11. `/oai:abandon`'s pending-cancel reply joined two sentences** (2026-11-28): 85dc920. #33 stays open.
  - What was wrong (lines at base 6c3dbd1): `report()` in `plugins/oai/scripts/lib/cmd-abandon.mjs:146-153` appended the shared tail " and it may still have a model request in flight. If another job starts, …" to both arms of the cancel ternary, and the pending-cancel arm already ended in a full stop, so a running row abandoned with a cancellation pending printed "…at its next check-in and exit. and it may still have a model request in flight." (reproduced 2026-11-27). No test pinned that arm's text: `tests/abandon-cli.test.js:38` matched the tail alone, and the arms the tests drove were checked by fragments.
  - The fix: each cancel arm carries its own complete in-flight sentence; only the overlap sentence is shared; the never-asked arm prints byte-identical text, and the forced-malformed arm and the stale-beat caveat are unchanged. `tests/abandon-recovery.test.js` pins every running-row arm a test drives by its whole printed line (pending + stale, never-asked + stale, never-asked + forced fresh beat, forced-malformed literal), after a `/\. and /` guard. The comment above the expression no longer says "Two mutually exclusive arms." over three outcomes, and is reflowed. `git diff --stat 6c3dbd1 85dc920`: 2 files, 16 insertions, 9 deletions.
  - Proof: red first at HEAD's code — the pending test fails on the guard ("no sentence runs into a lowercase continuation"). Mutants M1-M10, each landed by `mutation-landed.py`, run, restored `diff`-clean: M1 (HEAD's text), M2 (cancel predicate negated), M3/M5/M6 (text or caveat leaking into the malformed arm), M4 (pending in-flight sentence dropped), M7/M8 (a forced fresh row misrouted to the malformed or pending arm → "the sleep caveat rides on a STALE beat, not on --force"), M9 (pending middle clause → "a pending cancellation is reported as still standing, and bounded"), M10 (malformed clause → "a forced malformed row claims no knowledge the record denies"); each killed. The post-approval reflow is comment-only: same-code.cjs (TypeScript 5.6.3) SAME, planted-literal control rc 1. npm test 2103/2103; plugin load and stub round trip LOADED; the real companion on a stale running row with a pending cancel printed "…at its next check-in and exit. It may still have a model request in flight. If another job starts, the two will overlap on this machine's memory. A beat also looks stale after the machine slept, and the worker may simply resume."
  - Grill: no product fork (correct-vs-broken). Plan dual-approved in 1 episode over 4 rounds (round 1 challenger approved f7e549d17aef, the signer dissented on one `precision` bullet — the `/\. and /` guard placed where it never fired — answered with the guard moved first and a measured red run at HEAD; round 2 blind plus signer approved ca85ac788170; amended after review pass 1 and re-gated at 33dd5dc43c4b, round 3 threaded plus signer; amended after review pass 3 and re-gated at 847070bc4966, round 4 blind plus signer; receipts `plans/33e11.approved/`). Independent sketch (fable): whole-sentence arms, the default-arm and malformed-exclusion pins, red-first and the skip-count check adopted; "Until then…" wording and a run-on pending arm not taken; none grilled; completed. /simplify: no change.
  - Size: estimated 12 lines (corrected to 15 in batch 2 and 18 in batch 3). Final 25 (16+, 9-), plus the tracker. The scope review did not fire at its checkpoints (threshold 24 at the first, 36 after batch 3); the post-approval reflow is not a checkpoint.
  - Per-pass ledger:
    - `pass 1 diff | acceptance-checklist raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fork-opener raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | opus-adversarial raised 1 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 1 open 0 | fable-adversarial raised 1 fixed B0 T1 D0 deferred 0 dismissed 0 below-bar 0 open 0 | agent-closer raised 2 fixed B0 T1 D0 deferred 0 dismissed 0 below-bar 1 open 0 | accepted 2 prev-batch 0 | gaps none`
    - `pass 2 diff | acceptance-checklist raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fork-opener raised 1 fixed B0 T0 D1 deferred 0 dismissed 0 below-bar 0 open 0 | opus-adversarial raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fable-adversarial raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 1 open 0 | agent-closer raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | accepted 1 prev-batch 0 | gaps none`
    - `pass 3 full | acceptance-checklist raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | acceptance-whole raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fork-opener raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | opus-adversarial raised 1 fixed B0 T1 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fable-adversarial raised 2 fixed B0 T1 D0 deferred 0 dismissed 0 below-bar 1 open 0 | agent-closer raised 1 fixed B0 T1 D0 deferred 0 dismissed 0 below-bar 0 open 0 | accepted 3 prev-batch 0 | gaps none`
    - `pass 4 diff | acceptance-checklist raised 1 fixed B0 T0 D0 deferred 0 dismissed 1 below-bar 0 open 0 | fork-opener raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | opus-adversarial raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fable-adversarial raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | agent-closer raised 2 fixed B0 T0 D0 deferred 0 dismissed 2 below-bar 0 open 0 | accepted 0 prev-batch 0 | gaps none`
    - `pass 5 full | acceptance-checklist raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | acceptance-whole raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fork-opener raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | opus-adversarial raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fable-adversarial raised 1 fixed B0 T0 D0 deferred 0 dismissed 1 below-bar 0 open 0 | agent-closer raised 1 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 1 | accepted 1 prev-batch 1 | gaps none`
  - Dual approval at pass 5, a full pass owed by pass 4's convergence (30 files, 4 shards, every member read in full by both finders; no retry round), at digest 39480a901c78 (challenger, then verdict-signer on a snapshot). Batch 2 (the record's size) was wholly exempt and opened no pass. Exempt post-approval batch: G3, the comment reflow at `cmd-abandon.mjs:134-137` (same words, four lines), proved comment-only. Repeated region: the reply's test pins (passes 1 and 3), every accepted finding there fixed; no REVERT warranted.
  - Below-bar (untested, shipped as such): no test drives a pending cancel with a forced fresh beat, nor the forced no-beat ground (both print the same string as the pinned stale and fresh arms; nothing in the cancel ternary reads `reason`); no test drives a forced-malformed row with `cancel_requested_at` set, whose reply says nothing about the pending cancel (true text; the arm is unchanged from 6c3dbd1).
  - Deferred / filed: none. Widening: the deleted comment sentence was at HEAD; covered by the owner's standing "Same-class fixes allowed" (2026-11-27). No residue: nothing open at approval, unresolved or deferred; no toolchain defect.
  - Recorded, not filed: the three untested combinations above (no dated instance, and no mechanism by which their absence hides evidence: each prints correct text today and any edit to it lands in the whole-line-pinned strings).
  - Trial (fable-adversarial): unique behaviour fixes are fable 0, opus 0, and shadow 0 of fable's 0 (every accepted fix was a test or text fix). Units from 6c3dbd1 to 85dc920 (usage-audit, session 14743d4e): fable 3,548,506; opus 1,861,172; shadow 732,435; advisor 0. Models as pinned; session effort as set. Shadow ran on every pass (one per shard on passes 3 and 5; 0 findings taken). No passes excluded.
  - Live LM Studio check pending (no server); added to #48 item 73.
- **#33 entry 10. The spawn-failure positive control's message overstated what it voids** (2026-11-28): 915babf. #33 stays open.
  - What was wrong (lines at base 9d11802): the POSITIVE CONTROL's assertion message at `tests/job-spawn-failure.test.js:130` read "if the verdict ever reads "acquired", the test above proves nothing", while that test's own comment (`:116-119`) says the test at `:94` fails on its own when terminalization is removed. Re-verified 2026-11-28 in a scratch copy: with `task-submit.mjs:201`'s `terminalizeSpawnFailure` call removed, the `:94` test fails at its `failed` assertion (`:104`) and the control stays green. Same class in the same file: the comment at `:214` said "the test above" for its own test's `:207-208` assertions.
  - The fix: the `:130` message now says the successor assertion in the test above proves nothing (the `:111` `acquired` assertion, which is all the control backs, per `:120-127`); the `:214` comment says "the assertions above". `git diff --stat 9d11802 -- tests/job-spawn-failure.test.js`: 1 file, 2 insertions, 2 deletions.
  - Proof: baseline 5 pass, 0 skipped. Control made to fire in a scratch copy (`:129`'s row set to `state: 'failed'`): only the control fails, printing the new message; the `:94` test still passes. Review finders' scratch mutations: making `queuedRole` stop blocking on `starting` fails only the control; an abandoning stamp-fault catch passes `:207-208` and fails at `:217`. npm test 2103/2103; plugin load and stub round trip LOADED. Mutation skipped: no key predicate (a message and a comment).
  - Grill: no product fork (correct-vs-broken). Plan dual-approved in 1 episode over 2 rounds (3b4343fe54ef: round 1 challenger approved ea068328a0b8, the signer dissented on two `precision` bullets — unscoped diff checks and a `git archive` that could not carry the edit — answered with path-scoped commands and a copy-and-grep step; round 2 blind challenger plus signer approved; receipts `plans/33e10.approved/`). Independent sketch (fable): its proof steps (skip count, make the control fire) and the `:214` site adopted; its longer `:130` wording and "skip /feature" not taken; none grilled; completed. /simplify: four angles, no change.
  - Size: estimated 4 lines (first recorded as 2, before the plan added `:214`; corrected in batch 1). Final 4 in the test file (2+, 2-), plus the tracker. The scope review did not fire at its checkpoints, before review and after batch 1 (threshold 8).
  - Per-pass ledger:
    - `pass 1 diff | acceptance-checklist raised 1 fixed B0 T0 D1 deferred 0 dismissed 0 below-bar 0 open 0 | fork-opener raised 1 fixed B0 T0 D1 deferred 0 dismissed 0 below-bar 0 open 0 | opus-adversarial raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fable-adversarial raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | agent-closer raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | accepted 1 prev-batch 0 | gaps none`
    - `pass 2 full | acceptance-checklist raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | acceptance-whole raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fork-opener raised 1 fixed B0 T0 D0 deferred 0 dismissed 1 below-bar 0 open 0 | opus-adversarial raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fable-adversarial raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | agent-closer raised 3 fixed B0 T0 D0 deferred 0 dismissed 3 below-bar 0 open 0 | accepted 0 prev-batch 0 | gaps none`
  - Dual approval at pass 2, the guaranteed first full pass (24 files, 3 shards, every member read in full; no retry round), at digest 9ab79ecb0365 (challenger, then verdict-signer on a snapshot). Batch 1 (the in-progress record's size, F1 — raised by both the checklist scout and the fork-opener, deduplicated) was wholly exempt and opened no pass. No exempt post-approval batch. No repeated region.
  - Below-bar: none. Dismissed (no defect in the reviewed files; each folded into this close): the plan's "about 45" `test above` hits (measured: `command grep -rn "test above" tests/ | wc -l` gives 42 at 9d11802, 41 after this change); the close must name the tree for that count, leave the open tracker, and carry the measured stat.
  - Deferred / filed: none. No residue: nothing open at approval, unresolved or deferred; nothing narrowed; no toolchain defect.
  - Recorded, not filed: the "the test above names the wrong test" class was checked by the plan-gate signer's read of the in-test `test above` uses (41 remaining, each naming the previous test correctly), not by a guard.
  - Trial (fable-adversarial): unique behaviour fixes are fable 0, opus 0, and shadow 0 of fable's 0 (no finding was accepted from either finder). Units from 9d11802 to 915babf (usage-audit, session 14743d4e): fable 944,170; opus 527,062; shadow 108,136; advisor 0. Models as pinned; session effort as set. Shadow ran on pass 1 and all 3 pass-2 shards (approve, 0 findings each). No passes excluded.
  - Live LM Studio check pending (no server); added to #48 item 73.
- **#33 entry 9. "Split from" and size-split history headers in 28 test files** (2026-11-28): c40ae10. #33 stays open.
  - What was wrong (base 4077ac8): 17 test files opened with "Split from …" headers, and 11 more under `tests/` carried the same class (moved out, carved out, outgrew, ceiling, used to live), telling how a file came to exist instead of what it owns. Several kept claims inside those blocks were also false: `helpers.mjs` `scriptOf`'s three-probe list (`model-info.mjs` probes four endpoints before any chat), `failure-shape.test.js`'s "the two decisions", `review-sweep-outcome.test.js:1` "the classifier, on its own" (the file runs `runSweep` tests).
  - The fix: comment-only. Each header block rewritten as a present-tense ownership seam, each seam checked against the files it names (two scouts), then the review's fixes (A1-A12). `BACKLOG_PARKED.md`'s R8 cite follows its line (`:281` → `:280`).
  - Proof: same-code.cjs (TypeScript 5.6.3) SAME for all 28 files (positive control: a planted `assert.equal` → `assert.notEqual`, proved landed, rc 1). Comment-only line filter over `git diff -U0 4077ac8 -- tests/` empty. The universe check returns exactly the 17 planned kept entries (base 76). `command grep -l 'Split from' tests/*.js tests/*.mjs` returns nothing (base 17). npm test 2103/2103 after the final batch; plugin load and stub round trip LOADED. Mutation skipped: no key predicate.
  - Grill: one fork, the sweep's scope. Round 1 cold: orchestrator, fable and sonnet all C (all of `tests/`; `plugins/oai/scripts/lib` and `bench/lib` to #33 entry 13); round 2 added fixes, no pick changed. Plan dual-approved in 1 episode over 5 rounds (15a763166eb0 at round 4; amended to the shipped wording after review pass 1 and re-gated at 70c7417d1d28, round 5 blind plus signer; receipts `plans/33e9.approved/`). Independent sketch (fable): widened universe terms and per-hit classification adopted; seam verification and same-code control adopted as already planned; a size-ratchet guard not taken (none exists); none grilled; completed. /simplify: wording on sites 3, 4, 6, 11, 15 and 23, carried into the plan.
  - Size: estimated 170 lines. 244 at review pass 1; final 268 in `tests/` (123+, 145-), plus 2 in `BACKLOG_PARKED.md` and the tracker. The scope review did not fire at its checkpoints, before review and after batch 1 (threshold 340); the post-approval batch is not a checkpoint.
  - Per-pass ledger:
    - `pass 1 diff | acceptance-checklist raised 1 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 1 open 0 | fork-opener raised 3 fixed B0 T0 D2 deferred 0 dismissed 1 below-bar 0 open 0 | opus-adversarial raised 3 fixed B0 T0 D2 deferred 0 dismissed 0 below-bar 1 open 0 | fable-adversarial raised 2 fixed B0 T0 D1 deferred 0 dismissed 1 below-bar 0 open 0 | agent-closer raised 2 fixed B0 T0 D1 deferred 0 dismissed 0 below-bar 1 open 0 | accepted 4 prev-batch 0 | gaps none`
    - `pass 2 full | acceptance-checklist raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | acceptance-whole raised 2 fixed B0 T0 D2 deferred 0 dismissed 0 below-bar 0 open 0 | fork-opener raised 2 fixed B0 T0 D1 deferred 0 dismissed 1 below-bar 0 open 0 | opus-adversarial raised 6 fixed B0 T0 D5 deferred 1 dismissed 0 below-bar 0 open 0 | fable-adversarial raised 9 fixed B0 T0 D7 deferred 1 dismissed 1 below-bar 0 open 0 | agent-closer raised 6 fixed B0 T0 D6 deferred 0 dismissed 0 below-bar 0 open 0 | accepted 12 prev-batch 0 | gaps none`
  - Dual approval at pass 2, the guaranteed first full pass, at digest a6e8d1639143 (challenger, then verdict-signer on a snapshot). Batch 1 (F1, F3, F5, F7) was wholly exempt and opened no pass. The exempt post-approval batch applied A1-A12, test-green, same-code SAME on 28, filter empty, universe 17, `Split from` 0, and a self-check scout found all twelve present and true. Pass 2 needed a retry round (r1, r2) for the two `bench/cases/hold3-docs-only` fixtures. Repeated regions: the `review-sweep-outcome.test.js` and `failure-shape.test.js` headers (pass 1 F5 and F1, pass 2 A9, A12 and A5); REVERT not taken.
  - Below-bar: pass 1's abandon-cli sibling list (B1) and `review-sweep-outcome.test.js:1` (re-rated and fixed as A12); pass 2 shadow's job-launch-outcome/job-spawn-failure seam axes (B2) and attempt-server-responded's "real minting sites" (B3). Dismissed: failure-shape naming `retry.test.js` twice (resolved by A5); the shadow's "nonexistent" `job-busy-helper.test.js`, `busy-site-count.test.js` and `ttl-verdict.test.js` (all exist); shadow B4, `runtime-capability.test.js:9-11` "would only share a size budget", is false (no size budget exists) and goes to entry 13.
  - Deferred / filed → #33 entry 13: the same class in `plugins/oai/scripts/lib` and `bench/lib`; `tests/delegate-template.test.js:83-87` (D1); `tests/runtime-capability.test.js:9-11` (B4).
  - Recorded, not filed: `failure-shape.test.js:228-232`; `attempt-response-sites.test.js:40-44`, `:115-119`; `retry.test.js:24-29` (history docstring and a stale three-probe list); `review-sweep.test.js:6-7` and `bench/lib/sweep-outcome.mjs:6` ("starved for tokens"); `review-sweep-outcome.test.js:123` test title; `abandon.test.js:1-6`; `ttl-e2e-harness.mjs:11-19`; `bench-reason-notes.test.js:112`, `sweep-args.test.js:29-30`, `candidate-selection.test.js:17`, `transport-classification.test.js:19` and `:294`; this file's entry-8 cites to `job-launch-outcome.test.js`, now off by one (closed records). Toolchain: none.
  - Trial (fable-adversarial): unique behaviour fixes are fable 0, opus 0, and shadow 0 of fable's 0, since every fix was descriptive. Units from 4077ac8 to c40ae10 (usage-audit, session 14743d4e): fable 5,232,791; opus 3,246,014; shadow 1,230,812; advisor 0. Models as pinned; session effort as set. Shadow ran on pass 1 (approve, 0 findings) and all 5 pass-2 shards. No passes excluded.
  - Live LM Studio check pending (no server); added to #48 item 73.
- **#33 entry 8. False and stale claims in five job test files outside entry 6's twelve** (2026-11-28): 04dd5d1. #33 stays open.
  - What was wrong (lines at base dda5149): `tests/job-busy.test.js:73` "the three tests above" and `:91-92` "`completed_at = ?` appears in no other statement" (it also matches `abandonUnstarted`); `tests/job-busy-diagnosis.test.js:27-31` and `:87-90` narration; `tests/job-launch-outcome.test.js:110`, `:160-162` and `:242-248`, the last grounding `writeSync` in "the credential-notice design"; `tests/job-auth.test.js:106-109` and `:116-121` and `tests/credential-notice.test.js:230`, which said a bare `--base-url` job fails with `Unknown provider "custom"` (the worker reports `credential-unavailable`, and a configured provider at the job's exact endpoint passes).
  - The fix: comment-only, plus one test title and two assertion messages, across the five files (28 plan sites, then the review's same-class sentences). Among them: the leak cases pin the end-to-end property but not `resolveCredential`'s catch, because `loadConfig` and `normalizeBaseUrl` already throw static messages; the notice prints before `prepareTask`; the keyed/keyless ad hoc split; what each positive control actually adds; the busy timeout is raised for callers outside `withBusyRetry`. `BACKLOG_PARKED.md`'s R8 cite follows its line (`:284` → `:281`). `job-launch-outcome.test.js:4-7` left to #33 entry 9.
  - Proof: same-code.cjs (TypeScript 5.6.3) SAME for all five files, `job-auth.test.js` with its three rename pairs (positive control: without the pairs, rc 1). Comment-only line filter prints exactly the title and the two message lines. Plan sweep grep returns only `job-launch-outcome.test.js:4` (entry 9's); at base it hits every file (1, 5, 8, 19, 1). npm test 2103/2103 after the final batch; plugin load and stub round trip LOADED. Mutation skipped: no key predicate.
  - Grill: no product fork (correct-vs-broken). Plan dual-approved in 1 episode over 6 rounds (f706c4c59b0f; receipts `plans/33e8.approved/`). Independent sketch (fable): divergences adopted for sites 4, 4a, 5 and 2; two rejected (the "regression" wording at credential-notice.test.js:80-82/:253; a line-filter-only proof); one kept against it (site 9); none grilled; completed. /simplify: 7 wording fixes applied; altitude, reuse and one simplification skipped because they dropped plan-kept propositions.
  - Size: estimated 125 lines. About 193 at review; final 290 in the six files (151+, 139-), plus the tracker. The full pass's finders read whole files and flagged unchanged same-class sentences, and the post-approval batch fixed them. The scope review did not fire at its checkpoints (before review and after batch 1, both under the 250 threshold); the post-approval batch is not a checkpoint.
  - Per-pass ledger:
    - `pass 1 diff | acceptance-checklist raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fork-opener raised 6 fixed B0 T0 D5 deferred 0 dismissed 0 below-bar 0 open 0 | opus-adversarial raised 1 fixed B0 T0 D1 deferred 0 dismissed 0 below-bar 0 open 0 | fable-adversarial raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | agent-closer raised 5 fixed B0 T0 D3 deferred 0 dismissed 2 below-bar 0 open 0 | accepted 7 prev-batch 0 | gaps none`
    - `pass 2 full | acceptance-checklist raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | acceptance-whole raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fork-opener raised 3 fixed B0 T0 D2 deferred 0 dismissed 0 below-bar 0 open 0 | opus-adversarial raised 9 fixed B0 T0 D9 deferred 0 dismissed 0 below-bar 0 open 0 | fable-adversarial raised 10 fixed B0 T0 D10 deferred 0 dismissed 0 below-bar 0 open 0 | agent-closer raised 4 fixed B0 T0 D4 deferred 0 dismissed 0 below-bar 0 open 0 | accepted 19 prev-batch 0 | gaps none`
  - Dual approval at pass 2, the guaranteed first full pass, at digest 85b0712de8d0 (challenger, then verdict-signer on a snapshot). Batch 1 was wholly exempt and opened no pass. The exempt post-approval batch applied every pass-2 fix ((a)-(l), (n), P2-A1), test-green, same-code SAME, with a self-check repeated after two reflow survivors. Repeated region: job-auth.test.js comments (pass 1 F1-F4, pass 2 (a)-(f)); REVERT not taken, as no behaviour changed.
  - Below-bar: none. Dismissed: shadow s2's "the core-leak test asserts notice text" (it makes no assertion on the notice); pass 1's agent-closer points on an unchosen credential and on F2/F7 being unverifiable (both checked against the code).
  - Deferred / filed: `job-auth.mjs:157-160`, `job-store.mjs:377-380`, and narration in `job-busy-heartbeat.test.js` and `retention.test.js` → #33 entry 13; no test discriminates `resolveCredential`'s no-forward catch → #33 entry 14 (new).
  - Recorded, not filed: `job-busy-open.test.js:60` (raised as narration; it states a current property).
  - Trial (fable-adversarial): unique behaviour fixes are fable 0, opus 0, and shadow 0 of fable's 0, since every fix was descriptive. Units from dda5149 to 04dd5d1 (usage-audit, session 14743d4e): fable 2,760,824; opus 1,628,175; shadow 537,261; advisor 0. Models as pinned; session effort as set. Shadow ran on 6 of 7 pass-2 shards (s7 refused by the 20-agent concurrency limit). No passes excluded.
  - Live LM Studio check pending (no server); added to #48 item 73.
- **#33 entry 7. Narration and stale claims in the job worker, submit and auth runtime files** (2026-11-28): 87e1258. #33 stays open.
  - What was wrong (lines at base 0ae7b67): `cmd-task-worker.mjs` :170 "the row now outlives the sweep", :189 a pointer to a discussion "above" that sits below, :214 "exactly one terminal verdict" (at most one), :241-262 change narration, :273-274 "bounded well under STALE_BEAT_MS"; `task-submit.mjs` :42-47, :124-132, :149, :193, :267-280 narration; `job-auth.mjs:52-54` "fail every ad hoc job carrying any query string at all", which holds unless the provider the ad hoc profile is named for (`custom`, or the `--provider` name) is configured at exactly the job's endpoint.
  - The fix: comment-only, every narration or false sentence in the three files (31 plan sites: 29 from a whole-file scout inventory, one from the independent sketch, one from the plan challenge), then the review's same-class sentences — among them the salvaged answer's durability (kept indefinitely only on an operator-abandoned row; a thrown write's row is pruned and its log unlinked), the silence bound measured against the recorded beat and what a stale beat or `--force` abandon allows, the frozen-query claim on the commitment path, the worker log's contents, and the ad hoc / named-override refusal.
  - Proof: same-code.cjs (TypeScript 5.6.3) SAME for `cmd-task-worker.mjs` and `job-auth.mjs`; for `task-submit.mjs` RUNTIME and TYPES identical and the DIRECTIVES layer fails closed on the word "exported" in a JSDoc, SAME once that word is normalised in both copies (positive control `randomBytes(16)`→`17` DIFFERENT (RUNTIME)). Comment-only line filter empty for two files and exactly `querySalt`'s three moved lines for `job-auth.mjs`. npm test 2103/2103; plugin load and stub round trip LOADED. Mutation skipped: no key predicate.
  - Grill: no product fork (correct-vs-broken). Plan dual-approved in 1 episode over 6 rounds (ddbc99f73082 at round 5, re-gated after review pass 1 at d42e8f4dc2de; receipts `plans/33e7.approved/`). Independent sketch (fable): 6 divergences raised, 3 adopted, 2 rejected, 1 noted, none grilled; completed. /simplify: reflows and the salt one-liner adopted; four edits reverted before review because they dropped text the plan keeps.
  - Size: estimated 180 lines. Final 332 lines in the three files (172+, 160-), plus the tracker. The scope review did not fire at its checkpoints, before review and after batch 1 (threshold 360).
  - Per-pass ledger:
    - `pass 1 diff | acceptance-checklist raised 1 fixed B0 T0 D1 deferred 0 dismissed 0 below-bar 0 open 0 | fork-opener raised 3 fixed B0 T0 D2 deferred 1 dismissed 0 below-bar 0 open 0 | opus-adversarial raised 4 fixed B0 T0 D4 deferred 0 dismissed 0 below-bar 0 open 0 | fable-adversarial raised 4 fixed B0 T0 D3 deferred 0 dismissed 1 below-bar 0 open 0 | agent-closer raised 6 fixed B0 T0 D6 deferred 0 dismissed 0 below-bar 0 open 0 | accepted 14 prev-batch 0 | gaps none`
    - `pass 2 full | acceptance-checklist raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | acceptance-whole raised 5 fixed B0 T0 D2 deferred 1 dismissed 2 below-bar 0 open 0 | fork-opener raised 3 fixed B0 T0 D3 deferred 0 dismissed 0 below-bar 0 open 0 | opus-adversarial raised 6 fixed B0 T0 D5 deferred 1 dismissed 0 below-bar 0 open 0 | fable-adversarial raised 6 fixed B0 T0 D5 deferred 1 dismissed 0 below-bar 0 open 0 | agent-closer raised 6 fixed B0 T0 D5 deferred 1 dismissed 0 below-bar 0 open 0 | accepted 23 prev-batch 2 | gaps none`
  - Dual approval at pass 2, the guaranteed first full pass, at digest 273172d8af2b (challenger, then verdict-signer on a snapshot). Batch 1 was wholly exempt and opened no pass. The exempt post-approval batch applied every pass-2 fix (A1-A3, A7, B1-B15): comments in the three files and this entry's own tracker text, test-green, same-code SAME against the pass-2 copy. Repeated regions across passes: the finally/silence comment and the job-auth `custom`/`adHoc` paragraph; REVERT was not taken.
  - Below-bar: none at approval (pass 2's two below-bar entries were reclassified accepted, non-blocking, since every adequate fix was exempt). Dismissed: the sweep "never targets it" sentence (true of the row prune; the orphan-sweep caveat lives in `job-retention.mjs`); the WAL/SHM sidecar note; the "(none exists)" repo-gate wording (reworded anyway).
  - Deferred / filed: the stale `Unknown provider "custom"` test comments → #33 entry 8; `job-reconcile.mjs` cancel-unconfirmed hint, `job-store.mjs:96`, `config.mjs:361-363`/`:383-385` and `job-heartbeat.mjs:110-116` narration → #33 entry 13.
  - Recorded, not filed: none beyond the above.
  - Trial (fable-adversarial): unique behaviour fixes are fable 0, opus 0, and shadow 0 of fable's 0, since every fix was descriptive. Units from 0ae7b67 to 87e1258 (usage-audit, session 14743d4e): fable 3,463,888; opus 1,637,054; shadow 673,247; advisor 0. Models as pinned; session effort as set. Shadow ran on 6 of 7 pass-2 shards (bench-h3-before not launched: the 20-agent concurrency limit). No passes excluded.
  - Live LM Studio check pending (no server); added to #48 item 73.
- **#33 entry 6. False or stale claims in the job test files fb554ce edited** (2026-11-28): 15459ff. #33 stays open.
  - What was wrong: comment sites in `liveness-unreadable-pid`, `abandon-recovery`, `queue-reconcile`, `status-blocker-render`, `job-busy-placement` and `blocker-helpers`, plus the same-class `abandon-transaction` `ago()` note. Each misstated the liveness verdict, retention rule, busy-retry site or helper output it described.
  - The fix: each sentence was rewritten to what the code does, checked against the cited production line. The review then found more same-class sentences in those files, fixed under the owner's "Same-class fixes allowed": the queue-reconcile exception paragraph, now scoped to the queue and reconciliation; abandon-recovery's no-readback note, which now names `openStore` and `openJobs`; abandon-transaction's expired-cap note and twin pointer, plus a "ten minutes" that was nine; a title clause nothing asserted; and two unqualified "every caller" claims. No predicate or fixture changed. The only non-comment edits are test titles and assertion messages: the queue-reconcile never-registered title and message, the job-busy-placement message, a queue-reconcile title clause, and two messages.
  - Grill: no product fork, since each change is correct-vs-broken. Plan dual-approved in 1 episode, 2 rounds (3836b0d7bafd; receipts `plans/33e6.approved/`). Independent sketch (fable): 6 divergences raised, 2 adopted, 4 kept as planned, 0 grilled; it completed.
  - Size: estimated 70 lines. Final 131 test lines (71+, 60-) in seven test files, plus the tracker. The scope review did not fire at its checkpoints, before review and after batch 1. The exempt post-approval batch took the total to 142 with the 11-line in-progress record.
  - Per-pass ledger:
    - `pass 1 diff | acceptance-checklist raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fork-opener raised 5 fixed B0 T0 D2 deferred 0 dismissed 1 below-bar 1 open 0 | opus-adversarial raised 2 fixed B0 T0 D2 deferred 0 dismissed 0 below-bar 0 open 0 | fable-adversarial raised 2 fixed B0 T0 D2 deferred 0 dismissed 0 below-bar 0 open 0 | agent-closer raised 4 fixed B0 T0 D3 deferred 0 dismissed 0 below-bar 0 open 0 | accepted 6 prev-batch 0 | gaps none`
    - `pass 2 full | acceptance-checklist raised 2 fixed B0 T0 D1 deferred 0 dismissed 0 below-bar 1 open 0 | acceptance-whole raised 3 fixed B0 T0 D1 deferred 0 dismissed 1 below-bar 1 open 0 | fork-opener raised 3 fixed B0 T0 D1 deferred 0 dismissed 1 below-bar 1 open 0 | opus-adversarial raised 3 fixed B0 T0 D2 deferred 0 dismissed 1 below-bar 0 open 0 | fable-adversarial raised 5 fixed B0 T2 D3 deferred 0 dismissed 0 below-bar 0 open 0 | agent-closer raised 6 fixed B0 T1 D5 deferred 0 dismissed 0 below-bar 0 open 0 | accepted 8 prev-batch 2 | gaps none`
  - Dual approval at pass 2, the guaranteed first full pass, at digest a3cc4648a71e (challenger, then verdict-signer on a snapshot). Batch 1 was wholly exempt and opened no pass. The exempt post-approval batch covered E1-E8 plus two siblings; its non-comment lines were 1 title and 2 messages, and it passed 2103/2103.
  - Below-bar: the tracker record's "six test files, comments only" (corrected here); abandon-recovery's "Bounded by the row's own lifetime" (matches cmd-abandon's own wording); status-blocker-render:267's title "without quoting the value" is true but unpinned.
  - Dismissed or owned elsewhere: "Split from" headers → #33 entry 9; job-busy-diagnosis narration → #33 entry 8.
  - Filed: `/oai:cancel` writes a newer plugin's row, reproduced 2026-11-27 → #33 entry 12.
  - Recorded, not filed: `job-render.mjs:217-221` narration; the abandon-recovery too-new-database test no longer claims, and does not assert, that the row is unchanged (a read through `openStoreForReading` could).
  - Trial (fable-adversarial): unique behaviour fixes are fable 0, opus 0, and shadow 0 of fable's 0, since every fix was descriptive or test text. Units from 87ab88b to 15459ff: fable 2,460,602; opus 1,014,270; shadow 472,837; advisor 0. Fable ran as pinned at session effort. No passes were excluded.
  - Live LM Studio check pending (no server); added to #48 item 73.
- **#33 entry 4. The queue's and abandon's clock was read before the write lock** (2026-11-27): 1c6a5e3. #33 stays open.
  - The symptom: `tryAcquire` minted `nowMs`/`at` as default parameters before `BEGIN IMMEDIATE`, which can wait out the 10s `busy_timeout`, so a waiter could stamp `started_at` earlier than the holder's `completed_at` and judge liveness as of the wait's start; `abandonRow` had the same shape.
  - The fix: `decide` and `abandonRow` each read `Date.now()` once inside the transaction and derive every stamp from it; the `{nowMs, at}`/`{at}` options are gone (`abandonRow(db, id, { override })`). `withLockWait` (tests/job-helpers.mjs) mocks Date and ticks the wait as the lock returns and 1ms per later prepare; mutations M1, M3-M6, M8-M11 red.
  - Grill: fork 1 (scope) unanimous A — fix G4 only, park G1-G3 (`BACKLOG_PARKED.md`); fork 2 (test method) unanimous Y — a clock seam, not real contention. Plan dual-approved in 4 episodes (latest 83e2b70f6fa4).
  - Size: estimate 100 lines, 130 after plan episode 2, 340 after the pass-3 scope review (continue: the owner's sweep-on-sight rule covers narration in the files a change edits; the overage is comment-only, in `job-abandon.mjs`, `cmd-abandon.mjs`, `job-queue.mjs` and six test files). Final 494 (299+, 195-, BACKLOG.md included).
  - Per-pass ledger:
    - `pass 1 diff | acceptance-checklist raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fork-opener raised 4 fixed B0 T1 D2 deferred 0 dismissed 1 below-bar 0 open 0 | opus-adversarial raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fable-adversarial raised 3 fixed B0 T2 D0 deferred 0 dismissed 1 below-bar 0 open 0 | agent-closer raised 2 fixed B0 T1 D0 deferred 0 dismissed 1 below-bar 0 open 0 | accepted 6 prev-batch 0 | gaps none`
    - `pass 2 diff | acceptance-checklist raised 2 fixed B0 T0 D1 deferred 0 dismissed 0 below-bar 1 open 0 | fork-opener raised 2 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 2 open 0 | opus-adversarial raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fable-adversarial raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | agent-closer raised 2 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | accepted 1 prev-batch 1 | gaps none`
    - `pass 3 full | acceptance-checklist raised 1 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 1 open 0 | acceptance-whole raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fork-opener raised 1 fixed B0 T0 D1 deferred 0 dismissed 0 below-bar 0 open 0 | opus-adversarial raised 2 fixed B1 T0 D1 deferred 0 dismissed 1 below-bar 0 open 0 | fable-adversarial raised 3 fixed B1 T0 D1 deferred 0 dismissed 1 below-bar 0 open 0 | agent-closer raised 9 fixed B0 T0 D7 deferred 0 dismissed 0 below-bar 2 open 0 | accepted 12 prev-batch 0 | gaps none`
    - `pass 4 diff | acceptance-checklist raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fork-opener raised 2 fixed B0 T0 D2 deferred 0 dismissed 0 below-bar 0 open 0 | opus-adversarial raised 2 fixed B0 T0 D2 deferred 0 dismissed 0 below-bar 0 open 0 | fable-adversarial raised 5 fixed B0 T0 D5 deferred 0 dismissed 0 below-bar 0 open 0 | agent-closer raised 6 fixed B0 T0 D6 deferred 0 dismissed 0 below-bar 0 open 0 | accepted 7 prev-batch 5 | gaps none`
    - `pass 5 full | acceptance-checklist raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | acceptance-whole raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fork-opener raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | opus-adversarial raised 5 fixed B1 T0 D2 deferred 1 dismissed 0 below-bar 0 open 0 | fable-adversarial raised 10 fixed B1 T0 D6 deferred 1 dismissed 0 below-bar 0 open 0 | agent-closer raised 6 fixed B0 T0 D3 deferred 0 dismissed 1 below-bar 0 open 0 | accepted 11 prev-batch 1 | gaps none`
    - `pass 6 diff | acceptance-checklist raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fork-opener raised 3 fixed B0 T0 D2 deferred 1 dismissed 0 below-bar 0 open 0 | opus-adversarial raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fable-adversarial raised 2 fixed B0 T0 D2 deferred 0 dismissed 0 below-bar 0 open 0 | agent-closer raised 7 fixed B0 T0 D3 deferred 1 dismissed 0 below-bar 1 open 0 | accepted 7 prev-batch 5 | gaps none`
    - `pass 7 full | acceptance-checklist raised 1 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 1 | acceptance-whole raised 1 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 1 | fork-opener raised 2 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 1 | opus-adversarial raised 3 fixed B0 T0 D1 deferred 1 dismissed 0 below-bar 1 open 1 | fable-adversarial raised 3 fixed B0 T0 D1 deferred 0 dismissed 1 below-bar 0 open 1 | agent-closer raised 4 fixed B0 T0 D2 deferred 1 dismissed 0 below-bar 0 open 0 | accepted 5 prev-batch 1 | gaps none`
  - Dual approval at pass 7, digest 8089a130cab3 (challenger, verdict-signer). P7F1 (entry 8's job-busy line cites shifted by batch 6) open at approval under the provenance stop (pass 6 prev-batch 5 of 7).
  - Wholly exempt batches that opened no pass: 2, 4, 6. Exempt post-approval batch: job-busy.test.js header (+1 line, restoring entry 8's :73 and :91-92), queue-semantics.test.js:46 "state guard", job-abandon.mjs handOver comment, abandon-record.test.js rationale cut; comment-only (non-comment filter exit 1, control fired), test-green 2103/2103.
  - Below-bar findings: `withLockWait` misses a second in-lock reading taken back-to-back or used only for a judgement; the seam relies on per-call prepare; `deadPid()` reuse could flake; awaitTurn's `--max-wait` cap is judged before the attempt's lock wait (bounded by one busy_timeout, stated); abandonRow's liveness/couldDrain judgement has no lock-wait pin; queue-semantics.test.js:126 assertion has no message; the timeOut cause list hedges; the lock-wait fixtures rely on a 5s insert-to-mock margin.
  - Deferred: job-busy.test.js "the three tests above" (:73; one test is above it) and :91-92 → #33 entry 8; "Split from" headers → #33 entry 9. Filed: the pending-cancel reply garble → #33 entry 11.
  - Recorded, not filed: the timeOut hint "Another background job was still running" (user-facing; other blocked sources exist); queue-guards.test.js:127-132 rationale and :106-113 brace premise; history narration in files this change does not edit (job-store.mjs:358-368, job-reconcile.mjs, job-liveness.mjs, cmd-task-worker.mjs, bench/review-sweep.mjs, unchanged tests); candidate-selection.test.js:3 size-ceiling clause; REPO_TRAPS:993 token drift; cmd-abandon.mjs graceLeft's post-transaction display clock; queue-guards counts `Date.now()` but not `new Date()`.
  - Live LM Studio check pending (no server); added to #48 item 73.
- **#48 sweep item 3. A merge reviewed with `--commit` can claim completeness for files it does not hold** (2026-11-25): 8c19e34. #48 stays open.
  - The symptom: a merge that resolves `a.txt` and takes `c.txt` whole from another parent gave `changed: ["a.txt"]`; `c.txt` was in neither the blocks nor the combined diff, and the prompt still claimed the complete content of every changed file.
  - The fix: `mergeOmitted` (first-parent `diff-tree --no-renames -z` listing minus the `--cc` listing; null plus `mergeListError` when that listing fails or holds U+FFFD) withdraws the whole-files claim and prints a count-only NOTE. Both fields are in single- and multi-pass `--json` and the failure envelope. review.md licenses one `--json` rerun through a fixed extractor to name the paths. A merge's diff is read with `--no-renames`; ordinary commits keep renames; test repos pin repo-local `diff.renames true`. terminal-text.mjs (`safeJson`, `displayPath`, `stripUnsafe`) escapes every path and server string reaching a `--json` writer or a NOTE.
  - Grill: 6 forks and 2 scope reviews, all converged (fork 4 reversed fork 1's name-every-path note to a count-only note; the owner adopted fork 4(b) on 2026-11-25, "ok do b, stop after this issue"). Plan dual-gated over 9 episodes, last at 250ed17a4723 (receipts `plans/48i3.approved/`). Dual approval at pass digest bdc03d88a3de.
  - Size: estimate about 190 lines; the scope review fired twice and settled at 640 FINAL (605+, 35-, BACKLOG.md excluded).
  - Per-pass ledger:
    - `pass 1 diff | acceptance-checklist raised 2 fixed B1 T0 D0 deferred 0 dismissed 0 below-bar 1 open 0 | fork-opener raised 5 fixed B0 T1 D2 deferred 0 dismissed 2 below-bar 0 open 0 | opus-adversarial raised 2 fixed B2 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fable-adversarial raised 3 fixed B3 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | agent-closer raised 5 fixed B4 T0 D1 deferred 0 dismissed 0 below-bar 0 open 0 | accepted 13 (deduplicated 11) prev-batch 0 | gaps none`
    - `pass 2 diff | acceptance-checklist raised 0 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fork-opener raised 3 fixed B1 T0 D1 deferred 0 dismissed 1 below-bar 0 open 0 | opus-adversarial raised 1 fixed B1 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | fable-adversarial raised 3 fixed B3 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | agent-closer raised 6 fixed B4 T0 D1 deferred 0 dismissed 0 below-bar 1 open 0 | accepted 11 prev-batch 7 | gaps none`
    - `pass 3 diff | acceptance-checklist raised 0 | fork-opener raised 2 fixed 0 below-bar 1 steering 1 | opus-adversarial raised 1 fixed B1 | fable-adversarial raised 2 fixed B2 | agent-closer raised 8 fixed B3 T2 dismissed 2 below-bar 1 | accepted 7 prev-batch 7 | gaps none`
    - `pass 4 diff | acceptance-checklist raised 0 | fork-opener raised 2 steering 2 | opus-adversarial raised 3 fixed B3 | fable-adversarial raised 4 fixed B2 T1 (A1 shared with opus) | agent-closer raised 3 fixed B3 | accepted 9 prev-batch 9 | gaps none`
    - `pass 5 diff | acceptance-checklist raised 0 | fork-opener raised 2 steering 2 | opus-adversarial raised 3 fixed B2 T1 | fable-adversarial raised 3 fixed B3 | agent-closer raised 7 fixed B4 T3 | accepted 10 prev-batch 10 | gaps none`
    - `pass 6 diff | acceptance-checklist raised 1 (nit) | fork-opener raised 2 dismissed 1 | opus-adversarial raised 1 fixed D1 | fable-adversarial raised 2 fixed B1 D1 | agent-closer raised 4 fixed D2 below-bar 1 (plan K4 fixed) | accepted 4 distinct (docs, it-wording, K1/K2 wording, plan K4) prev-batch 4 | gaps none`
    - `pass 7 diff | acceptance-checklist raised 1 fixed D1 | fork-opener raised 2 fixed D2 (dup) | opus-adversarial raised 0 | fable-adversarial raised 2 fixed D2 (dup) | agent-closer raised 0 | accepted 2 distinct, all exempt; prev-batch 2 | gaps none`
    - `pass 8 full | acceptance-checklist raised 0 | acceptance-whole raised 0 | fork-opener raised 0 | opus-adversarial raised 9 (dedup: B1x6, B5x2, B2 note) fixed B1 T0 | fable-adversarial raised 11 (dedup: B1x2, B2x2, B3, B4, B5x3, ...) fixed B1 T2 below-bar 1 (B4 wording) | agent-closer raised 6 fixed B1 (K1,K2 folded) below-bar 0 widening 1 (K3) | accepted 5 distinct (B1 B2 B3 B4-pins B5) below-bar 5 prev-batch 0 | gaps none`
    - `pass 9 diff | acceptance-checklist raised 0 | fork-opener raised 3 fixed D2 below-bar 1 | opus-adversarial raised 0 | fable-adversarial raised 2 fixed T1 below-bar 1 | agent-closer raised 3 fixed T1 (K1) D0 (FO1 folded) below-bar 1 | accepted 4 (FO1 FO2 F1 K1) prev-batch 4 | gaps none`
    - `pass 10 full | acceptance-checklist raised 0 below-bar 1 | acceptance-whole raised 0 | fork-opener raised 0 | opus-adversarial raised 3 fixed D3 dismissed 1 below-bar 0 | fable-adversarial raised 2 fixed B1 deferred 0 dismissed 1 below-bar 2 (F10-2: widening, recorded, not taken) | agent-closer raised 5 fixed B1 T1 D3 | accepted 10 (F10-1 N1 N2 N3 F10-3 C1-C5) prev-batch 0 | gaps opus-adversarial fable-adversarial (hold3-docs-only/after/BACKLOG_DONE.md unread)`
    - `pass 11 diff | acceptance-checklist raised 0 | fork-opener raised 0 | opus-adversarial raised 1 below-bar 1 (K11-2, first dismissed) | fable-adversarial raised 1 fixed T1 (K11-1, first below-bar) | agent-closer raised 4 fixed D1 (K11-3; K11-1 and K11-2 deduplicated to their raisers) | accepted 2 (K11-1 K11-3) prev-batch 2 | gaps none`
    - `pass 12 diff | acceptance-checklist raised 0 | fork-opener raised 0 | opus-adversarial raised 1 fixed T1 | fable-adversarial raised 1 fixed T1 (dup) | agent-closer raised 2 below-bar 2 | accepted 1 (P12-1) prev-batch 0 | gaps none`
    - `pass 13 diff | acceptance-checklist raised 0 | fork-opener raised 0 | opus-adversarial raised 0 below-bar 1 (K11-2 re-raised) | fable-adversarial raised 0 | agent-closer raised 1 below-bar 1 (K11-2 reason corrected) | accepted 0 prev-batch 0 | gaps none`
    - `pass 14 full | acceptance-checklist raised 0 | acceptance-whole raised 0 | fork-opener raised 0 | opus-adversarial raised 0 | fable-adversarial raised 3 fixed B0 T0 D1 deferred 1 dismissed 0 below-bar 0 open 0 | agent-closer raised 1 fixed B0 T0 D1 deferred 0 dismissed 0 below-bar 0 open 0 | accepted 2 prev-batch 0 | gaps none`
  - Exempt post-approval batch: README.md:55 reworded in place (P14-2), test-green 2100/2100.
  - Below-bar findings (as handed to the last pass's finders; reasons in the pass records):
    - the cleanly auto-merged no-hunk file (fork 3, filed at close);
    - the ordinary-commit test's uncommitted leg runs only on a root HEAD (no failing input in shipped code);
    - production --commit on a non-merge honours a user's diff.renames=false (base behaviour);
    - GIT_CONFIG_PARAMETERS or -c can override the test pin;
    - a submodule `ignore = all` hides a gitlink bump in every mode (pre-existing at HEAD, assessed at close);
    - the test git helper inherits other global git config (pre-existing class);
    - wide single-line comments traded for the line budget; the H2 tail wording has no direct pin;
    - safeJson with a string `space`; no raw-byte fixture; the unguarded `if (from) named.add(from)`; delC ignores cName;
    - format characters pass through;
    - the ambiguous-id ref;
    - stripUnsafe deletes separators;
    - non-ASCII is escaped;
    - a CR progress first line;
    - a forged or model-written NOTE (an extra rerun, or a false "incomplete");
    - a triple-backtick fence break;
    - middle truncation;
    - a non-string entry (unreachable);
    - line-21 tension;
    - the "give that count" antecedent;
    - unpinned case order;
    - no shell-quoting test of the extractor;
    - null-with-null (unreachable);
    - README:54's long line;
    - no end-to-end multi-pass merge assertion;
    - errorReport's double property read;
    - safeJson(undefined) throws;
    - commitConflictMerge does not assert two parents;
    - mergeScenario's server leak when a helper throws;
    - the rerun's --json placement wording;
    - a valid name holding U+FFFD always withdraws the claim (fail-closed, accepted);
    - README says nothing of the comparison-failure note;
    - the signal-killed test's text leg does not assert the reason;
    - the git-diff.mjs merge comment wraps wider than its block.
    - The licensed rerun re-resolves a symbolic `--commit` ref after the session may have committed; with the claim withdrawn the prompt does not say files are missing; no test reviews a merge that is not HEAD; no test drives an empty list with a non-zero count.
  - Filed into #48: items 85 (the no-hunk merge file, with the empty-combined-diff merge folded in), 86 (raw server text outside the `--json` writers), 87 (lossy-decode collisions in `pinned` and `indexTrustedPaths`), 88 (submodule `ignore = all`).
  - Recorded, not filed (none clears the WORTH bar):
    - The below-bar findings above.
    - Amendment F's step-8 control was met by a denied `| python3 -c` pipe, not the `| cat` pipe the plan named.
    - Toolchain: a challenger reply once arrived only in the hand-back tool input, not plain text; the receipt was rebuilt from the transcript.
  - REVERT, recorded for the owner and not taken: README.md:54-55's merge sentence took findings in several passes (its long line, the missing comparison-failure note, then P14-2).
  - Residue: the live check is pending (nothing listening), added to item 73.
  - Trial lines:
    - Grill: 6 forks plus 2 scope reviews voted by a Fable and a Sonnet agent; round-1 picks differed on at least forks 1 (sonnet C, fable A) and 5, and later rounds converged them; no voter failure was recorded.
    - Sketch: 10 divergences (S1-S10); 6 adopted (S3, S5, S7-S10), 2 rejected (S1, S6), 1 grilled (S2, fork 2), 1 already in the plan (S4). Completed.
    - fable-adversarial trial: B fixes by stage over 14 passes, from the ledger, fable-adversarial 16 and opus-adversarial 10; uniqueness per finding was not tallied. Units 2026-11-24T22 to 2026-11-25T18 (usage-audit --stages --opus-equivalent): fable-adversarial 42.45M, opus-adversarial 25.27M, Sonnet shadow 8.45M. Session effort as run; no passes excluded.
- **#48 sweep item 2. A case-only rename leaves `pinnedRemoved` false** (2026-11-24): 83c109c. #48 stays open.
  - The symptom: on a case-insensitive volume, `Dir/gone.txt`, renamed to `dir` on disk and then `rm --cached`, was sent as untracked `dir/gone.txt` with `pinnedRemoved: false`. The cause: `git-diff.mjs` compared NFC spellings only, with no case folding.
  - The fix: a removed path now also matches a sent untracked block by lstat dev:ino. The NFC compare is kept, and any lstat error counts as no match.
  - Grill: the design was settled unanimously over two rounds. The plan was dual-gated at 07b09152d332. Dual approval at pass digest ac195e9d7ecf.
  - The scope review fired at 161 lines (estimate ~80). It was settled unanimously to continue at ~165.
  - Per-pass ledger:
    - `pass 1 diff | acceptance-checklist raised 5 fixed B0 T1 D0 deferred 0 dismissed 4 below-bar 0 open 0 | fork-opener raised 3 fixed B0 T1 D1 deferred 0 dismissed 1 below-bar 0 open 0 | opus-adversarial raised 0 | fable-adversarial raised 0 | agent-closer raised 2 fixed B0 T0 D0 deferred 0 dismissed 2 below-bar 0 open 0 | accepted 2 prev-batch 0 | gaps none`
    - `pass 2 diff | acceptance-checklist raised 1 fixed B0 T0 D0 deferred 0 dismissed 1 below-bar 0 open 0 | fork-opener raised 0 | opus-adversarial raised 0 | fable-adversarial raised 0 | agent-closer raised 1 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 0 open 0 | accepted 0 prev-batch 0 | gaps none`
    - `pass 3 full | acceptance-checklist raised 2 fixed B0 T0 D0 deferred 0 dismissed 2 below-bar 0 open 0 | acceptance-whole raised 0 | fork-opener raised 0 | opus-adversarial raised 0 | fable-adversarial raised 0 | agent-closer raised 1 fixed B0 T1 D0 deferred 0 dismissed 0 below-bar 0 open 0 | accepted 1 prev-batch 1 | gaps none`
    - `pass 4 diff | acceptance-checklist raised 2 fixed B0 T0 D0 deferred 0 dismissed 2 below-bar 0 open 0 | fork-opener raised 0 | opus-adversarial raised 0 | fable-adversarial raised 1 fixed B0 T0 D0 deferred 0 dismissed 0 below-bar 1 open 0 | agent-closer raised 0 | accepted 0 prev-batch 0 | gaps none`
    - `pass 5 full | acceptance-checklist raised 3 fixed B0 T0 D0 deferred 0 dismissed 3 below-bar 0 open 0 | acceptance-whole raised 4 fixed B0 T0 D0 deferred 0 dismissed 4 below-bar 0 open 0 | fork-opener raised 2 fixed B0 T0 D0 deferred 0 dismissed 2 below-bar 0 open 0 | opus-adversarial raised 1 fixed B0 T0 D0 deferred 0 dismissed 1 below-bar 0 open 0 | fable-adversarial raised 1 fixed B0 T0 D0 deferred 0 dismissed 1 below-bar 0 open 0 | agent-closer raised 0 | accepted 0 prev-batch 0 | gaps none`
  - Below-bar findings:
    - The tests' appends to `.git/info/exclude` write through a symlinked template exclude. This needs init.templateDir or GIT_TEMPLATE_DIR set, and neither is set here. The class predates the change at `plantIgnored`. The three append sites are `tests/git-diff.test.js:391`, `:929` and `tests/review-context.test.js:245`.
    - `fileIdentity` throws and catches once per removed path that is missing from disk, about 1 s per 10^5.
  - Recorded, not filed (none clears the WORTH bar):
    - The two below-bar findings above.
    - A symlinked parent over-withdraws the claim.
    - On a case-insensitive volume, `git rm Foo.md` followed by a new `foo.md` over-withdraws.
    - The lstat on a removed path follows a symlinked parent outside the root. It reads metadata only, and a hang is unreproduced.
    - The read-then-lstat window.
    - linkSync has no skip on volumes without hard links.
    - The NFC arm and `.filter(Boolean)` are unpinned, as declared.
    - ext4 casefold, NTFS and network-volume inodes are unrun.
  - REVERT, recorded for the owner and not taken: the consumer test region took accepted findings in passes 1 and 3, then converged in passes 4 and 5.
  - Residue: the live check is pending, added to item 73.
  - Trial lines:
    - Grill: 1 fork. 0 cold picks differed. Round 2 ran, and 0 picks changed. No voter failed.
    - Sketch: 4 divergences, all 4 adopted. Completed.
    - fable-adversarial trial: 0 unique behaviour fixes from fable-adversarial and 0 from opus-adversarial. Units, 21:00-00:00: fable-adversarial 6.19M, opus-adversarial 3.67M, Sonnet shadow 1.08M.
    - The shadow raised 0 of fable's unique fixes, since there were none. Its own findings: the exclude guard in pass 3, also raised by agent-closer, became a T fix; the lstat cost in pass 5 is below-bar. No passes excluded.
- **#31. Review with reasoning on fails large prompts at the reasoning cutoff** (2026-11-14)
- **#47. Untracked paths with non-ASCII names are quoted and never sent** (2026-11-08)
- **#45. A stated-cap retry still advises raising --max-tokens on a reasoning-only reply** (2026-11-01)
- **#42. A stated error held for the finished reply is lost when the stream drops** (2026-11-01)
- **#44. A model listing entry with no id is selected as undefined** (2026-11-01)
- **#46. The whole-files claim is false for an index-only removal beside a modification** (2026-11-01)
- **#43. Review notes: unreadable-path wording, --commit ranges, and hunks-note looseness** (2026-11-01)
- **#29. Bench Markdown helpers: line-start markers, tab width and autolinks** (2026-11-01)
- **#39. Bench reports: an empty code span can pair with another across a line** (2026-11-01)
- **#36. Hunks-only wording residue: an impossible --file hedge in the bench note; 'current content' in the review prompt** (2026-11-01)
- **#38. Multi-pass review: per-pass severities and per-pass caveats are not surfaced** (2026-11-01)
- **#28. Review failure envelope and wording residue from #10** (2026-11-01)
- **#37. Reasoning-only hint: unhedged --max-tokens under a plain window clamp; task refusal carries no reason tag** (2026-11-01)
- **#41. A sole-candidate pick reports no selection reason** (2026-11-01)
- **#40. Model selection: honour a known not-loaded state for a sole candidate; embedders on untyped vendors** (2026-11-01)
- **#35. git rm --cached puts a path in both the diff and the untracked set; the hunks-only note then misreports it** (2026-11-01)
- **#34. An in-stream error chunk (finish_reason: error) is reported as an empty completion and retried** (2026-11-01)
- **#15. Unsloth Studio: /v1/models lists on-disk models, not the loaded one** (2026-10-08)
- **#30. Bench report H1: raw operator lens/passes; process-history comments in bench files** (2026-10-08)
- **#26. Multi-pass review: stale comments and inaccurate descriptions found while reviewing #13** (2026-10-08)
- **#27. Hunks-only note says 'the changed files' while files no diff covers are still sent whole** (2026-10-08)
- **#32. Add MTPLX as a provider** (2026-10-08)
- **#25. ttl-challenge-e2e: residency-poll test flaked once under full-suite load** (2026-10-08)
- **#24. Bench report: raw values in prose positions outside the sweep render files** (2026-10-07)
- **#23. Salvage follow-ups: three small gaps left after #22** (2026-10-07)
- **#12. REPO_TRAPS: record the defect classes confirmed while fixing #7** (2026-10-07)
- **#10. Conservative-count effects stay undisclosed on failure and salvage paths** (2026-10-07)
- **#11. Multi-pass union notes: the hunks-only state note is not scoped to 'at least one pass'** (2026-10-07)
- **#13. commands/review.md --passes paragraph: two claims the code does not back** (2026-10-07)
- **#16. vMLX: a query-string baseUrl wakes a sleeping model during discovery** (2026-10-07)
- **#19. bench: warm-up sends no sampling flags; pre-registry flags compare raw values** (2026-10-06)
- **#22. Review salvage: runs past --max-seconds and does not stop on a request-too-large** (2026-10-06)
- **#21. vMLX refuses a review's reply budget with HTTP 413; the failure records no reason** (2026-10-06)
- **#20. Per-provider servedModelIds: declare the id a server reports for a requested model** (2026-10-05)
- **#18. /oai:review and /oai:task: an --enable-thinking flag (chat_template_kwargs.enable_thinking)** (2026-10-05)
- **#17. bench: forward /oai:review's sampling flags (top-p, top-k, min-p, presence-penalty, reasoning-effort)** (2026-10-05)
- **#14. Detect vMLX's served window from /v1/capabilities max_prompt_tokens** (2026-10-05)
- **#8. Follow-ups from #3: deferred doc/output claims and residual comment text** (2026-10-05)
- **#9. verify skill: a provider table or stub answer does not prove the slash command loaded** (2026-10-04)
- **#7. Bench drivers silently do nothing when invoked through a symlinked path** (2026-10-04)
- **#6. Conservative non-ASCII sizing silently shrinks admitted reviews (reply reserve, whole-file fallback)** (2026-10-04)
- **#4. Plugin install ships tests/ and bench/ (whole-repo payload)** (2026-10-02)
- **#3. Remove stale internal references from source-code comments** (2026-09-30)
- **#5. Use fileURLToPath instead of new URL().pathname for filesystem paths** (2026-09-27)
- **#2. /oai:setup can report a provider cannot run a task while /oai:task on it succeeds** (2026-09-27) — dropped
- **#1. Token estimate under-counts CJK-dense input; context guard can pass a prompt that overflows the server** (2026-09-27)
