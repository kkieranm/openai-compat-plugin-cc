// The Claude arm: a case's canonical request replayed through `claude -p` with
// every source of extra context switched off, so a Claude model reads the same
// system and user text a local model does, plus the CLI's fixed block that
// claude-gate.mjs measures. Neither sampling nor `max_tokens` can be set through
// `claude -p`.
import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseFindings } from '../../plugins/oai/scripts/lib/structured.mjs';

const CLAUDE_FLAGS = Object.freeze([
  '-p', '--safe-mode', '--disable-slash-commands', '--strict-mcp-config',
  '--setting-sources', '', '--tools', '', '--no-session-persistence', '--output-format', 'json',
]);

const SAMPLING_NOTE = 'not settable via claude -p';
const MAX_TOKENS_NOTE = 'not settable via claude -p';

/**
 * One `claude -p` call: `system` as `--system-prompt`, `user` on stdin (argv
 * would hit the OS argument limit on a whole-file case), from an empty
 * directory so no project context loads.
 */
export function invokeClaude({ system, user, model, effort, bin = 'claude', timeoutMs = 1_800_000 }) {
  const cwd = mkdtempSync(join(tmpdir(), 'oai-review-bench-claude-'));
  const args = [...CLAUDE_FLAGS, '--model', model, '--system-prompt', system];
  if (effort) args.push('--effort', effort);
  return new Promise((resolve) => {
    const started = performance.now();
    const child = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (c) => { stdout += c; });
    child.stderr.setEncoding('utf8').on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    const done = () => { clearTimeout(timer); rmSync(cwd, { recursive: true, force: true }); };
    // A child that exits before reading its input closes the pipe: the call is
    // recorded as failed by the close handler, never thrown.
    child.stdin.on('error', () => {});
    child.on('error', (error) => { done(); resolve({ status: null, json: null, stderr: String(error.message), wallMs: Math.round(performance.now() - started) }); });
    child.on('close', (status) => {
      done();
      let json = null;
      try { json = JSON.parse(stdout); } catch { /* not JSON: an error exit */ }
      resolve({ status, json, stderr, wallMs: Math.round(performance.now() - started) });
    });
    child.stdin.end(user);
  });
}

/** The installed CLI's `claude --version`; costs nothing. Null when it cannot be read. */
export function readCliVersion({ bin = 'claude' } = {}) {
  return new Promise((resolve) => {
    execFile(bin, ['--version'], { encoding: 'utf8', timeout: 30_000 }, (error, stdout) => resolve(error ? null : stdout.trim() || null));
  });
}

/** The id that served the call, when the CLI's per-model usage names exactly one. */
function servedModelOf(j) {
  const ids = Object.keys(j?.modelUsage ?? {});
  return ids.length === 1 ? ids[0] : null;
}

/** Every input token the model read: uncached, cache-written and cache-read. */
export function inputTokens(usage) {
  return (usage?.input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0);
}

/**
 * One Claude-arm run's record. `identical` needs a clean exit and a single
 * turn: the input is the canonical request by construction, so a second turn
 * is the only way the model could have seen anything else. `costUsd` is null
 * when the call reported no cost.
 */
export function claudeRecord({ call, model, effort, oMin, cliVersion = null }) {
  const j = call.json;
  const ok = call.status === 0 && j && !j.is_error;
  const report = ok ? parseFindings({ content: j.result ?? '' }, { structured: false }) : null;
  return {
    status: !ok ? 'failed' : j.num_turns === 1 ? 'identical' : 'retried',
    readable: Boolean(report) && Array.isArray(report.findings),
    findings: Array.isArray(report?.findings) ? report.findings : [],
    servedModel: servedModelOf(j) ?? model,
    servedModelReported: servedModelOf(j) !== null,
    requestedModel: model,
    reasoning: effort ?? 'cli-default',
    sampling: SAMPLING_NOTE,
    maxTokens: MAX_TOKENS_NOTE,
    cliOverheadTokens: oMin ?? null,
    cliVersion,
    usage: j?.usage ? { prompt_tokens: inputTokens(j.usage), completion_tokens: j.usage.output_tokens ?? null } : null,
    costUsd: typeof j?.total_cost_usd === 'number' ? j.total_cost_usd : null,
    firstTokenMs: null,
    totalMs: j?.duration_ms ?? call.wallMs,
    turns: j?.num_turns ?? null,
    exitStatus: call.status,
    error: ok ? null : (j?.result ?? call.stderr).slice(-2000),
  };
}
