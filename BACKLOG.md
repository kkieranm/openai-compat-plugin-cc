# BACKLOG

Open work only, in ascending ID order. Completed items move to `BACKLOG_DONE.md`; blocked/refuted/
not-worth-doing items to `BACKLOG_PARKED.md`. IDs are stable and never reused; they continue the
GitHub issue/PR numbering this tracker replaced, so an existing `#N` reference names the same item.
The next ID is `max+1` over all three files (highest used: #51).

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

### Qwen4-35B-A3B GGUF on Unsloth Studio (2026-12-10)

Scope set by the owner: this model only. Loaded at the 61,696 window with speculative decoding off, the
vision projector off and one parallel slot (the settings it needs to fit). Unsloth already applies the
model's own sampling (temperature 1.0, top_p 0.95, top_k 20), so the levers were reasoning effort and a
thinking budget (`reasoning_budget` on Studio's load request, which caps thinking and then tells the model
to answer). Presence penalty was not tested: Studio sends `presence_penalty` on every request (0 when
unset), overriding a server-side default, so it needs the bench to pass sampling flags.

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

Not covered yet: the other local models, presence penalty, and the idle budget above.
