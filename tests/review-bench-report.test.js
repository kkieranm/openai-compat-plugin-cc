// Judging and the report: a key item counts only when both judges agree, the
// headline counts fix-commit keys only, known non-defects raised count as false
// findings, only identical cells are scored, and unlike records are refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { compareBench, judgingSummary } from '../bench/compare-bench.mjs';
import { fileName } from '../bench/lib/bench-io.mjs';
import { localRecord } from '../bench/lib/local-arm.mjs';
import { assertLikeForLike, commonCaseSet, formatCost, inertness, likeForLike, renderReport, tabulate } from '../bench/lib/bench-report.mjs';
import { combine, fingerprint, judgeRecord, judgeVersionsUsed, parseVerdict, rulingKey } from '../bench/lib/judge.mjs';
import { BudgetReached, createSpend } from '../bench/lib/spend.mjs';
import { STATUS } from '../bench/lib/status.mjs';
import { SYNTHETIC_CASES } from '../bench/review-bench.mjs';
import { tempDir } from './helpers.mjs';

const CLI = async () => '2.1.0';

const KEYS = [
  { id: 'fixed-bug', source: 'fix-commit', file: 'a.js', summary: 'bug proved by a fix commit' },
  { id: 'review-bug', source: 'review-fixed', file: 'a.js', summary: 'bug a review stage caught' },
  { id: 'not-a-bug', source: 'review-dismissed', file: 'a.js', summary: 'concern a review stage dismissed' },
];
const CASES = { c1: { id: 'c1', keys: KEYS } };
const FINDINGS = [{ file: 'a.js', line: 1, summary: 'x' }, { file: 'a.js', line: 2, summary: 'y' }];

const record = (over = {}) => ({ arm: 'm', kind: 'local', provider: 'p', caseId: 'c1', rep: 1, window: 61696, plugin: { sha: 's', dirty: false }, canonicalSha: 'canon', status: 'identical', readable: true, findings: FINDINGS, totalMs: 2000, ...over });
const judged = (matches, keys = KEYS, findings = FINDINGS) => ({ complete: true, fingerprint: fingerprint(keys, findings), matches: Object.fromEntries(Object.entries(matches).map(([k, v]) => [k, Array.isArray(v) ? v : [v, v]])) });

test('a judge reply is read leniently but must name a real finding for every key', () => {
  assert.deepEqual(parseVerdict('Here: {"matches": {"fixed-bug": 1, "review-bug": null, "not-a-bug": null}}', KEYS, 2), { 'fixed-bug': 1, 'review-bug': null, 'not-a-bug': null });
  assert.equal(parseVerdict('{"matches": {"fixed-bug": 5}}', KEYS, 2), null);
  assert.equal(parseVerdict('no json at all', KEYS, 2), null);
});

test('a brace in the judge\'s prose before the verdict does not hide it', () => {
  const reply = 'Matching on the { and } of each finding, my verdict: {"matches": {"fixed-bug": 0, "review-bug": null, "not-a-bug": null}}';
  assert.deepEqual(parseVerdict(reply, KEYS, 2), { 'fixed-bug': 0, 'review-bug': null, 'not-a-bug': null });
  assert.deepEqual(parseVerdict('Keys use { for objects. {"matches": {"fixed-bug": 1, "review-bug": null, "not-a-bug": null}}', KEYS, 2), { 'fixed-bug': 1, 'review-bug': null, 'not-a-bug': null });
});

test('an item is a hit only when both judges found it; a split waits for a ruling', () => {
  assert.equal(combine(0, 0, undefined), 'hit');
  assert.equal(combine(null, null, undefined), 'miss');
  assert.equal(combine(0, null, undefined), 'split');
  assert.equal(combine(null, 0, true), 'hit');
  assert.equal(combine(0, null, false), 'miss');
});

test('a verdict must be a non-array object with an own entry for every key', () => {
  assert.equal(parseVerdict('{"matches": [0, 1, 2]}', KEYS, 2), null);
  assert.equal(parseVerdict('{"matches": {"fixed-bug": 0, "review-bug": null}}', KEYS, 2), null, 'a missing key is not a miss');
  const proto = [{ id: 'constructor', source: 'fix-commit', file: 'a.js', summary: 's' }];
  assert.equal(parseVerdict('{"matches": {}}', proto, 2), null, 'an inherited member is not an entry');
  assert.deepEqual(parseVerdict('{"matches": {"constructor": null}}', proto, 2), { constructor: null });
});

test('a malformed verdict is asked for again, not read as misses', async () => {
  const replies = ['{"matches": {"fixed-bug": 0}}', '{"matches": {"fixed-bug": 0, "review-bug": null, "not-a-bug": null}}'];
  const call = async () => ({ status: 0, json: { result: replies.shift() ?? replies[0], total_cost_usd: 0 } });
  const j = await judgeRecord(record(), KEYS, { call, judges: ['one'] });
  assert.equal(j.complete, true);
  assert.equal(j.judges.one['fixed-bug'], 0);
});

test('a finding\'s own index cannot change its number in the judge prompt', async () => {
  const seen = [];
  const findings = [{ file: 'a.js', line: 1, summary: 'x', index: 7 }, { file: 'a.js', line: 2, summary: 'y' }];
  const call = async ({ user }) => { seen.push(user); return { status: 0, json: { result: JSON.stringify({ matches: { 'fixed-bug': 1, 'review-bug': null, 'not-a-bug': null } }), total_cost_usd: 0 } }; };
  await judgeRecord(record({ findings }), KEYS, { call, judges: ['one'] });
  const prompt = JSON.parse(seen[0].split('FINDINGS:\n')[1]);
  assert.deepEqual(prompt.map((f) => f.index), [0, 1]);
});

test('the judgment fingerprint covers the rubric and the ruling key does not', () => {
  const ruled = rulingKey(record(), KEYS).split('@')[1];
  assert.notEqual(fingerprint(KEYS, FINDINGS), ruled, 'the fingerprint adds the rubric to what the ruling key hashes');
  assert.equal(rulingKey(record(), KEYS), rulingKey(record(), KEYS), 'the ruling key is stable');
});

test('a judge call that throws mid-record keeps the verdict already paid for', async () => {
  let calls = 0;
  const call = async () => {
    calls += 1;
    if (calls === 2) throw new Error('child died');
    return { status: 0, json: { result: JSON.stringify({ matches: { 'fixed-bug': 0, 'review-bug': null, 'not-a-bug': null } }), total_cost_usd: 0 } };
  };
  const j = await judgeRecord(record(), KEYS, { call, judges: ['one', 'two'] });
  assert.equal(j.complete, false);
  assert.equal(j.stopped, 'judge-call-failed');
  assert.deepEqual(j.judges.one, { 'fixed-bug': 0, 'review-bug': null, 'not-a-bug': null });
  assert.equal(j.judges.two, undefined);
});

test('two judges naming different findings are a split, and a ruling settles it', () => {
  assert.equal(combine(0, 1, undefined), 'split');
  assert.equal(combine(1, 0, undefined), 'split');
  assert.equal(combine(2, 2, undefined), 'hit');
  assert.equal(combine(0, 1, true), 'hit');
  assert.equal(combine(0, 1, false), 'miss');
});

test('judgeRecord asks both judges blind and records each one\'s matches', async () => {
  const seen = [];
  const spend = createSpend();
  const call = spend.call(async ({ model, user }) => {
    seen.push({ model, user });
    const m = model.includes('opus') ? { 'fixed-bug': 0, 'review-bug': 1, 'not-a-bug': null } : { 'fixed-bug': 0, 'review-bug': null, 'not-a-bug': null };
    return { status: 0, json: { result: JSON.stringify({ matches: m }), total_cost_usd: 0.5 } };
  });
  const j = await judgeRecord(record({ arm: 'secret-arm-label', provider: 'secret-provider', servedModel: 'secret-model' }), KEYS, { call });
  assert.equal(seen.length, 2);
  assert.ok(seen.every((s) => !/secret-/.test(s.user)));
  assert.deepEqual(j.matches['review-bug'], [1, null]);
  assert.equal(spend.spent, 1);
  assert.equal(j.complete, true);
});

test('a spend tracker refuses each call once its limit is reached and adds what a call cost', async () => {
  const spend = createSpend(1);
  const call = spend.call(async () => ({ json: { total_cost_usd: 0.6 } }));
  await call({});
  await call({});
  assert.equal(spend.spent, 1.2);
  await assert.rejects(call({}), BudgetReached);
  assert.equal(createSpend(0).limit, 0);
  await assert.rejects(createSpend(0).call(async () => ({}))({}), BudgetReached);
  const free = createSpend();
  await free.call(async () => ({ json: null }))({});
  assert.equal(free.spent, 0);
});

test('the headline counts fix-commit keys only; all keys counts every defect', () => {
  const [row] = tabulate([record()], { cases: CASES, judgments: { 'm/c1/1': judged({ 'fixed-bug': null, 'review-bug': 0, 'not-a-bug': null }) } });
  assert.deepEqual(row.headline, [0, 1]);
  assert.deepEqual(row.all, [1, 2]);
});

test('raising a known non-defect is a false finding, not a bug found', () => {
  const [row] = tabulate([record()], { cases: CASES, judgments: { 'm/c1/1': judged({ 'fixed-bug': 0, 'review-bug': null, 'not-a-bug': 1 }) } });
  assert.equal(row.falseFindings, 1);
  assert.deepEqual(row.all, [1, 2]);
});

test('only identical cells are scored; the rest are counted beside the table', () => {
  const rows = tabulate([record(), record({ rep: 2, status: 'retried' }), record({ rep: 3, status: 'unfit', findings: [] })], { cases: CASES, judgments: { 'm/c1/1': judged({ 'fixed-bug': 0, 'review-bug': null, 'not-a-bug': null }), 'm/c1/2': judged({ 'fixed-bug': 0, 'review-bug': 0, 'not-a-bug': null }) } });
  assert.equal(rows[0].scored, 1);
  assert.deepEqual(rows[0].all, [1, 2]);
  assert.deepEqual(rows[0].byStatus, { identical: 1, retried: 1, unfit: 1 });
});

test('no status but identical is scored, even when its review found every defect', () => {
  for (const status of Object.keys(STATUS).filter((s) => s !== 'identical')) {
    const rows = tabulate([record(), record({ rep: 2, status })], { cases: CASES, judgments: { 'm/c1/1': judged({ 'fixed-bug': null, 'review-bug': null, 'not-a-bug': null }), 'm/c1/2': judged({ 'fixed-bug': 0, 'review-bug': 0, 'not-a-bug': null }) } });
    assert.equal(rows[0].scored, 1, status);
    assert.deepEqual(rows[0].all, [0, 2], status);
  }
});

test('records run differently are refused rather than ranked', () => {
  assert.deepEqual(likeForLike([record(), record({ arm: 'n' })]), []);
  assert.ok(likeForLike([record(), record({ arm: 'n', window: 32768 })]).some((p) => /windows differ/.test(p)));
  assert.ok(likeForLike([record(), record({ arm: 'n', plugin: { sha: 't', dirty: false } })]).some((p) => /plugin commits differ/.test(p)));
  assert.deepEqual(likeForLike([record(), record({ arm: 'n', caseId: 'c2' })]), [], 'arms run on different cases are ranked on the cases they share');
  assert.ok(likeForLike([record(), record({ filler: 600 })]).some((p) => /--filler/.test(p)));
  assert.deepEqual(likeForLike([record(), record({ filler: 600 })], { allowDiffer: ['filler'] }), []);
  assert.ok(likeForLike([record(), record({ window: 1 })], { allowDiffer: ['filler', 'cells'] }).some((p) => /windows differ/.test(p)));
  assert.throws(() => assertLikeForLike([record(), record({ window: 1 })]), /refusing to rank records that were not run the same way:\n- context windows differ/);
  assert.throws(() => renderReport([record(), record({ arm: 'n', window: 1 })], { cases: CASES, judgments: {} }), /refusing to rank/);
});

test('the report ranks by the headline and labels plain-language columns', () => {
  const recs = [record({ arm: 'weak' }), record({ arm: 'strong' })];
  const md = renderReport(recs, { cases: CASES, judgments: { 'weak/c1/1': judged({ 'fixed-bug': null, 'review-bug': 0, 'not-a-bug': null }), 'strong/c1/1': judged({ 'fixed-bug': 0, 'review-bug': null, 'not-a-bug': null }) } });
  assert.ok(md.indexOf('| `strong`') < md.indexOf('| `weak`'));
  assert.match(md, /Bugs found \(fix-commit keys\)/);
  assert.match(md, /Response time \(median \/ p90, s\)/);
});

test('an arm whose filler-run score moves beyond its repeat spread is confounded', () => {
  const ctx = (hits) => ({ cases: CASES, judgments: Object.fromEntries(hits.map((h, i) => [`m/c1/${i + 1}`, judged({ 'fixed-bug': h ? 0 : null, 'review-bug': null, 'not-a-bug': null })])) });
  const base = [record({ rep: 1 }), record({ rep: 2 })];
  assert.equal(inertness(base, base, ctx([true, true]), ctx([false, false])).confounded, true);
  assert.equal(inertness(base, base, ctx([true, false]), ctx([true, true])).confounded, false);
});

test('the inertness check compares the plain and filler runs on the cases the filler run scored', () => {
  const j = (hit) => judged({ 'fixed-bug': hit ? 0 : null, 'review-bug': null, 'not-a-bug': null });
  const CASES2 = { c1: { id: 'c1', keys: KEYS }, c2: { id: 'c2', keys: KEYS } };
  const base = [record({ rep: 1 }), record({ rep: 2 }), record({ rep: 1, caseId: 'c2' }), record({ rep: 2, caseId: 'c2' })];
  const filler = [record({ rep: 1 })];
  const baseJudgments = { 'm/c1/1': j(true), 'm/c1/2': j(true), 'm/c2/1': j(false), 'm/c2/2': j(false) };
  const same = inertness(base, filler, { cases: CASES2, judgments: baseJudgments }, { cases: CASES2, judgments: { 'm/c1/1': j(true) }, rulingPrefix: 'filler:' });
  assert.equal(same.confounded, false, 'the case the filler run skipped does not move the base score');
  assert.equal(same.shift, 0);
});

const judgeCall = (by) => async ({ model }) => ({ status: 0, json: { result: JSON.stringify({ matches: by(model) }), total_cost_usd: 1 } });

/** A judge that counts its calls; `by` maps a model to its matches. */
function countingJudge(by = () => ({ 'off-by-one': 0 })) {
  const judge = { calls: 0, call: async (a) => { judge.calls += 1; return judgeCall(by)(a); } };
  return judge;
}

const canonicalDir = (out) => {
  mkdirSync(join(out, 'canonical'), { recursive: true });
  return join(out, 'canonical');
};

function benchDirs(records) {
  const cases = tempDir('oai-cb-cases-');
  const out = tempDir('oai-cb-out-');
  cpSync(join(SYNTHETIC_CASES, 'off-by-one'), join(cases, 'off-by-one'), { recursive: true });
  for (const r of records) {
    writeFileSync(join(canonicalDir(out), `${r.caseId}.json`), JSON.stringify({ sha256: r.canonicalSha }));
    const dir = join(out, 'runs', fileName(r.arm), r.caseId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${r.rep}.json`), JSON.stringify(r));
  }
  return { cases, out };
}

test('compareBench judges, lists splits for a ruling, and writes the report end to end', async () => {
  const rec = record({ caseId: 'off-by-one' });
  const { cases, out } = benchDirs([rec]);
  const call = async ({ model }) => ({ status: 0, json: { result: JSON.stringify({ matches: { 'off-by-one': model.includes('opus') ? 0 : null } }), total_cost_usd: 0.1 } });
  const first = await compareBench({ cases, out }, { claudeVersion: CLI, invokeClaude: call, log: () => {} });
  assert.equal(first.disagreements, 1);
  assert.ok(existsSync(join(out, 'report.md')));
  const caseKeys = JSON.parse(readFileSync(join(cases, 'off-by-one', 'case.json'), 'utf8')).keys;
  const disagreements = JSON.parse(readFileSync(join(out, 'disagreements.json'), 'utf8'));
  assert.equal(disagreements[0].rulingKey, rulingKey(rec, caseKeys));
  writeFileSync(join(cases, 'rulings.json'), JSON.stringify({ [disagreements[0].rulingKey]: { 'off-by-one': true } }));
  const second = await compareBench({ cases, out }, { claudeVersion: CLI, invokeClaude: async () => { throw new Error('judged twice'); }, log: () => {} });
  assert.equal(second.disagreements, 0);
  assert.match(readFileSync(join(out, 'report.md'), 'utf8'), /\| `m` \| p \| — \| 1 \/ 1 \|/);
});

test('arms whose names differ only in punctuation are judged and reported apart', async () => {
  const recs = [record({ arm: 'lms:qwen/coder', caseId: 'off-by-one' }), record({ arm: 'lms:qwen_coder', caseId: 'off-by-one' })];
  const d = benchDirs(recs);
  const judge = countingJudge();
  const { report } = await compareBench(d, { claudeVersion: CLI, invokeClaude: judge.call, log: () => {} });
  assert.equal(judge.calls, 4);
  assert.match(report, /`lms:qwen\/coder`/);
  assert.match(report, /`lms:qwen_coder`/);
});

test('a stray file among the runs is ignored', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' })]);
  writeFileSync(join(d.out, 'runs', '.DS_Store'), '');
  await compareBench(d, { claudeVersion: CLI, invokeClaude: judgeCall(() => ({ 'off-by-one': 0 })), log: () => {} });
});

test('the judge budget is a number, checked before every call', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' }), record({ caseId: 'off-by-one', rep: 2 })]);
  await assert.rejects(compareBench({ ...d, 'judge-budget': 'abc' }, { claudeVersion: CLI, log: () => {} }), /--judge-budget must be a number/);
  const judge = countingJudge();
  const { report, spent } = await compareBench({ ...d, 'judge-budget': '1' }, { claudeVersion: CLI, invokeClaude: judge.call, log: () => {} });
  assert.equal(judge.calls, 1);
  assert.equal(spent, 1);
  assert.match(report, /not yet judged \([^)]*the judge budget was reached[^)]*\)/);
  assert.doesNotMatch(report, /split between the judges/);
});

test('a judge that gives no readable verdict leaves the record unjudged without losing the other verdict', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' })]);
  const asked = [];
  const call = async ({ model }) => { asked.push(model); return model.includes('sonnet') ? { status: 0, json: { result: 'nope', total_cost_usd: 1 } } : judgeCall(() => ({ 'off-by-one': 0 }))({ model }); };
  const first = await compareBench(d, { claudeVersion: CLI, invokeClaude: call, log: () => {} });
  assert.match(first.report, /not yet judged/);
  asked.length = 0;
  await compareBench(d, { claudeVersion: CLI, invokeClaude: judgeCall(() => ({ 'off-by-one': 0 })), log: () => {} });
  const again = [];
  await compareBench(d, { claudeVersion: CLI, invokeClaude: async (a) => { again.push(a.model); return judgeCall(() => ({ 'off-by-one': 0 }))(a); }, log: () => {} });
  assert.deepEqual(again, []);
});

test('a saved judgment made on other keys or findings is redone', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' })]);
  await compareBench(d, { claudeVersion: CLI, invokeClaude: judgeCall(() => ({ 'off-by-one': 0 })), log: () => {} });
  const casePath = join(d.cases, 'off-by-one', 'case.json');
  const c = JSON.parse(readFileSync(casePath, 'utf8'));
  c.keys.push({ id: 'second', source: 'fix-commit', file: 'sum.js', summary: 'another defect' });
  writeFileSync(casePath, JSON.stringify(c));
  const judge = countingJudge(() => ({ 'off-by-one': 0, second: 1 }));
  const { report } = await compareBench(d, { claudeVersion: CLI, invokeClaude: judge.call, log: () => {} });
  assert.equal(judge.calls, 2);
  assert.match(report, /\| 2 \/ 2 \|/);
});

test('unlike runs are refused before any judge is paid', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' }), record({ arm: 'n', caseId: 'off-by-one', window: 100 })]);
  await assert.rejects(compareBench(d, { claudeVersion: CLI, invokeClaude: async () => { throw new Error('paid'); }, log: () => {} }), /refusing to rank/);
});

test('filler-run splits are listed for a ruling under a filler key', async () => {
  const base = benchDirs([record({ arm: 'c', kind: 'claude', caseId: 'off-by-one' }), record({ arm: 'c', kind: 'claude', caseId: 'off-by-one', rep: 2 })]);
  const filler = benchDirs([record({ arm: 'c', kind: 'claude', caseId: 'off-by-one', findings: [{ file: 'sum.js', line: 3, summary: 'other wording' }] })]);
  const call = async ({ model, user }) => judgeCall(() => ({ 'off-by-one': user.includes('other wording') && model.includes('sonnet') ? null : 0 }))({ model });
  const r = await compareBench({ ...base, inertness: filler.out }, { invokeClaude: call, claudeVersion: CLI, log: () => {} });
  const listed = JSON.parse(readFileSync(join(filler.out, 'disagreements.json'), 'utf8'));
  assert.equal(listed.length, 1);
  assert.match(listed[0].rulingKey, /^filler:c\/off-by-one\/1@/);
  assert.equal(r.disagreements, 1);
  assert.match(r.report, /inertness check for `c` is undecided/);
});

test('a finding that matched a defect is not also counted as raising a known non-defect', () => {
  const [row] = tabulate([record()], { cases: CASES, judgments: { 'm/c1/1': judged({ 'fixed-bug': 0, 'review-bug': null, 'not-a-bug': 0 }) } });
  assert.deepEqual(row.headline, [1, 1]);
  assert.equal(row.falseFindings, 0);
});

test('one judge cannot cancel a false finding both judges confirmed', () => {
  const [row] = tabulate([record()], { cases: CASES, judgments: { 'm/c1/1': judged({ 'fixed-bug': [0, 1], 'review-bug': null, 'not-a-bug': 0 }) } });
  assert.equal(row.splits, 1, 'two different findings are a split');
  assert.equal(row.falseFindings, 1, 'the false finding both judges named stays counted');
});

test('a defect hit settled by a ruling claims no finding, so a non-defect on that finding stays a false finding', () => {
  const rec = record();
  const rulings = { [rulingKey(rec, KEYS)]: { 'fixed-bug': true } };
  const [row] = tabulate([rec], { cases: CASES, rulings, judgments: { 'm/c1/1': judged({ 'fixed-bug': [0, 1], 'review-bug': null, 'not-a-bug': 0 }) } });
  assert.deepEqual(row.headline, [1, 1]);
  assert.equal(row.falseFindings, 1);
});

test('the median of an even count is the midpoint', () => {
  const [row] = tabulate([record({ totalMs: 1000 }), record({ rep: 2, totalMs: 3000 })], { cases: CASES, judgments: {} });
  assert.equal(row.timeMedian, 2);
});

test('an --inertness run made on another window or plugin commit is refused, but one covering fewer cases is not', async () => {
  const base = () => benchDirs([record({ arm: 'c', kind: 'claude', caseId: 'off-by-one' }), record({ arm: 'c', kind: 'claude', caseId: 'off-by-one', rep: 2 })]);
  const fillerRun = (over) => benchDirs([record({ arm: 'c', kind: 'claude', caseId: 'off-by-one', filler: 600, ...over })]).out;
  const log = () => {};
  const refused = async (over) => assert.rejects(compareBench({ ...base(), inertness: fillerRun(over) }, { invokeClaude: async () => { throw new Error('paid'); }, claudeVersion: CLI, log }), /refusing to rank/);
  await refused({ window: 100 });
  await refused({ plugin: { sha: 'other', dirty: false } });
  await compareBench({ ...base(), inertness: fillerRun({}) }, { invokeClaude: judgeCall(() => ({ 'off-by-one': 0 })), claudeVersion: CLI, log });
});

const MANY = { c1: { id: 'c1', keys: KEYS }, c2: { id: 'c2', keys: KEYS }, c3: { id: 'c3', keys: KEYS } };
const hit = { 'fixed-bug': 0, 'review-bug': null, 'not-a-bug': null };
const judgedAll = (recs) => Object.fromEntries(recs.map((r) => [`${r.arm}/${r.caseId}/${r.rep}`, judged(hit)]));
const reportOf = (recs, extra = {}) => renderReport(recs, { cases: MANY, judgments: judgedAll(recs), ...extra });
const tableRows = (md) => md.split('\n').filter((l) => l.startsWith('| `'));

test('arms scored on different cases are ranked on the cases they share', () => {
  const recs = [
    record({ arm: 'a', caseId: 'c1' }), record({ arm: 'a', caseId: 'c2' }),
    record({ arm: 'b', caseId: 'c2' }), record({ arm: 'b', caseId: 'c3' }),
  ];
  const set = commonCaseSet(recs);
  assert.deepEqual([...set.cases], ['c2']);
  const rows = tabulate(recs, { cases: MANY, judgments: judgedAll(recs), common: set.cases });
  assert.deepEqual(rows.map((r) => [r.arm, r.scored, r.leftOut]), [['a', 1, 1], ['b', 1, 1]]);
  assert.deepEqual(rows[0].headline, [1, 1]);
  const md = reportOf(recs);
  assert.match(md, /Ranked on the 1 case\(s\)/);
  assert.match(md, /`a` lost 1 scored run\(s\) because another model had no scored run of that case: `c1` \(no scored run from `b`\)\./);
  assert.match(md, /`b` lost 1 scored run\(s\) because another model had no scored run of that case: `c3` \(no scored run from `a`\)\./);
});

test('reps are interchangeable: one arm scored on rep 1 and another on rep 2 of a case both keep it', () => {
  const recs = [record({ arm: 'a', rep: 1 }), record({ arm: 'a', rep: 2, status: 'failed' }), record({ arm: 'b', rep: 1, status: 'failed' }), record({ arm: 'b', rep: 2 })];
  assert.deepEqual([...commonCaseSet(recs).cases], ['c1']);
  const md = reportOf(recs);
  assert.equal(tableRows(md).length, 2);
  assert.doesNotMatch(md, /lost \d+ scored run/);
});

test('the pooled ratio is kept: an arm with more scored runs counts each', () => {
  const recs = [record({ arm: 'a', rep: 1 }), record({ arm: 'a', rep: 2 }), record({ arm: 'b', rep: 1 })];
  const rows = tabulate(recs, { cases: MANY, judgments: judgedAll(recs), common: commonCaseSet(recs).cases });
  assert.deepEqual(rows.find((r) => r.arm === 'a').headline, [2, 2]);
});

test('an arm with no scored run is listed apart and does not empty the table', () => {
  const recs = [record({ arm: 'a', caseId: 'c1' }), record({ arm: 'b', caseId: 'c1' }), record({ arm: 'unfit', caseId: 'c2', status: 'unfit', findings: [] }), record({ arm: 'unfit', caseId: 'c3', status: 'unfit', findings: [] })];
  const set = commonCaseSet(recs);
  assert.deepEqual(set.unranked, ['unfit']);
  assert.deepEqual([...set.cases], ['c1']);
  const md = reportOf(recs);
  assert.equal(tableRows(md).length, 2);
  assert.ok(!tableRows(md).some((l) => l.includes('`unfit`')));
  assert.match(md, /Not ranked, no scored run: `unfit` \(2 unfit\)/);
});

test('an empty common set ranks nothing and names the arm with the fewest scored cases; --exclude restores it', async () => {
  const recs = [record({ arm: 'a', caseId: 'c1' }), record({ arm: 'a', caseId: 'c2' }), record({ arm: 'b', caseId: 'c3' }), record({ arm: 'c', caseId: 'c1' }), record({ arm: 'c', caseId: 'c2' })];
  const md = reportOf(recs);
  assert.deepEqual(tableRows(md), []);
  assert.match(md, /No ranking: no case has a scored run from every ranked model\. `b` scored the fewest cases \(1\).*--exclude/);
  const d = benchDirsFor(recs, ['c1', 'c2', 'c3']);
  const call = judgeCall(() => ({ 'off-by-one': 0 }));
  const empty = await compareBench(d, { claudeVersion: CLI, invokeClaude: call, log: () => {} });
  assert.deepEqual(tableRows(empty.report), []);
  const { report } = await compareBench({ ...d, exclude: ['b'] }, { claudeVersion: CLI, invokeClaude: call, log: () => {} });
  assert.equal(tableRows(report).length, 2);
  assert.ok(!report.includes('`b`'));
  await assert.rejects(compareBench({ ...d, exclude: ['nope'] }, { claudeVersion: CLI, invokeClaude: call, log: () => {} }), /--exclude names no arm/);
});

/** Out/cases dirs for records over several cases, each case a copy of the off-by-one fixture. */
function benchDirsFor(recs, ids) {
  const d = benchDirs(recs.map((r) => ({ ...r, caseId: r.caseId })));
  for (const id of ids) cpSync(join(SYNTHETIC_CASES, 'off-by-one'), join(d.cases, id), { recursive: true });
  for (const f of recs) {
    const path = join(d.out, 'runs', fileName(f.arm), f.caseId, `${f.rep}.json`);
    writeFileSync(path, JSON.stringify({ ...f, findings: [{ file: 'sum.js', line: 3, summary: 'x' }] }));
  }
  return d;
}

test('records made by more than one Claude CLI version are refused, within an arm and across arms', () => {
  const claude = (arm, cliVersion, rep = 1) => record({ arm, kind: 'claude', cliVersion, rep });
  assert.deepEqual(likeForLike([claude('a', '2.1.0'), claude('b', '2.1.0')]), []);
  const within = likeForLike([claude('a', '2.1.0'), claude('a', '2.1.1', 2)], { installedCliVersion: '2.1.1' });
  assert.equal(within.length, 1);
  assert.match(within[0], /\(a: 2\.1\.0, 2\.1\.1\)/);
  assert.match(within[0], /delete the records not made by 2\.1\.1 \(1 made by 2\.1\.0: runs\/a\/c1\/1\.json\)/);
  assert.match(within[0], /--exclude/);
  const across = likeForLike([claude('a', '2.1.0'), claude('b', '2.1.1')]);
  assert.match(across[0], /a: 2\.1\.0; b: 2\.1\.1/);
  assert.match(across[0], /1 made by 2\.1\.0: runs\/a\/c1\/1\.json/, 'with no installed version, the version with more files (the later on a tie) is kept');
  assert.deepEqual(likeForLike([claude('a', '2.1.0'), record({ arm: 'local', cliVersion: undefined })]), [], 'local arms carry no CLI version');
  assert.deepEqual(likeForLike([claude('a', '2.1.0'), record({ arm: 'a', kind: 'claude', status: 'skipped', rep: 2 })]), [], 'a record that never ran says nothing');
});

test('compareBench refuses mixed CLI versions before judging and names the installed one', async () => {
  const d = benchDirs([record({ arm: 'a', kind: 'claude', cliVersion: '2.1.0', caseId: 'off-by-one' }), record({ arm: 'a', kind: 'claude', cliVersion: '2.0.0', caseId: 'off-by-one', rep: 2 })]);
  await assert.rejects(compareBench(d, { invokeClaude: async () => { throw new Error('paid'); }, claudeVersion: CLI, log: () => {} }), /delete the records not made by 2\.1\.0 \(1 made by 2\.0\.0: runs\/a\/off-by-one\/2\.json\)/);
});

test('a record whose canonical input is not the saved one is refused', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' })]);
  writeFileSync(join(d.out, 'canonical', 'off-by-one.json'), JSON.stringify({ sha256: 'changed' }));
  await assert.rejects(compareBench(d, { claudeVersion: CLI, invokeClaude: async () => { throw new Error('paid'); }, log: () => {} }), /canonical input other than the one saved.*off-by-one/);
  const gone = benchDirs([record({ caseId: 'off-by-one' })]);
  rmSync(join(gone.out, 'canonical'), { recursive: true });
  await assert.rejects(compareBench(gone, { claudeVersion: CLI, invokeClaude: async () => { throw new Error('paid'); }, log: () => {} }), /canonical input/);
});

test('an --inertness run is checked against its own canonical input', async () => {
  const base = benchDirs([record({ arm: 'c', kind: 'claude', caseId: 'off-by-one' })]);
  const filler = benchDirs([record({ arm: 'c', kind: 'claude', caseId: 'off-by-one', filler: 600 })]);
  writeFileSync(join(filler.out, 'canonical', 'off-by-one.json'), JSON.stringify({ sha256: 'changed' }));
  await assert.rejects(compareBench({ ...base, inertness: filler.out }, { invokeClaude: async () => { throw new Error('paid'); }, claudeVersion: CLI, log: () => {} }), /canonical input other than the one saved/);
});

test('costs below a dollar show four decimals', () => {
  assert.equal(formatCost(0.0123456), '0.0123');
  assert.equal(formatCost(0.004), '0.0040');
  assert.equal(formatCost(1.2345), '1.23');
  const md = reportOf([record({ arm: 'c', kind: 'claude', costUsd: 0.0123456 })]);
  assert.match(md, /\| 0\.0123 \|/);
});

test('a row with an uncosted run shows its cost as a lower bound', () => {
  const md = reportOf([record({ arm: 'c', kind: 'claude', costUsd: 0.02 }), record({ arm: 'c', kind: 'claude', rep: 2, costUsd: null })]);
  assert.match(md, /\| ≥ 0\.0200 \|/);
  assert.match(md, /1 Claude run\(s\) reported no cost/);
  assert.doesNotMatch(reportOf([record({ arm: 'c', kind: 'claude', costUsd: 0.02 })]), /≥/);
});

test('cut-short runs are counted for local arms and not recorded for Claude arms', () => {
  const md = reportOf([
    record({ arm: 'l', finishReason: 'length' }), record({ arm: 'l', rep: 2, finishReason: 'stop' }), record({ arm: 'l', rep: 3, finishReason: 'length', status: 'failed' }),
    record({ arm: 'c', kind: 'claude' }),
  ]);
  assert.match(md, /`l` 2 of 3; `c` not recorded/);
});

test('the report gives each arm\'s failed-run count', () => {
  const md = reportOf([record({ arm: 'a' }), record({ arm: 'a', rep: 2, status: 'failed' }), record({ arm: 'a', rep: 3, status: 'failed' })]);
  assert.match(md, /Failed runs \(no model answer\)/);
  assert.match(tableRows(md)[0], /\| 2 \| 0 \|$/);
});

test('a call of unknown cost stops judging with its own reason, never a budget of Infinity', async () => {
  const spend = createSpend();
  const call = spend.call(async () => ({ status: 0, json: { result: JSON.stringify({ matches: { 'fixed-bug': 0, 'review-bug': null, 'not-a-bug': null } }) } }));
  const j = await judgeRecord(record(), KEYS, { call });
  assert.equal(j.complete, false);
  assert.equal(j.stopped, 'unknown-cost');
  assert.match(j.stopMessage, /no cost.*resume to continue, or skip that case/);
  assert.doesNotMatch(j.stopMessage, /Infinity/);
  assert.equal(spend.uncosted, 1);
  await assert.rejects(createSpend(0).call(async () => ({}))({}), (e) => e.kind === 'budget' && /budget \$0 reached/.test(e.message));
});

test('compareBench logs an unknown-cost stop without calling it a budget', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' }), record({ caseId: 'off-by-one', rep: 2 })]);
  const lines = [];
  const { report, uncosted } = await compareBench(d, { claudeVersion: CLI, invokeClaude: async () => ({ status: 0, json: { result: JSON.stringify({ matches: { 'off-by-one': 0 } }) } }), log: (l) => lines.push(l) });
  assert.equal(uncosted, 1);
  assert.ok(lines.some((l) => /judging stopped \(the claude call for judging m\/off-by-one\/1 reported no cost/.test(l)));
  assert.ok(lines.every((l) => !/budget/.test(l)));
  assert.match(report, /not yet judged \([^)]*a call reported no cost[^)]*\)/);
});

test('the judging cost line shows small spends to four decimals and marks an uncosted one as a lower bound', () => {
  assert.equal(judgingSummary({ spent: 0.0123, uncosted: 0, disagreements: 2 }), 'Judging cost $0.0123; 2 split judgment(s) await a ruling.');
  assert.match(judgingSummary({ spent: 1.5, uncosted: 1, disagreements: 0 }), /^Judging cost \$1\.50 \(a lower bound: 1 call\(s\) reported no cost\);/);
});

const verdictCall = (cost = 0.5) => async ({ model }) => ({ status: 0, json: { result: JSON.stringify({ matches: { 'fixed-bug': model.includes('opus') ? 0 : null, 'review-bug': null, 'not-a-bug': null } }), total_cost_usd: cost } });

test('each judge\'s verdict carries the CLI version read before that judge\'s call', async () => {
  const versions = ['2.1.0', '2.1.0', '2.2.0', '2.2.0'];
  const j = await judgeRecord(record(), KEYS, { call: verdictCall(), readVersion: async () => versions.shift() });
  assert.deepEqual(Object.values(j.judgeVersions), ['2.1.0', '2.2.0']);
  assert.deepEqual(judgeVersionsUsed(record(), j), ['2.1.0', '2.2.0']);
});

test('a verdict made without a call carries no version and is left out of the version set', async () => {
  const bare = record({ findings: [] });
  const j = await judgeRecord(bare, KEYS, { call: async () => { throw new Error('paid'); }, readVersion: async () => { throw new Error('read'); } });
  assert.equal(j.complete, true);
  assert.deepEqual(j.judgeVersions, {});
  assert.deepEqual(judgeVersionsUsed(bare, j), []);
  assert.deepEqual(judgeVersionsUsed(record(), { complete: true, judges: { a: {}, b: {} } }), ['unknown', 'unknown'], 'a saved verdict with no version reads as unknown');
  assert.deepEqual(judgeVersionsUsed(record(), { complete: false, judges: { a: {} }, judgeVersions: { a: '2.1.0' } }), [], 'an incomplete judgment is not used for scoring, so its versions count for nothing');
});

test('a stale fingerprint discards the saved judges and their versions', async () => {
  const previous = { fingerprint: 'other', judges: { 'claude-opus-5-5': { 'fixed-bug': 0 } }, judgeVersions: { 'claude-opus-5-5': '1.0.0' } };
  const j = await judgeRecord(record(), KEYS, { call: verdictCall(), previous, readVersion: async () => '2.1.0' });
  assert.deepEqual(Object.values(j.judgeVersions), ['2.1.0', '2.1.0']);
});

test('a judge stops when the CLI version cannot be read', async () => {
  const j = await judgeRecord(record(), KEYS, { call: async () => { throw new Error('paid'); }, readVersion: async () => null });
  assert.equal(j.complete, false);
  assert.equal(j.stopped, 'no-cli-version');
});

test('a judgment resumed across a CLI version change is refused before any call and left as it was', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' })]);
  const call = async ({ model }) => ({ status: 0, json: { result: JSON.stringify({ matches: { 'off-by-one': 0 } }), total_cost_usd: 1 } });
  await compareBench({ ...d, 'judge-budget': '1' }, { invokeClaude: call, claudeVersion: async () => '2.1.0', log: () => {} });
  const path = join(d.out, 'judgments', 'm', 'off-by-one', '1.json');
  const before = readFileSync(path, 'utf8');
  const judge = countingJudge();
  await assert.rejects(
    compareBench(d, { invokeClaude: judge.call, claudeVersion: async () => '2.2.0', log: () => {} }),
    /more than one CLI version \(2\.1\.0, 2\.2\.0\).*delete the judgments not made by 2\.2\.0 \(1 made by 2\.1\.0: .*judgments\/m\/off-by-one\/1\.json\) to re-judge them under 2\.2\.0, or run with the CLI that made them/,
  );
  assert.equal(judge.calls, 0);
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('under a new CLI, a record judged under the old one and a different record still unjudged make zero calls and name the old file', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' })]);
  await compareBench(d, { invokeClaude: judgeCall(() => ({ 'off-by-one': 0 })), claudeVersion: async () => '2.1.0', log: () => {} });
  writeFileSync(join(d.out, 'runs', 'm', 'off-by-one', '2.json'), JSON.stringify(record({ caseId: 'off-by-one', rep: 2 })));
  const judge = countingJudge();
  await assert.rejects(
    compareBench(d, { invokeClaude: judge.call, claudeVersion: async () => '2.2.0', log: () => {} }),
    /judgments\/m\/off-by-one\/1\.json/,
  );
  assert.equal(judge.calls, 0);
  assert.equal(existsSync(join(d.out, 'judgments', 'm', 'off-by-one', '2.json')), false);
});

test('a set judged entirely under the old CLI renders under a new one when nothing is left to judge', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' })]);
  const first = await compareBench(d, { invokeClaude: judgeCall(() => ({ 'off-by-one': 0 })), claudeVersion: async () => '2.1.0', log: () => {} });
  const judge = countingJudge();
  const second = await compareBench(d, { invokeClaude: judge.call, claudeVersion: async () => '2.2.0', log: () => {} });
  assert.equal(judge.calls, 0);
  assert.equal(second.report, first.report);
});

test('with the installed CLI unreadable, saved judgments from any version and unjudged records raise no refusal and no call', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' })]);
  await compareBench(d, { invokeClaude: judgeCall(() => ({ 'off-by-one': 0 })), claudeVersion: async () => '2.1.0', log: () => {} });
  writeFileSync(join(d.out, 'runs', 'm', 'off-by-one', '2.json'), JSON.stringify(record({ caseId: 'off-by-one', rep: 2 })));
  const judge = countingJudge();
  const result = await compareBench(d, { invokeClaude: judge.call, claudeVersion: async () => null, log: () => {} });
  assert.equal(judge.calls, 0);
  assert.match(result.report, /not yet judged/);
});

test('a CLI version change between two judge calls stops judging with no further call and the report says so', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' }), record({ caseId: 'off-by-one', rep: 2 })]);
  // Reads: the start, then before and after the first judge's call.
  const reads = ['2.1.0', '2.1.0', '2.1.0'];
  const judge = countingJudge();
  const lines = [];
  const result = await compareBench(d, { invokeClaude: judge.call, claudeVersion: async () => reads.shift() ?? '2.2.0', log: (l) => lines.push(l) });
  assert.equal(judge.calls, 1);
  assert.deepEqual(result.stopped, ['claude-cli-version']);
  assert.equal(lines.filter((l) => /judging stopped/.test(l)).length, 1);
  assert.match(result.report, /judging stopped because the Claude CLI version changed/);
  assert.equal(existsSync(join(d.out, 'judgments', 'm', 'off-by-one', '2.json')), false);
});

test('a CLI version that changes across one judge call stores no verdict for that judge and makes no further call', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' })]);
  const reads = ['2.1.0', '2.1.0', '2.2.0'];
  const judge = countingJudge();
  const result = await compareBench(d, { invokeClaude: judge.call, claudeVersion: async () => reads.shift() ?? '2.2.0', log: () => {} });
  assert.equal(judge.calls, 1);
  assert.ok(result.stopped.includes('claude-cli-version'));
  const saved = JSON.parse(readFileSync(join(d.out, 'judgments', 'm', 'off-by-one', '1.json'), 'utf8'));
  assert.deepEqual(saved.judges, {});
  assert.deepEqual(saved.judgeVersions, {});
  assert.equal(saved.complete, false);
});

test('a version unreadable mid-judging is named in the unjudged note, and so is a change; neither mentions a budget', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' }), record({ caseId: 'off-by-one', rep: 2 })]);
  // Reads: the start, before and after the first judge's call, then the second judge's pre-read is unreadable.
  const reads = ['2.1.0', '2.1.0', '2.1.0', null];
  const judge = countingJudge();
  const first = await compareBench(d, { invokeClaude: judge.call, claudeVersion: async () => (reads.length ? reads.shift() : '2.2.0'), log: () => {} });
  assert.deepEqual(first.stopped, ['no-cli-version']);
  assert.equal(judge.calls, 1, 'no further call once the version is unreadable');
  assert.match(first.report, /claude --version could not be read/);
  assert.doesNotMatch(first.report, /budget/);
  const md = reportOf([record({ caseId: 'c1' })], { judgments: {}, judgingStopped: ['no-cli-version', 'claude-cli-version'] });
  assert.match(md, /claude --version could not be read.*the Claude CLI version changed/);
  assert.doesNotMatch(md, /budget/);
});

test('with the installed CLI unreadable at start, the unjudged note names the unreadable version and not a budget', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' })]);
  const judge = countingJudge();
  const result = await compareBench(d, { invokeClaude: judge.call, claudeVersion: async () => null, log: () => {} });
  assert.equal(judge.calls, 0);
  assert.deepEqual(result.stopped, ['no-cli-version']);
  assert.match(result.report, /claude --version could not be read/);
  assert.doesNotMatch(result.report, /budget/);
});

test('a judge with no readable verdict and no stop is named without mentioning a budget', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' })]);
  const result = await compareBench(d, { invokeClaude: async () => ({ status: 0, json: { result: 'no json here', total_cost_usd: 0 } }), claudeVersion: CLI, log: () => {} });
  assert.deepEqual(result.stopped, ['no-readable-verdict']);
  assert.match(result.report, /a judge gave no readable verdict/);
  assert.doesNotMatch(result.report, /budget/);
});

test('a judge with no readable verdict followed by a judge stopped on the budget names both, the verdict first', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' })]);
  const lines = [];
  // The first judge's two attempts return nothing readable; the budget of 2 then refuses the second judge.
  const result = await compareBench({ ...d, 'judge-budget': '2' }, { claudeVersion: CLI, invokeClaude: async () => ({ status: 0, json: { result: 'no json here', total_cost_usd: 1 } }), log: (l) => lines.push(l) });
  assert.deepEqual(result.stopped, ['no-readable-verdict', 'budget']);
  assert.match(result.report, /not yet judged \([^)]*a judge gave no readable verdict[^)]*; [^)]*the judge budget was reached[^)]*\)/);
  assert.ok(lines.some((l) => /not fully judged: no readable verdict in two attempts; judging stopped \(/.test(l)), lines.join('\n'));
});

test('a version unreadable after a judge call stores no verdict and stops as unreadable', async () => {
  const versions = ['2.1.0', null];
  let calls = 0;
  const call = verdictCall();
  const j = await judgeRecord(record(), KEYS, { call: async (a) => { calls += 1; return call(a); }, readVersion: async () => versions.shift() });
  assert.equal(j.stopped, 'no-cli-version');
  assert.equal(calls, 1);
  assert.deepEqual(j.judges, {});
});

test('a cause seen on several records is named once', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' }), record({ caseId: 'off-by-one', rep: 2 })]);
  const result = await compareBench(d, { invokeClaude: async () => ({ status: 0, json: { result: 'no json here', total_cost_usd: 0 } }), claudeVersion: CLI, log: () => {} });
  assert.deepEqual(result.stopped, ['no-readable-verdict']);
});

test('unjudged items with no recorded cause are not put down to a budget', () => {
  const md = renderReport([record()], { cases: CASES, judgments: {} });
  assert.match(md, /not yet judged \(judging did not complete\)/);
  assert.doesNotMatch(md, /budget/);
});

test('a zero judge budget is never refused for mixing, and renders with no call', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' })]);
  await compareBench(d, { invokeClaude: judgeCall(() => ({ 'off-by-one': 0 })), claudeVersion: async () => '2.1.0', log: () => {} });
  writeFileSync(join(d.out, 'runs', 'm', 'off-by-one', '2.json'), JSON.stringify(record({ caseId: 'off-by-one', rep: 2 })));
  const judge = countingJudge();
  const result = await compareBench({ ...d, 'judge-budget': '0' }, { invokeClaude: judge.call, claudeVersion: async () => '2.2.0', log: () => {} });
  assert.equal(judge.calls, 0);
  assert.match(result.report, /\| `m` \|/);
});

test('a saved verdict with no version reads as unknown and is refused beside a stamped one', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' })]);
  await compareBench(d, { invokeClaude: judgeCall(() => ({ 'off-by-one': 0 })), claudeVersion: CLI, log: () => {} });
  const path = join(d.out, 'judgments', 'm', 'off-by-one', '1.json');
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  delete saved.judgeVersions;
  writeFileSync(path, JSON.stringify(saved));
  const second = record({ caseId: 'off-by-one', rep: 2 });
  writeFileSync(join(d.out, 'runs', 'm', 'off-by-one', '2.json'), JSON.stringify(second));
  await assert.rejects(compareBench(d, { invokeClaude: judgeCall(() => ({ 'off-by-one': 0 })), claudeVersion: CLI, log: () => {} }), /\(2\.1\.0, unknown\)/);
});

test('a record with no findings does not trigger a version refusal', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' }), record({ caseId: 'off-by-one', rep: 2, findings: [] })]);
  const versions = ['2.1.0', '2.1.0'];
  const { report } = await compareBench(d, { invokeClaude: judgeCall(() => ({ 'off-by-one': 0 })), claudeVersion: async () => versions.shift() ?? '2.1.0', log: () => {} });
  assert.match(report, /\| `m` \|/);
});

test('a saved verdict on a record with no findings carries no version, so judging a new record beside it is not refused', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one', findings: [] })]);
  const judge = countingJudge();
  await compareBench(d, { invokeClaude: judge.call, claudeVersion: CLI, log: () => {} });
  assert.equal(judge.calls, 0);
  writeFileSync(join(d.out, 'runs', 'm', 'off-by-one', '2.json'), JSON.stringify(record({ caseId: 'off-by-one', rep: 2 })));
  const { report } = await compareBench(d, { invokeClaude: judgeCall(() => ({ 'off-by-one': 0 })), claudeVersion: CLI, log: () => {} });
  assert.match(report, /\| `m` \|/);
  assert.equal(JSON.parse(readFileSync(join(d.out, 'judgments', 'm', 'off-by-one', '2.json'), 'utf8')).complete, true);
});

test('the filler run\'s verdicts are covered by the version check', async () => {
  const base = benchDirs([record({ arm: 'c', kind: 'claude', caseId: 'off-by-one' }), record({ arm: 'c', kind: 'claude', caseId: 'off-by-one', rep: 2 })]);
  const filler = benchDirs([record({ arm: 'c', kind: 'claude', caseId: 'off-by-one', filler: 600 })]);
  const call = judgeCall(() => ({ 'off-by-one': 0 }));
  await compareBench({ ...base, inertness: filler.out }, { invokeClaude: call, claudeVersion: async () => '2.1.0', log: () => {} });
  const path = join(filler.out, 'judgments', 'c', 'off-by-one', '1.json');
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  delete saved.judges['claude-sonnet-5-5'];
  delete saved.judgeVersions['claude-sonnet-5-5'];
  writeFileSync(path, JSON.stringify({ ...saved, complete: false, matches: null }));
  await assert.rejects(compareBench({ ...base, inertness: filler.out }, { invokeClaude: call, claudeVersion: async () => '2.2.0', log: () => {} }), /more than one CLI version \(2\.1\.0, 2\.2\.0\)/);
});

test('an unreadable CLI version stops judging and says why, using saved judgments as they are', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' })]);
  const lines = [];
  const { report, spent } = await compareBench(d, { invokeClaude: async () => { throw new Error('paid'); }, claudeVersion: async () => null, log: (l) => lines.push(l) });
  assert.equal(spent, 0);
  assert.ok(lines.some((l) => /claude --version could not be read, so nothing is judged/.test(l)));
  assert.match(report, /not yet judged/);
});

test('with the CLI version unreadable, a saved judgment is used unchanged', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' })]);
  const judged = await compareBench(d, { invokeClaude: judgeCall(() => ({ 'off-by-one': 0 })), claudeVersion: async () => '2.1.0', log: () => {} });
  const path = join(d.out, 'judgments', 'm', 'off-by-one', '1.json');
  const before = readFileSync(path, 'utf8');
  const { report } = await compareBench(d, { invokeClaude: async () => { throw new Error('paid'); }, claudeVersion: async () => null, log: () => {} });
  assert.equal(readFileSync(path, 'utf8'), before);
  assert.equal(report, judged.report);
});

test('a stale saved judgment is not counted in the version check', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' }), record({ caseId: 'off-by-one', rep: 2 })]);
  await compareBench(d, { invokeClaude: judgeCall(() => ({ 'off-by-one': 0 })), claudeVersion: async () => '2.1.0', log: () => {} });
  const path = join(d.out, 'judgments', 'm', 'off-by-one', '2.json');
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...saved, fingerprint: 'stale', judgeVersions: Object.fromEntries(Object.keys(saved.judgeVersions).map((m) => [m, '2.0.0'])) }));
  const stale = readFileSync(path, 'utf8');
  await compareBench(d, { invokeClaude: async () => { throw new Error('paid'); }, claudeVersion: async () => null, log: () => {} });
  assert.equal(readFileSync(path, 'utf8'), stale, 'with nothing judged, a saved judgment is left as it is');
});

test('judging an all-local run still reads the CLI version', async () => {
  const d = benchDirs([record({ caseId: 'off-by-one' })]);
  let reads = 0;
  await compareBench(d, { invokeClaude: judgeCall(() => ({ 'off-by-one': 0 })), claudeVersion: async () => { reads += 1; return '2.1.0'; }, log: () => {} });
  assert.ok(reads >= 1);
  const saved = JSON.parse(readFileSync(join(d.out, 'judgments', 'm', 'off-by-one', '1.json'), 'utf8'));
  assert.deepEqual(Object.values(saved.judgeVersions), ['2.1.0', '2.1.0']);
});

test('a lost judge call is named in the unknown-cost stop', async () => {
  const spend = createSpend();
  const call = spend.call(async () => ({ status: 0, json: { result: JSON.stringify({ matches: { 'fixed-bug': 0, 'review-bug': null, 'not-a-bug': null } }) } }));
  const j = await judgeRecord(record(), KEYS, { call });
  assert.match(j.stopMessage, /the claude call for judging m\/c1\/1 reported no cost/);
});

test('the spend tracker names the last call whose cost was lost', async () => {
  const spend = createSpend();
  const call = spend.call(async () => ({ json: {} }));
  await call({ label: 'first' });
  await assert.rejects(call({ label: 'refused' }), (e) => /the claude call for first reported no cost/.test(e.message) && !/Infinity/.test(e.message));
});

test('a record is cut short at the length cap, or when an attempt ran out of tokens; older records fall back to the finish reason', () => {
  const md = reportOf([
    record({ arm: 'l', cutShort: true, finishReason: 'stop' }),
    record({ arm: 'l', rep: 2, cutShort: false, finishReason: 'stop' }),
    record({ arm: 'l', rep: 3, finishReason: 'length' }),
    record({ arm: 'l', rep: 4, finishReason: 'stop' }),
  ]);
  assert.match(md, /`l` 2 of 4/, 'the recorded field decides, and an older record falls back to its finish reason');
  assert.match(md, /out of tokens/);
});

test('unscored runs leave out failed runs, which have their own column', () => {
  const md = reportOf([record({ arm: 'a' }), record({ arm: 'a', rep: 2, status: 'failed' }), record({ arm: 'a', rep: 3, status: 'unfit', findings: [] })]);
  assert.match(tableRows(md)[0], /\| 1 \| 1 unfit \|$/);
});

test('the Claude overhead footnote gives the largest overhead over the Claude arms', () => {
  const md = reportOf([record({ arm: 'a', kind: 'claude', cliOverheadTokens: 590 }), record({ arm: 'b', kind: 'claude', cliOverheadTokens: 710 }), record({ arm: 'c', kind: 'claude', cliOverheadTokens: 650 })]);
  assert.match(md, /up to 710 input tokens/);
});

test('the Claude overhead footnote takes the largest overhead over an arm\'s records, not its first', () => {
  const md = reportOf([record({ arm: 'a', kind: 'claude', cliOverheadTokens: 590 }), record({ arm: 'a', kind: 'claude', rep: 2, cliOverheadTokens: 640 })]);
  assert.match(md, /up to 640 input tokens/);
});

test('the Claude overhead footnote counts an arm with no scored run, and says the reply token budget was not set', () => {
  const md = reportOf([record({ arm: 'a', kind: 'claude', cliOverheadTokens: 590 }), record({ arm: 'b', kind: 'claude', cliOverheadTokens: 900, status: 'failed', readable: false, findings: [] })]);
  assert.match(md, /up to 900 input tokens/);
  assert.match(md, /canonical reply token budget \(`max_tokens`\)/);
});

test('the report counts each local arm\'s salvaged runs', () => {
  const salvage = { findings: [], readable: false, finishReason: 'stop' };
  const md = reportOf([record({ arm: 'l', readable: false, findings: [], salvage }), record({ arm: 'l', rep: 2 }), record({ arm: 'c', kind: 'claude' })]);
  assert.match(md, /Salvaged runs .*`l` 1 of 2; `c` not applicable/);
});

test('a CLI-version refusal names at most five files per minority version, with the count', () => {
  const reps = [1, 2, 3, 4, 5, 6, 7];
  const old = reps.map((rep) => record({ arm: 'a', kind: 'claude', cliVersion: '2.0.0', rep }));
  const [problem] = likeForLike([...old, record({ arm: 'a', kind: 'claude', cliVersion: '2.1.0', rep: 8 })], { installedCliVersion: '2.1.0' });
  assert.match(problem, /7 made by 2\.0\.0: runs\/a\/c1\/1\.json, runs\/a\/c1\/2\.json, runs\/a\/c1\/3\.json, runs\/a\/c1\/4\.json, runs\/a\/c1\/5\.json, and 2 more/);
  assert.doesNotMatch(problem, /c1\/6\.json/);
});

test('the report counts, per local arm, scored runs that named no served model the server confirmed', () => {
  const ok = { modelReported: true, identityCheckable: true };
  const recs = [record({ arm: 'loc', rep: 1, ...ok, modelReported: false }), record({ arm: 'loc', rep: 2 }), record({ arm: 'loc', rep: 3, ...ok })];
  const md = reportOf(recs);
  assert.match(md, /named no served model the server confirmed: the server reported none, or cannot confirm one.*`loc` 2 of 3/);
  const confirmed = reportOf([record({ arm: 'loc', ...ok })]);
  assert.doesNotMatch(confirmed, /named no served model the server confirmed/);
  const withClaude = reportOf([record({ arm: 'loc', ...ok }), record({ arm: 'cl', kind: 'claude' })]);
  assert.doesNotMatch(withClaude, /named no served model the server confirmed/, 'a Claude record names no served model and is not counted');
});

test('a reply from a server with no per-model catalogue is unconfirmed whatever it reported, and a null reading counts too', () => {
  const reported = { modelReported: true };
  for (const identityCheckable of [false, null, undefined]) {
    const md = reportOf([record({ arm: 'loc', ...reported, identityCheckable })]);
    assert.match(md, /named no served model the server confirmed.*`loc` 1 of 1/, String(identityCheckable));
  }
  assert.doesNotMatch(reportOf([record({ arm: 'loc', ...reported, identityCheckable: true })]), /named no served model the server confirmed/);
});

test('a cut-short reply whose failure envelope names the served model is confirmed when the server lists a catalogue', () => {
  const json = { parsed: false, requestedModel: 'stub', model: 'stub', modelReported: true, attempts: [{ outcome: 'failed', reason: 'token-exhaustion' }] };
  const cut = (identityCheckable) => localRecord({ review: { status: 1, stderr: '', json }, proxy: { requests: 1, firstSha: 'a' }, canonicalSha: 'a', identityCheckable });
  assert.doesNotMatch(reportOf([record({ arm: 'loc', ...cut(true), caseId: 'c1', rep: 1 })]), /named no served model the server confirmed/);
  assert.match(reportOf([record({ arm: 'loc', ...cut(false), caseId: 'c1', rep: 1 })]), /named no served model the server confirmed.*`loc` 1 of 1/);
});

test('a failure envelope that names no served model is scored and counted as unconfirmed', () => {
  const cut = localRecord({ review: { status: 1, stderr: '', json: { parsed: false, attempts: [{ outcome: 'failed', reason: 'token-exhaustion' }] } }, proxy: { requests: 1, firstSha: 'a' }, canonicalSha: 'a', identityCheckable: true });
  const md = reportOf([record({ arm: 'loc', ...cut, caseId: 'c1', rep: 1 })]);
  assert.match(md, /named no served model the server confirmed.*`loc` 1 of 1/);
});

test('the salvaged note says salvaged runs are not ranked', () => {
  const md = reportOf([record({ arm: 'loc', readable: false, findings: [], salvage: { findings: [], readable: false, finishReason: 'stop' } })]);
  assert.match(md, /Salvaged runs .*not ranked/);
});

test('a substituted record shows in the Unscored runs column', () => {
  const recs = [record({ arm: 'loc', rep: 1, modelReported: true }), record({ arm: 'loc', rep: 2, status: 'substituted', modelReported: true })];
  const [row] = tableRows(reportOf(recs));
  assert.match(row, /1 substituted \|$/);
});
