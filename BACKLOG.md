# BACKLOG

Open work only, in ascending ID order. Completed items move to `BACKLOG_DONE.md`; blocked/refuted/
not-worth-doing items to `BACKLOG_PARKED.md`. IDs are stable and never reused; they continue the
GitHub issue/PR numbering this tracker replaced, so an existing `#N` reference names the same item.
The next ID is `max+1` over all three files (highest used: #51).

## #50 Rebuild the review benchmark from real cross-repo cases, local and Claude models side by side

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

## #51 Find each local model's best settings for /oai:review on the review benchmark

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
