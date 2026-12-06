// The /oai:review benchmark runner: every case × model × repetition, local
// models through the real companion and Claude models through `claude -p`, all
// handed the same canonical request. Cases and results live outside this repo
// (path-guard.mjs); judging and the report are compare-bench.mjs's.
//
//   node bench/review-bench.mjs --cases DIR --out DIR \
//     [--local PROVIDER:MODEL[@EFFORT] ...] [--claude MODEL[@EFFORT] ...] \
//     [--reps N] [--window TOKENS] [--case ID ...] [--claude-budget USD]
//     [--filler TOKENS]   (Claude arms only: the inertness check's input)
//     [--allow-dirty]     (run with uncommitted plugins/ or bench/ changes; such
//                          records can never be ranked; when plugins/ starts
//                          uncommitted, a later uncommitted edit there is not
//                          detected)
//
// `@EFFORT` is recognised only for none, minimal, low, medium, high, xhigh and
// max; any other `@` suffix is part of the model id (`qwen/qwen3.6-27b@4bit`),
// and `MODEL@4bit@high` gives both. A `--claude` arm takes only low, medium,
// high, xhigh and max, the efforts the Claude CLI accepts.
//
// Refuses to start unless `git config core.hooksPath` resolves to this repo's
// .githooks, so a clone that produces results scans its own pushes.
//
// Set DISABLE_AUTOUPDATER=1 for the whole of a benchmark run (this and
// compare-bench.mjs), so the Claude CLI does not update mid-run.
//
// Refuses, before any paid call, to run with uncommitted changes under plugins/
// or bench/ unless --allow-dirty. A run naming a Claude arm is also refused when
// the out directory holds final Claude records made by another CLI version than
// the one installed; a version change noticed mid-run stops the Claude arms, and
// a Claude call during which the version changed or became unreadable is not kept.
// Every run (Claude-only included) reads the plugin identity at the start. The
// local arms stop when the plugin code changed since (a commit under plugins/,
// or an edit when it started clean); the cell in flight writes no record. A
// canonical-request capture is bracketed the same way: one taken under changed
// plugin code is not saved and stops the run (`plugin-changed`), a synthetic
// one behind the Claude gate stops the Claude arms. Every run captures every
// case's canonical request afresh and refuses, before any arm, when it differs
// from the one saved. An edit made and reverted within one capture or cell is not
// detected.
//
// Resumable: a cell with a finished record (identical, diverged or retried)
// made on the case's current canonical input is skipped and every other cell is tried again, so a run cut
// short by a rate limit, a crash or a server that was down continues where it
// stopped. One out directory holds one kind of run: the same window, plugin
// commit and --filler (plain, or --filler N for the inertness check), never a
// mix.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { UserError } from '../plugins/oai/scripts/lib/errors.mjs';
import { parseNumber } from '../plugins/oai/scripts/lib/parse-number.mjs';
import { fileName, parseFlags, readJson, runCli, writeJson } from './lib/bench-io.mjs';
import { captureCanonical } from './lib/capture-server.mjs';
import { caseTreeHash, loadCase, materializeCase } from './lib/case-schema.mjs';
import { claudeRecord, invokeClaude, readCliVersion } from './lib/claude-arm.mjs';
import { runGate } from './lib/claude-gate.mjs';
import { DEFAULT_WINDOW, localRecord, readProfile, runReview, servedWindow, writeProviders } from './lib/local-arm.mjs';
import { isMainModule } from './lib/main-module.mjs';
import { assertHooksEnabled, guardPaths, REPO_ROOT } from './lib/path-guard.mjs';
import { startRecordingProxy } from './lib/recording-proxy.mjs';
import { BudgetReached, createSpend } from './lib/spend.mjs';
import { isFinal } from './lib/status.mjs';

export const SYNTHETIC_CASES = join(REPO_ROOT, 'bench', 'fixtures', 'synthetic');

/** The plugin identity read around a canonical capture differs from the one read at the start of the run. */
class PluginChange extends Error {}

/** The Claude CLI version read around a gate call was not the version the gate runs under (`after` is null when unreadable). */
class GateVersionChange extends Error {
  constructor(before, after) {
    super(`the Claude CLI changed from ${before} to ${after ?? 'unreadable'} while the gate ran`);
    this.before = before;
    this.after = after;
  }
}

const REVIEW_BENCH_SPEC = {
  valueFlags: ['cases', 'out', 'reps', 'window', 'claude-budget', 'filler'],
  booleanFlags: ['allow-dirty'],
  repeatableFlags: ['local', 'claude', 'case'],
};

// Effort values are server-owned (plugins/oai/scripts/lib/sampling.mjs takes any), so the bench
// recognises only these as an `@` suffix; any other suffix is part of the model id.
const EFFORT_WORDS = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

// The Claude CLI's `--effort` takes these only.
const CLAUDE_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

export const splitEffort = (spec, flag = '--local') => {
  if (spec.endsWith('@')) throw new UserError(`${flag} ${spec}: ends in @ but names no effort`);
  const at = spec.lastIndexOf('@');
  return at > 0 && EFFORT_WORDS.includes(spec.slice(at + 1)) ? [spec.slice(0, at), spec.slice(at + 1)] : [spec, null];
};

/**
 * `PROVIDER:MODEL[@EFFORT]` (the model id may itself hold colons) and
 * `MODEL[@EFFORT]`. A local arm's effort is sent as `--reasoning-effort`;
 * without one each server reasons at its own default.
 */
export function parseArms({ local = [], claude = [] }) {
  const arms = [];
  for (const spec of local) {
    const [target, effort] = splitEffort(spec, '--local');
    const at = target.indexOf(':');
    if (at < 1 || at === target.length - 1) throw new UserError(`--local ${spec}: expected PROVIDER:MODEL[@EFFORT]`);
    arms.push({ kind: 'local', provider: target.slice(0, at), model: target.slice(at + 1), effort, label: spec });
  }
  for (const spec of claude) {
    const [model, effort] = splitEffort(spec, '--claude');
    if (!model) throw new UserError(`--claude ${spec}: expected MODEL[@EFFORT]`);
    if (effort !== null && !CLAUDE_EFFORTS.includes(effort)) throw new UserError(`--claude ${spec}: the Claude CLI accepts an effort of ${CLAUDE_EFFORTS.join(', ')}, not ${effort}`);
    arms.push({ kind: 'claude', model, effort, label: spec });
  }
  if (!arms.length) throw new UserError('name at least one --local or --claude model');
  return arms;
}

const FILLER_SENTENCE = 'This paragraph is neutral filler placed before the request and has no bearing on the code under review. ';

/** About `tokens` tokens of neutral prose, ending in a blank line. */
function filler(tokens) {
  const sentences = Math.ceil(tokens / FILLER_SENTENCE.split(' ').length);
  return `${FILLER_SENTENCE.repeat(sentences).trim()}\n\n`;
}

/** The checkout's HEAD, and whether `plugins/` or `bench/` under `root` has uncommitted or untracked changes. */
export function pluginCommit(root = REPO_ROOT) {
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  return { sha: git(['rev-parse', 'HEAD']), dirty: git(['status', '--porcelain', '--untracked-files=all', '--', 'plugins', 'bench']) !== '' };
}

/** The plugin code a local cell would run: the committed `plugins/` tree, and whether `plugins/` has uncommitted or untracked changes. */
export function pluginIdentity(root = REPO_ROOT) {
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  return { tree: git(['rev-parse', 'HEAD:plugins']), dirty: git(['status', '--porcelain', '--untracked-files=all', '--', 'plugins']) !== '' };
}

function listCases(dir, only = []) {
  const ids = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(dir, d.name, 'case.json'))).map((d) => d.name).sort();
  const wanted = only.length ? ids.filter((id) => only.includes(id)) : ids;
  const missing = only.filter((id) => !ids.includes(id));
  if (missing.length) throw new UserError(`no such case: ${missing.join(', ')}`);
  return wanted.map((id) => loadCase(join(dir, id)));
}

/** What differs between the plugin identity `start` and `now`, or null when nothing does. */
function identityDiff(start, now) {
  const changed = [];
  if (now.tree !== start.tree) changed.push(`the committed plugins/ tree (${start.tree.slice(0, 12)} to ${now.tree.slice(0, 12)})`);
  if (now.dirty !== start.dirty) changed.push(`its uncommitted state (${start.dirty ? 'dirty' : 'clean'} to ${now.dirty ? 'dirty' : 'clean'})`);
  return changed.length ? changed.join(' and ') : null;
}

/**
 * The case's canonical request at `window` (its messages and `max_tokens`),
 * captured afresh on every call. `identity` is `{ start, read }`: the plugin
 * identity read when the run began and the function that reads it now. A
 * capture is bracketed by readings, and one whose reading differs from `start`
 * is not saved: it throws `PluginChange`. With `compareSaved`, a canonical
 * already saved for the case must have the same sha256 as the fresh capture,
 * else the run is refused (a changed request would put old and new records on
 * different inputs); a match rewrites the saved file with the current basis.
 */
async function canonicalFor(c, outDir, window, commit, identity, { compareSaved = true } = {}) {
  const path = join(outDir, 'canonical', `${c.id}.json`);
  const { start, read } = identity;
  const basis = { window, caseTree: caseTreeHash(c.dir), plugin: commit.sha };
  const before = identityDiff(start, read());
  if (before) throw new PluginChange(`${before} changed before the ${c.id} canonical request was captured`);
  const repo = await materializeCase(c.dir);
  try {
    const canonical = await captureCanonical(repo, { window });
    const after = identityDiff(start, read());
    if (after) throw new PluginChange(`${after} changed while the ${c.id} canonical request was captured`);
    if (compareSaved && existsSync(path)) {
      const was = readJson(path).sha256;
      if (was !== canonical.sha256) {
        throw new UserError(`the ${c.id} canonical request now hashes to ${canonical.sha256} but ${path} holds ${was}, so records made on the saved request cannot be ranked with new ones; use a fresh --out directory, or delete that case's canonical file and its records under ${outDir}`);
      }
    }
    const saved = { caseId: c.id, window, basis, sha256: canonical.sha256, messages: canonical.messages, max_tokens: canonical.max_tokens };
    writeJson(path, saved);
    return saved;
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

async function localCell({ c, canonical, upstream, raw, model, effort, window, identityCheckable }) {
  let proxy = null;
  let repo = null;
  let configPath = null;
  try {
    proxy = await startRecordingProxy(upstream.baseUrl);
    repo = await materializeCase(c.dir);
    configPath = writeProviders({ baseUrl: proxy.baseUrl, model, window, extra: raw });
    const review = await runReview(repo, { configPath, args: effort ? ['--reasoning-effort', effort] : [] });
    return localRecord({ review, proxy: proxy.record, canonicalSha: canonical.sha256, effort, identityCheckable });
  } finally {
    if (proxy) await proxy.close();
    if (repo) rmSync(repo, { recursive: true, force: true });
    if (configPath) rmSync(dirname(configPath), { recursive: true, force: true });
  }
}

const BASIS_LABELS = { window: '--window', 'plugin commit': 'the plugin commit', 'uncommitted plugin code': 'uncommitted plugin code', filler: '--filler' };

/**
 * Records what makes runs comparable on first use (`basis`: window, plugin
 * commit and whether it was dirty, filler); refuses to resume into an out
 * directory whose recorded basis differs.
 */
function claimOut(out, basis) {
  const path = join(out, 'run-settings.json');
  if (!existsSync(path)) {
    writeJson(path, basis);
    return;
  }
  const flat = (b) => ({ window: b.window, 'plugin commit': b.plugin?.sha, 'uncommitted plugin code': b.plugin?.dirty, filler: b.filler });
  const was = flat(readJson(path));
  const now = flat(basis);
  const differing = Object.keys(now).filter((k) => was[k] !== undefined && was[k] !== now[k]);
  if (differing.length) {
    throw new UserError(`${out} holds runs made differently (${differing.map((k) => `${BASIS_LABELS[k]}: ${was[k]} there, ${now[k]} now`).join('; ')}); use another --out`);
  }
}

const SHOWN_FILES = 5;

/** The out directory's final Claude records whose CLI version is not `version`: `{ file, cliVersion }`, sorted. */
function staleClaudeRecords(out, version) {
  const root = join(out, 'runs');
  if (!existsSync(root)) return [];
  const stale = [];
  const dirs = (p) => readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  for (const arm of dirs(root)) {
    for (const caseId of dirs(join(root, arm))) {
      for (const f of readdirSync(join(root, arm, caseId), { withFileTypes: true })) {
        if (!f.isFile() || !f.name.endsWith('.json')) continue;
        const file = join(root, arm, caseId, f.name);
        const r = readJson(file);
        if (r.kind === 'claude' && isFinal(r.status) && r.cliVersion !== version) stale.push({ file, cliVersion: r.cliVersion ?? 'unknown' });
      }
    }
  }
  return stale.sort((a, b) => a.file.localeCompare(b.file));
}

/** The message refusing to pay into a mix of CLI versions, or null when no final Claude record of another version exists. */
function versionRefusal(out, version) {
  const stale = staleClaudeRecords(out, version);
  if (!stale.length) return null;
  const shown = stale.slice(0, SHOWN_FILES).map((s) => `${s.file} (${s.cliVersion})`).join(', ');
  const more = stale.length > SHOWN_FILES ? `, and ${stale.length - SHOWN_FILES} more` : '';
  return `${stale.length} final Claude record(s) under ${out} were made by a Claude CLI other than the installed ${version}: ${shown}${more}; the CLI is part of the harness, so delete those files to re-run them under ${version}, or run with the CLI that made them`;
}

const UNREADABLE_VERSION = 'claude --version could not be read';

/**
 * Runs every missing cell and returns the records written this run. `deps`
 * swaps the model-facing calls in tests.
 */
export async function runBench(options, deps = {}) {
  const { cases: casesDir, out } = guardPaths(options);
  const window = options.window === undefined ? DEFAULT_WINDOW : parseNumber(options.window, 'window', { integer: true, min: 1 });
  const reps = options.reps === undefined ? 1 : parseNumber(options.reps, 'reps', { integer: true, min: 1 });
  const budget = options['claude-budget'] === undefined ? Infinity : parseNumber(options['claude-budget'], 'claude-budget', { min: 0 });
  const fillerTokens = options.filler === undefined ? 0 : parseNumber(options.filler, 'filler', { integer: true, min: 0 });
  const arms = parseArms(options);
  if (fillerTokens && arms.some((a) => a.kind === 'local')) throw new UserError('--filler applies to Claude arms only: the local arm sends the canonical request unchanged');
  const cases = listCases(casesDir, options.case ?? []);
  const commit = (deps.pluginCommit ?? pluginCommit)();
  const readIdentity = deps.pluginIdentity ?? pluginIdentity;
  const startIdentity = readIdentity();
  if (commit.dirty && !options['allow-dirty']) throw new UserError('plugins/ or bench/ has uncommitted changes, so these runs could never be ranked; commit them, or pass --allow-dirty to run anyway');
  const spend = createSpend(budget);
  const claude = spend.call(deps.invokeClaude ?? invokeClaude);
  const log = deps.log ?? ((line) => process.stderr.write(`${line}\n`));
  const readVersion = deps.claudeVersion ?? readCliVersion;
  if (startIdentity.dirty) log('plugins/ has uncommitted changes, so further uncommitted edits to it during this run are not detected');

  const targets = new Map();
  for (const arm of arms.filter((a) => a.kind === 'local')) {
    const { raw, profile } = (deps.readProfile ?? readProfile)(arm.provider);
    if (String(raw.baseUrl).includes('?')) throw new UserError(`provider ${arm.provider}: a baseUrl with a query string cannot be proxied faithfully; the bench refuses it`);
    targets.set(arm, { raw, profile });
  }

  if (arms.some((a) => a.kind === 'claude')) {
    const installed = await readVersion();
    const refusal = installed === null ? null : versionRefusal(out, installed);
    if (refusal) throw new UserError(refusal);
  }

  claimOut(out, { window, plugin: commit, filler: fillerTokens });
  const canonical = {};
  const identity = { start: startIdentity, read: readIdentity };
  try {
    for (const c of cases) canonical[c.id] = await canonicalFor(c, out, window, commit, identity);
  } catch (error) {
    if (!(error instanceof PluginChange)) throw error;
    log(`${error.message}, so nothing runs: a canonical request must come from the plugin code the run began with`);
    return { written: [], spent: spend.spent, uncosted: spend.uncosted, stopped: 'plugin-changed' };
  }
  let synthetic = null;
  const syntheticCanonicals = async () => {
    if (!synthetic) {
      const list = [];
      for (const c of listCases(SYNTHETIC_CASES)) list.push(await canonicalFor(c, join(out, 'synthetic'), window, commit, identity, { compareSaved: false }));
      synthetic = list;
    }
    return synthetic;
  };

  const written = [];
  const stop = (error, where) => {
    const unknownCost = error.kind === 'unknown-cost';
    log(unknownCost ? `${error.message}; stopping ${where}` : `claude budget $${budget} reached; stopping ${where}`);
    return { written, spent: spend.spent, uncosted: spend.uncosted, stopped: stoppedKind(unknownCost ? 'claude-unknown-cost' : 'claude-budget') };
  };
  const unreadable = (arm) => `${arm.label}: ${UNREADABLE_VERSION}, so no Claude arm runs; its cells are recorded as skipped`;
  /** Why the Claude arms stopped: 'claude-cli-version' (another version was read), 'no-cli-version' (a reading was null) or 'plugin-changed' (the plugin code changed during a synthetic capture). */
  let claudeStop = null;
  let pluginChanged = false;
  /** The run's one stop value: a plugin change, else the Claude version stop, else `budgetKind`. */
  function stoppedKind(budgetKind = null) {
    return pluginChanged ? 'plugin-changed' : claudeStop ?? budgetKind;
  }
  /** What differs between the plugin identity read at start and now, or null when nothing does. */
  const identityChange = () => identityDiff(startIdentity, readIdentity());
  /** The arm's gate for CLI `version`: the saved one, or a fresh run (resuming its partial readings). */
  const gateFor = async (arm, version, syntheticCases) => {
    const gatePath = join(out, 'gates', `${fileName(arm.label)}.json`);
    const partialPath = join(out, 'gates', `${fileName(arm.label)}.partial.json`);
    const saved = existsSync(gatePath) ? readJson(gatePath) : null;
    if (saved && saved.cliVersion === version) return saved;
    const call = async (args) => {
      const before = await readVersion();
      if (before !== version) throw new GateVersionChange(version, before);
      const result = await claude({ ...args, label: `the ${arm.label} gate` });
      const during = await readVersion();
      if (during !== version) throw new GateVersionChange(version, during);
      return result;
    };
    const gate = await runGate({ model: arm.model, effort: arm.effort, syntheticCases: await syntheticCases(), call, cliVersion: version, partialPath });
    const after = await readVersion();
    if (after !== version) throw new GateVersionChange(version, after);
    writeJson(gatePath, gate);
    rmSync(partialPath, { force: true });
    return gate;
  };
  arms: for (const arm of arms) {
    if (arm.kind === 'local' && pluginChanged) continue;
    if (arm.kind === 'claude' && claudeStop) continue;
    const armDir = join(out, 'runs', fileName(arm.label));
    let unready = null;
    let gate = null;
    let served = null;
    let identityCheckable = null;
    /** Readies a Claude arm for the installed CLI; returns a stop result, or null to carry on (an arm whose gate did not complete is left `unready`). */
    const prepare = async (version, where) => {
      try {
        gate = await gateFor(arm, version, syntheticCanonicals);
      } catch (error) {
        if (error instanceof BudgetReached) return stop(error, `${where} the ${arm.label} gate`);
        if (error instanceof PluginChange) {
          log(`${error.message}, so the Claude arms stop here: a canonical request must come from the plugin code the run began with`);
          claudeStop = 'plugin-changed';
          return null;
        }
        if (error instanceof GateVersionChange) {
          log(`the Claude CLI changed from ${error.before} to ${error.after ?? 'unreadable'} while the ${arm.label} gate ran; stopping the Claude arms`);
          claudeStop = error.after === null ? 'no-cli-version' : 'claude-cli-version';
          return null;
        }
        log(`${arm.label}: gate did not complete (${error.message}); its cells are recorded as skipped`);
        unready = { status: 'skipped', reason: `claude gate did not complete: ${error.message}` };
        return null;
      }
      unready = gate.pass ? null : { status: 'skipped', reason: `claude gate failed: ${gate.reasons.join('; ')}` };
      return null;
    };
    if (arm.kind === 'claude') {
      const first = await readVersion();
      if (first === null) {
        log(unreadable(arm));
        unready = { status: 'skipped', reason: UNREADABLE_VERSION };
      } else {
        const refusal = versionRefusal(out, first);
        if (refusal) {
          log(`${refusal}; stopping the Claude arms`);
          claudeStop = 'claude-cli-version';
          continue arms;
        }
        const prepared = await prepare(first, 'during');
        if (prepared) return prepared;
        if (claudeStop) continue arms;
      }
    } else {
      ({ window: served, identityCheckable } = await (deps.servedWindow ?? servedWindow)(targets.get(arm).profile, arm.model));
      if (served !== null && served < window) unready = { status: 'unfit', reason: `server window ${served} is below the bench window ${window}` };
    }
    for (const c of cases) {
      for (let rep = 1; rep <= reps; rep += 1) {
        const path = join(armDir, c.id, `${rep}.json`);
        if (existsSync(path)) {
          const kept = readJson(path);
          if (isFinal(kept.status) && kept.canonicalSha === canonical[c.id].sha256) continue;
        }
        const base = { caseId: c.id, rep, arm: arm.label, kind: arm.kind, provider: arm.provider ?? 'claude', window, canonicalSha: canonical[c.id].sha256, plugin: commit, at: new Date().toISOString() };
        let record;
        let version = null;
        let skipped = unready;
        if (arm.kind === 'claude' && !unready) {
          version = await readVersion();
          if (version === null) {
            log(unreadable(arm));
            skipped = { status: 'skipped', reason: UNREADABLE_VERSION };
          } else if (version !== gate.cliVersion) {
            log(`${versionRefusal(out, version) ?? `the Claude CLI changed from ${gate.cliVersion} to ${version} during the run`}; stopping the Claude arms`);
            claudeStop = 'claude-cli-version';
            continue arms;
          }
        }
        if (skipped) {
          record = { ...base, status: skipped.status, readable: false, findings: [], reason: skipped.reason };
        } else if (arm.kind === 'local') {
          const changed = identityChange();
          if (changed) {
            log(`${changed} changed since the run started, so the local arms stop here: a cell must run the plugin code the run began with`);
            pluginChanged = true;
            continue arms;
          }
          const { raw, profile } = targets.get(arm);
          const cell = await (deps.localCell ?? localCell)({ c, canonical: canonical[c.id], upstream: profile, raw, model: arm.model, effort: arm.effort, window, identityCheckable });
          const changedDuring = identityChange();
          if (changedDuring) {
            log(`${changedDuring} changed while a local cell ran, so the local arms stop here and that cell is not kept: a cell must run the plugin code the run began with`);
            pluginChanged = true;
            continue arms;
          }
          record = { ...base, servedWindow: served, identityCheckable, ...cell };
        } else {
          const [system, user] = canonical[c.id].messages;
          const prefix = fillerTokens ? filler(fillerTokens) : '';
          let result;
          try {
            result = await claude({ system: system.content, user: prefix + user.content, model: arm.model, effort: arm.effort, label: `${arm.label}/${c.id}/${rep}` });
          } catch (error) {
            if (error instanceof BudgetReached) return stop(error, `before ${arm.label} ${c.id} #${rep}`);
            throw error;
          }
          const after = await readVersion();
          if (after === null || after !== version) {
            log(`the Claude CLI changed from ${version} to ${after ?? 'unreadable'} during a Claude call, so that call is not kept and the Claude arms stop here`);
            claudeStop = after === null ? 'no-cli-version' : 'claude-cli-version';
            continue arms;
          }
          record = { ...base, filler: fillerTokens, ...claudeRecord({ call: result, model: arm.model, effort: arm.effort, oMin: gate.oMin, cliVersion: version }) };
        }
        writeJson(path, record);
        written.push(record);
        log(`${arm.label} ${c.id} #${rep}: ${record.status}${record.readable ? '' : ' (unreadable)'}`);
      }
    }
  }
  return { written, spent: spend.spent, uncosted: spend.uncosted, stopped: stoppedKind() };
}

async function main(argv) {
  assertHooksEnabled();
  const result = await runBench(parseFlags(argv, REVIEW_BENCH_SPEC));
  process.stdout.write(`${JSON.stringify({ written: result.written.length, spentUsd: Number(result.spent.toFixed(4)), uncostedCalls: result.uncosted, stopped: result.stopped })}\n`);
}

if (isMainModule(import.meta.url)) {
  runCli(() => main(process.argv.slice(2)));
}
