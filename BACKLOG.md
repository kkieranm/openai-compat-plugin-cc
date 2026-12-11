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

Not covered yet: the other local models, and the idle budget above.
