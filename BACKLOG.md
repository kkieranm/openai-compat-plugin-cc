# BACKLOG

Open work only, in ascending ID order. Completed items move to `BACKLOG_DONE.md`; blocked/refuted/
not-worth-doing items to `BACKLOG_PARKED.md`. IDs are stable and never reused; they continue the
GitHub issue/PR numbering this tracker replaced, so an existing `#N` reference names the same item.
The next ID is `max+1` over all three files (highest used: #52).

## #52 Qwen3.6 MLX on Unsloth Studio fails reviews with `idle-timeout` during prefill

Filed 2026-12-15 at the owner's request, split out of #51 when #51 closed. Observed 2026-12-07:
lmstudio-community/Qwen3.6-35B-A3B-MLX-4bit on Unsloth Studio failed 8 of its first 25 benchmark cases with
`idle-timeout` ("stopped after 1 characters, with no further output for 60s"), mostly on the larger prompts.

The idle budget is already configurable: `idleSeconds` per profile, resolved by `resolveIdle` in
`plugins/oai/scripts/lib/delegate.mjs` (default `DEFAULT_IDLE_MS`, 60 s). So the open question is not whether
it can be set but why it fires here. `createDeadline` in `plugins/oai/scripts/lib/stream-collect.mjs` swaps
the first-token budget for the idle budget on the first delta that carries text. This server appears to send one text
character and then go silent while it prefills, so a prefill-length silence is judged by the 60 s idle
budget instead of the first-token budget.

To do: capture the raw SSE from Studio for one failing case to see what the one character is (whitespace, a
think-tag fragment, or a real token). Then decide between documenting `idleSeconds` for this server and
changing what counts as the start of output. `idleSeconds` is not mentioned in `README.md` either way.
