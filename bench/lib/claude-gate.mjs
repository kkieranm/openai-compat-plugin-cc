// The gate a Claude model passes before it gets a column: `claude -p` must add
// only a small fixed block to the canonical input, answer in one turn, and
// produce replies the plugin's own parser reads.
//
// The added block cannot be read directly (Claude declines to echo its
// context), so it is measured by difference. For payloads A and B under one
// system prompt, O = in(A) + in(B) - in(A+B) cancels the payloads and leaves
// what the CLI adds per call. O must not drift with payload size, which catches
// added text that grows non-linearly with the input; added text exactly
// proportional to the input cancels and is not detected. The fixed block alone
// is bounded by the total input of a one-token system prompt and user message.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, writeJson } from './bench-io.mjs';
import { claudeRecord, inputTokens, invokeClaude } from './claude-arm.mjs';

const MAX_OVERHEAD_SPREAD = 20;
const MAX_FIXED_BLOCK = 650;

/** Payload sizes in characters: about 10, 20k and 80k tokens of source code. */
const PAYLOAD_CHARS = Object.freeze([40, 68_000, 272_000]);

/**
 * The verdict on a set of measurements. `overheads` are differenced O values
 * across payload sizes and repeats, `fixedBlocks` the one-token totals,
 * `turns` every call's turn count, `parsed` whether each synthetic review reply
 * parsed.
 */
export function evaluateGate({ overheads, fixedBlocks, turns, parsed }) {
  const reasons = [];
  if (!overheads.length || !fixedBlocks.length || !parsed.length) reasons.push('incomplete measurements');
  const spread = overheads.length ? Math.max(...overheads) - Math.min(...overheads) : null;
  if (spread !== null && spread > MAX_OVERHEAD_SPREAD) reasons.push(`added input varies by ${spread} tokens across payload sizes (limit ${MAX_OVERHEAD_SPREAD})`);
  const fixed = fixedBlocks.length ? Math.max(...fixedBlocks) : null;
  if (fixed !== null && fixed > MAX_FIXED_BLOCK) reasons.push(`fixed block is ${fixed} tokens (limit ${MAX_FIXED_BLOCK})`);
  if (turns.some((t) => t !== 1)) reasons.push('a call took more than one turn');
  if (parsed.some((p) => !p)) reasons.push('a synthetic review reply did not parse');
  return { pass: reasons.length === 0, reasons, spread, oMin: fixed };
}

function sourceText() {
  const dir = fileURLToPath(new URL('../../plugins/oai/scripts/lib/', import.meta.url));
  return readdirSync(dir).filter((f) => f.endsWith('.mjs')).sort().map((f) => readFileSync(join(dir, f), 'utf8')).join('');
}

const sha = (text) => createHash('sha256').update(text).digest('hex');

/**
 * The readings an earlier, unfinished gate run took, valid only while the CLI
 * version and the source text the payloads are cut from are unchanged.
 */
function loadPartial(path, key) {
  if (path && existsSync(path)) {
    try {
      const saved = readJson(path);
      if (saved.cliVersion === key.cliVersion && saved.sourceSha === key.sourceSha) return saved;
    } catch { /* unreadable: start again */ }
  }
  return { ...key, readings: {} };
}

/**
 * Measures `model` and returns the verdict with every raw reading.
 * `syntheticCases` are canonical `{messages}` from synthetic review cases;
 * `call` defaults to the real CLI, and a call that fails throws. With
 * `partialPath`, each reading is saved as it is taken and a later run resumes
 * from them; the caller removes the file once the verdict is stored.
 */
export async function runGate({ model, effort, syntheticCases, repeats = 2, call = invokeClaude, cliVersion = null, partialPath = null }) {
  const text = sourceText();
  const partial = loadPartial(partialPath, { cliVersion, sourceSha: sha(text) });
  const reading = async (id, take) => {
    if (!Object.hasOwn(partial.readings, id)) {
      partial.readings[id] = await take();
      if (partialPath) writeJson(partialPath, partial);
    }
    return partial.readings[id];
  };
  const invoke = async (system, user, usable) => {
    const r = await call({ system, user, model, effort });
    if (r.status !== 0 || !usable(r.json)) throw new Error(`claude -p failed during the gate: ${(r.json?.result ?? r.stderr ?? '').slice(-500)}`);
    return r;
  };
  const measure = (id, system, user) => reading(id, async () => {
    const r = await invoke(system, user, (j) => j?.usage);
    return { tokens: inputTokens(r.json.usage), turns: r.json.num_turns ?? null };
  });
  const system = 'You review code. Reply with the single word OK.';
  const turns = [];
  const tokens = async (id, user) => {
    const m = await measure(id, system, user);
    turns.push(m.turns);
    return m.tokens;
  };
  const overheads = [];
  for (const n of PAYLOAD_CHARS) {
    const a = text.slice(0, n);
    const b = text.slice(n, 2 * n);
    for (let i = 0; i < repeats; i += 1) {
      overheads.push((await tokens(`${n}:${i}:a`, a)) + (await tokens(`${n}:${i}:b`, b)) - (await tokens(`${n}:${i}:ab`, a + b)));
    }
  }
  const fixedBlocks = [];
  for (let i = 0; i < repeats; i += 1) {
    const m = await measure(`fixed:${i}`, 'x', 'hi');
    turns.push(m.turns);
    fixedBlocks.push(m.tokens);
  }
  const parsed = [];
  for (const c of syntheticCases) {
    const [sys, user] = c.messages;
    const m = await reading(`parse:${sha(JSON.stringify(c.messages))}`, async () => {
      const r = await invoke(sys.content, user.content, (j) => j);
      return { turns: r.json.num_turns ?? null, parsed: claudeRecord({ call: r, model, effort }).readable };
    });
    turns.push(m.turns);
    parsed.push(m.parsed);
  }
  return { model, effort: effort ?? null, cliVersion, ...evaluateGate({ overheads, fixedBlocks, turns, parsed }), overheads, fixedBlocks, parsed };
}
