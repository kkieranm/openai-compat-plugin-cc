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
