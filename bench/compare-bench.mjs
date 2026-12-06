// Judges a review-bench run and writes its report.
//
//   node bench/compare-bench.mjs --cases DIR --out DIR [--judge-budget USD]
//     [--inertness FILLER_OUT_DIR] [--exclude ARM ...]
//
// Set DISABLE_AUTOUPDATER=1 for the whole of a benchmark run (this and
// review-bench.mjs), so the Claude CLI does not update mid-run.
//
// Arms are ranked on the cases every ranked arm has a scored run of; --exclude
// drops an arm (repeatable) so one sparse arm cannot shrink that set. Records
// whose canonical input is not the one saved in `<out>/canonical/` are refused.
//
// Judgments are saved per record and judge, so a re-run only pays for what is
// new or what changed. Items the two judges split on are listed in
// `<out>/disagreements.json` with the key to rule under in
// `<cases>/rulings.json`. With --inertness, each Claude arm also run with
// --filler into that directory is checked and labelled when confounded; its
// splits are listed there too, ruled under a `filler:` key.
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { UserError } from '../plugins/oai/scripts/lib/errors.mjs';
import { parseNumber } from '../plugins/oai/scripts/lib/parse-number.mjs';
import { fileName, parseFlags, readJson, runCli, writeJson } from './lib/bench-io.mjs';
import { assertLikeForLike, formatCost, inertness, minorityFiles, renderReport } from './lib/bench-report.mjs';
import { loadCase } from './lib/case-schema.mjs';
import { invokeClaude, readCliVersion } from './lib/claude-arm.mjs';
import { fingerprint, JUDGES, judgeRecord, judgeVersionsUsed, loadRulings, outcomes, recordKey, rulingKey } from './lib/judge.mjs';
import { isMainModule } from './lib/main-module.mjs';
import { assertHooksEnabled, guardPaths } from './lib/path-guard.mjs';
import { createSpend } from './lib/spend.mjs';
import { isScored } from './lib/status.mjs';

const COMPARE_BENCH_SPEC = { valueFlags: ['cases', 'out', 'judge-budget', 'inertness'], booleanFlags: [], repeatableFlags: ['exclude'] };

const subdirs = (p) => readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);

/** Every run record under `<out>/runs`; stray files are ignored. */
function loadRecords(out) {
  const root = join(out, 'runs');
  if (!existsSync(root)) return [];
  const records = [];
  for (const arm of subdirs(root)) {
    for (const caseId of subdirs(join(root, arm))) {
      const dir = join(root, arm, caseId);
      for (const f of readdirSync(dir, { withFileTypes: true })) {
        if (f.isFile() && f.name.endsWith('.json')) records.push(readJson(join(dir, f.name)));
      }
    }
  }
  return records;
}

/** Where record `r`'s judgment is saved under `out`. */
const judgmentPath = (out, r) => join(out, 'judgments', fileName(r.arm), r.caseId, `${r.rep}.json`);

/** Refuses a record made on a canonical input other than the one saved beside it. */
function assertCanonicalCurrent(records, out) {
  const stale = new Set();
  const saved = new Map();
  for (const r of records) {
    if (!saved.has(r.caseId)) {
      const path = join(out, 'canonical', `${r.caseId}.json`);
      saved.set(r.caseId, existsSync(path) ? readJson(path).sha256 : null);
    }
    if (r.canonicalSha !== saved.get(r.caseId)) stale.add(r.caseId);
  }
  if (stale.size) throw new UserError(`refusing to rank records made on a canonical input other than the one saved in ${join(out, 'canonical')} (cases: ${[...stale].sort().join(', ')}); remove those records and re-run review-bench to redo them`);
}

/** The records minus those of the excluded arms; an arm no record carries is refused. */
function withoutArms(records, exclude) {
  const arms = new Set(records.map((r) => r.arm));
  const unknown = exclude.filter((a) => !arms.has(a));
  if (unknown.length) throw new UserError(`--exclude names no arm in the records: ${unknown.join(', ')} (arms: ${[...arms].sort().join(', ')})`);
  return records.filter((r) => !exclude.includes(r.arm));
}

/**
 * Judges each scored record, or with `judging` false only reads what is saved.
 * Each judge's CLI version is read (`readVersion`) before its call. `halt`
 * is shared across calls: `halt.causes` collects each cause seen, in first-seen
 * order without duplicates, and once judging stops on a CLI version change or
 * an unreadable version no further call is made.
 */
async function judgeAll(records, out, cases, { call, log, readVersion, judging, installedVersion, halt }) {
  const judgments = {};
  for (const r of records.filter((x) => isScored(x.status))) {
    const path = judgmentPath(out, r);
    const previous = existsSync(path) ? readJson(path) : null;
    if (!judging || halt.causes.includes('claude-cli-version') || halt.causes.includes('no-cli-version')) {
      judgments[recordKey(r)] = previous;
      continue;
    }
    const j = await judgeRecord(r, cases[r.caseId].keys, { call, previous, readVersion, installedVersion });
    writeJson(path, j);
    const failures = Object.values(j.failures);
    for (const cause of [failures.length ? 'no-readable-verdict' : null, j.stopped ?? null]) {
      if (cause && !halt.causes.includes(cause)) halt.causes.push(cause);
    }
    if (!j.complete) log(`${recordKey(r)} not fully judged: ${[...failures, ...(j.stopped ? [`judging stopped (${j.stopMessage})`] : [])].join('; ')}`);
    judgments[recordKey(r)] = j;
  }
  return judgments;
}

/**
 * Refuses, before any judge call, a run that would pay into a mix of CLI
 * versions: when some scored record would call a judge (it has findings and
 * a judge's verdict is missing under its current fingerprint) and the saved
 * verdicts under current fingerprints, complete or not, were made by a CLI
 * other than the installed one, the judgment files to delete are named. With
 * a judge budget of 0 nothing would be called, so nothing is refused here.
 */
function assertNoMixedJudging(sets, installedCliVersion, limit) {
  let wouldCall = false;
  const byVersion = new Map([[installedCliVersion, []]]);
  for (const { records, cases, out } of sets) {
    for (const r of records.filter((x) => isScored(x.status))) {
      const findings = r.findings ?? [];
      const path = judgmentPath(out, r);
      const saved = existsSync(path) ? readJson(path) : null;
      const current = saved?.fingerprint === fingerprint(cases[r.caseId].keys, findings);
      if (limit > 0 && findings.length && JUDGES.some((m) => !(current && saved.judges?.[m]))) wouldCall = true;
      if (!current || !findings.length) continue;
      for (const v of new Set(Object.keys(saved.judges ?? {}).map((m) => saved.judgeVersions?.[m] ?? 'unknown'))) {
        if (!byVersion.has(v)) byVersion.set(v, []);
        byVersion.get(v).push(path);
      }
    }
  }
  if (!wouldCall || byVersion.size < 2) return;
  const { text } = minorityFiles(byVersion, installedCliVersion);
  throw new UserError(`refusing to judge: some records still need a judge call, and the saved verdicts were made by more than one CLI version (${[...byVersion.keys()].sort().join(', ')}); delete the judgments not made by ${installedCliVersion} (${text}) to re-judge them under ${installedCliVersion}, or run with the CLI that made them`);
}

/** Refuses to rank when the verdicts in use were made by more than one CLI version, naming the files to delete. */
function assertJudgeVersions(sets, installedCliVersion) {
  const byVersion = new Map();
  for (const { records, cases, judgments, out } of sets) {
    for (const r of records.filter((x) => isScored(x.status))) {
      const judgment = judgments[recordKey(r)];
      if (judgment?.fingerprint !== fingerprint(cases[r.caseId].keys, r.findings ?? [])) continue;
      for (const v of new Set(judgeVersionsUsed(r, judgment))) {
        if (!byVersion.has(v)) byVersion.set(v, []);
        byVersion.get(v).push(judgmentPath(out, r));
      }
    }
  }
  if (byVersion.size > 1) {
    const { kept, text } = minorityFiles(byVersion, installedCliVersion);
    throw new UserError(`refusing to rank: the judge verdicts were made by more than one CLI version (${[...byVersion.keys()].sort().join(', ')}); delete the judgments not made by ${kept} (${text}) and re-run to re-judge them`);
  }
}

function splitsOf(records, cases, judgments, rulings, prefix) {
  const list = [];
  for (const r of records) {
    const keys = cases[r.caseId].keys;
    for (const { key, outcome } of outcomes(r, keys, judgments[recordKey(r)], rulings, prefix)) {
      if (outcome === 'split') list.push({ rulingKey: rulingKey(r, keys, prefix), key: key.id, summary: key.summary, judges: judgments[recordKey(r)].matches[key.id], findings: r.findings });
    }
  }
  return list;
}

const casesFor = (records, casesDir, known = {}) => {
  const out = { ...known };
  for (const id of new Set(records.map((r) => r.caseId))) out[id] ??= loadCase(join(casesDir, id));
  return out;
};

/** Judges what is new, writes the disagreements and the report, returns the report. */
export async function compareBench(options, deps = {}) {
  const { cases: casesDir, out } = guardPaths(options);
  const limit = options['judge-budget'] === undefined ? Infinity : parseNumber(options['judge-budget'], 'judge-budget', { min: 0 });
  const spend = createSpend(limit);
  const log = deps.log ?? ((line) => process.stderr.write(`${line}\n`));
  const call = spend.call(deps.invokeClaude ?? invokeClaude);
  const exclude = options.exclude ?? [];
  const loaded = loadRecords(out);
  if (!loaded.length) throw new UserError(`no run records under ${join(out, 'runs')}`);
  const records = withoutArms(loaded, exclude);
  if (!records.length) throw new UserError('--exclude leaves no records to report');
  assertCanonicalCurrent(records, out);
  const readVersion = deps.claudeVersion ?? readCliVersion;
  const installedCliVersion = await readVersion();
  const judging = installedCliVersion !== null;
  if (!judging) log('claude --version could not be read, so nothing is judged; saved judgments are used as they are');
  assertLikeForLike(records, { installedCliVersion });
  let fillerOut = null;
  let fillerRecords = [];
  if (options.inertness) {
    fillerOut = guardPaths({ inertness: options.inertness }, { flags: ['inertness'] }).inertness;
    fillerRecords = loadRecords(fillerOut).filter((r) => !exclude.includes(r.arm));
    assertCanonicalCurrent(fillerRecords, fillerOut);
    assertLikeForLike([...records, ...fillerRecords], { allowDiffer: ['filler'], installedCliVersion });
  }

  const cases = casesFor(records, casesDir);
  const rulings = loadRulings(casesDir);
  const fillerCases = fillerOut ? casesFor(fillerRecords, casesDir, cases) : cases;
  if (judging) assertNoMixedJudging([{ records, cases, out }, ...(fillerOut ? [{ records: fillerRecords, cases: fillerCases, out: fillerOut }] : [])], installedCliVersion, limit);
  const halt = { causes: judging ? [] : ['no-cli-version'] };
  const judgeOptions = { call, log, readVersion, judging, installedVersion: installedCliVersion, halt };
  const judgments = await judgeAll(records, out, cases, judgeOptions);
  const fillerJudgments = fillerOut ? await judgeAll(fillerRecords, fillerOut, fillerCases, judgeOptions) : {};
  assertJudgeVersions([{ records, cases, judgments, out }, { records: fillerRecords, cases: fillerCases, judgments: fillerJudgments, out: fillerOut }], installedCliVersion);
  const disagreements = splitsOf(records, cases, judgments, rulings, '');
  writeJson(join(out, 'disagreements.json'), disagreements);

  const confounded = [];
  const inertnessUndecided = [];
  if (fillerOut) {
    const fillerSplits = splitsOf(fillerRecords, fillerCases, fillerJudgments, rulings, 'filler:');
    writeJson(join(fillerOut, 'disagreements.json'), fillerSplits);
    disagreements.push(...fillerSplits);
    const checks = {};
    for (const arm of new Set(records.filter((r) => r.kind === 'claude').map((r) => r.arm))) {
      checks[arm] = inertness(
        records.filter((r) => r.arm === arm),
        fillerRecords.filter((r) => r.arm === arm),
        { cases, judgments, rulings },
        { cases: fillerCases, judgments: fillerJudgments, rulings, rulingPrefix: 'filler:' },
      );
      if (checks[arm].confounded) confounded.push(arm);
      if (!checks[arm].decided) inertnessUndecided.push(arm);
    }
    writeJson(join(out, 'inertness.json'), checks);
  }

  const report = renderReport(records, { cases, judgments, rulings, confounded, inertnessUndecided, installedCliVersion, judgingStopped: halt.causes });
  writeFileSync(join(out, 'report.md'), `${report}\n`);
  return { report, spent: spend.spent, uncosted: spend.uncosted, disagreements: disagreements.length, stopped: halt.causes };
}

/** The line printed after the report: what judging cost and how many splits await a ruling. */
export function judgingSummary({ spent, uncosted, disagreements }) {
  const unknown = uncosted ? ` (a lower bound: ${uncosted} call(s) reported no cost)` : '';
  return `Judging cost $${formatCost(spent)}${unknown}; ${disagreements} split judgment(s) await a ruling.`;
}

async function main(argv) {
  assertHooksEnabled();
  const result = await compareBench(parseFlags(argv, COMPARE_BENCH_SPEC));
  process.stdout.write(`${result.report}\n\n${judgingSummary(result)}\n`);
}

if (isMainModule(import.meta.url)) {
  runCli(() => main(process.argv.slice(2)));
}
