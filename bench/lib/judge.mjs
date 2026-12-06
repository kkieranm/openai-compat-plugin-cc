// Two blind judges score each run against its case's answer key. Each judge
// sees the key items and the run's findings, never which model wrote them, and
// says which finding (if any) identifies each item. An item counts only when
// both judges name the same finding; a split goes to the owner, whose ruling in the
// cases directory's `rulings.json` settles it on every later report.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractJson } from '../../plugins/oai/scripts/lib/json-scan.mjs';
import { isDefect } from './case-schema.mjs';
import { invokeClaude } from './claude-arm.mjs';
import { BudgetReached } from './spend.mjs';

export const JUDGES = Object.freeze(['claude-opus-5-5', 'claude-sonnet-5-5']);

const JUDGE_SYSTEM = `You grade a code review against an answer key.
You are given KEY ITEMS (each a specific issue in a code change, with file, lines and a summary) and the reviewer's FINDINGS (numbered from 0).
For each key item, decide whether some finding identifies that same issue: the same file and the same underlying problem, even if worded differently or located a few lines away. A finding about a different problem in the same place does not count. A vague finding that does not name the problem does not count.
Reply with only a JSON object: {"matches": {"<key id>": <finding index or null>, ...}} with one entry per key item.`;

function judgePrompt(keys, findings) {
  const items = keys.map((k) => ({ id: k.id, file: k.file, lines: k.lines ?? null, summary: k.summary }));
  const numbered = findings.map(({ index: _own, ...rest }, i) => ({ index: i, ...rest }));
  return `KEY ITEMS:\n${JSON.stringify(items, null, 2)}\n\nFINDINGS:\n${JSON.stringify(numbered, null, 2)}`;
}

const digest = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);

/**
 * What a judgment was made on: the judge rubric, the key items and the
 * findings. A saved judgment whose fingerprint differs was made on something
 * else and does not apply.
 */
export function fingerprint(keys, findings) {
  return digest(`${JUDGE_SYSTEM}\n${judgePrompt(keys, findings ?? [])}`);
}

/** The judge's matches, or null when the reply is not the asked-for object. */
export function parseVerdict(text, keys, findingCount) {
  const m = extractJson(text, (value) => typeof value?.matches === 'object' && value.matches !== null && !Array.isArray(value.matches))?.matches;
  if (!m) return null;
  const out = {};
  for (const k of keys) {
    if (!Object.hasOwn(m, k.id)) return null;
    const v = m[k.id];
    if (v === null) out[k.id] = null;
    else if (Number.isInteger(v) && v >= 0 && v < findingCount) out[k.id] = v;
    else return null;
  }
  return out;
}

/**
 * Combines two judges' matches: `hit` when both named the same finding, `miss`
 * when neither named one, `split` otherwise (including two different findings).
 * A ruling (`true`/`false`) settles a split.
 */
export function combine(a, b, ruling) {
  if (a !== null && a === b) return 'hit';
  if (a === null && b === null) return 'miss';
  if (ruling === true) return 'hit';
  if (ruling === false) return 'miss';
  return 'split';
}

export const recordKey = (r) => `${r.arm}/${r.caseId}/${r.rep}`;

/** The key a ruling is filed under: the record and what was judged. */
export const rulingKey = (r, keys, prefix = '') => `${prefix}${recordKey(r)}@${digest(judgePrompt(keys, r.findings ?? []))}`;

export function loadRulings(casesDir) {
  const path = join(casesDir, 'rulings.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
}

/**
 * Brings one record's judgment up to date, judge by judge, so a verdict
 * already paid for is never asked again. `previous` is the saved judgment;
 * one made on other keys or findings is discarded. A `call` that throws
 * `BudgetReached` (a spent budget or a call of unknown cost), or throws at all,
 * stops the judging, leaving the judgment incomplete, with the verdicts already
 * paid for kept, and saying why in `stopMessage`. Returns
 * the judgment, `complete` when every judge answered. `readVersion`, when
 * given, is read before each judge's call and its result stored per judge in
 * `judgeVersions` and read again once the verdict is in; a verdict whose two
 * readings differ, or whose second is null, is not stored and stops the
 * judging. A verdict made without a call (no findings) has no version,
 * and a null version stops the judging. With `installedVersion` given, a
 * version read that differs from it stops the judging too (`claude-cli-version`),
 * so one report never mixes verdicts from two CLI versions.
 */
export async function judgeRecord(record, keys, { call = invokeClaude, judges = JUDGES, previous = null, readVersion = null, installedVersion = null } = {}) {
  const findings = record.findings ?? [];
  const fp = fingerprint(keys, findings);
  const kept = previous?.fingerprint === fp;
  const judgment = { fingerprint: fp, judges: kept ? { ...previous.judges } : {}, judgeVersions: kept ? { ...previous.judgeVersions } : {}, failures: {} };
  const user = judgePrompt(keys, findings);
  for (const model of judges) {
    if (judgment.judges[model]) continue;
    if (!findings.length) { judgment.judges[model] = Object.fromEntries(keys.map((k) => [k.id, null])); continue; }
    const version = readVersion ? await readVersion() : undefined;
    if (version === null) return { ...judgment, complete: false, stopped: 'no-cli-version', stopMessage: 'claude --version could not be read' };
    if (version !== undefined && installedVersion !== null && version !== installedVersion) {
      return { ...judgment, complete: false, stopped: 'claude-cli-version', stopMessage: `the Claude CLI changed from ${installedVersion} to ${version} while judging` };
    }
    let verdict = null;
    for (let attempt = 0; attempt < 2 && !verdict; attempt += 1) {
      let r;
      try {
        r = await call({ system: JUDGE_SYSTEM, user, model, label: `judging ${recordKey(record)}` });
      } catch (error) {
        if (error instanceof BudgetReached) return { ...judgment, complete: false, stopped: error.kind, stopMessage: error.message };
        return { ...judgment, complete: false, stopped: 'judge-call-failed', stopMessage: error.message };
      }
      verdict = r.status === 0 ? parseVerdict(r.json?.result ?? '', keys, findings.length) : null;
    }
    if (verdict && readVersion) {
      const after = await readVersion();
      if (after === null) return { ...judgment, complete: false, stopped: 'no-cli-version', stopMessage: 'claude --version could not be read after a judge call' };
      if (after !== version) return { ...judgment, complete: false, stopped: 'claude-cli-version', stopMessage: `the Claude CLI changed from ${version} to ${after} during a judge call` };
    }
    if (verdict) {
      judgment.judges[model] = verdict;
      if (version !== undefined) judgment.judgeVersions[model] = version;
    }
    else judgment.failures[model] = 'no readable verdict in two attempts';
  }
  const complete = judges.every((m) => judgment.judges[m]);
  return { ...judgment, complete, matches: complete ? Object.fromEntries(keys.map((k) => [k.id, judges.map((m) => judgment.judges[m][k.id])])) : null };
}

/**
 * The CLI versions behind a record's saved verdicts: one per verdict made by a
 * call, `unknown` for a verdict saved without one. Only a complete judgment is
 * used for scoring, so only a complete one counts. A verdict made without a
 * call (a record with no findings) carries none and counts for nothing.
 */
export function judgeVersionsUsed(record, judgment) {
  if (!judgment?.complete || !(record.findings ?? []).length) return [];
  return Object.keys(judgment.judges).map((model) => judgment.judgeVersions?.[model] ?? 'unknown');
}

/**
 * Per key item, the outcome for this record. Without a complete judgment made
 * on these keys and findings every item is `unjudged`. A finding that matched
 * a defect is that defect's, so a known non-defect it also matched is not
 * counted as raised.
 */
export function outcomes(record, keys, judgment, rulings = {}, prefix = '') {
  const fp = fingerprint(keys, record.findings);
  if (!judgment?.complete || judgment.fingerprint !== fp) return keys.map((key) => ({ key, outcome: 'unjudged' }));
  const ruled = rulings[rulingKey(record, keys, prefix)] ?? {};
  const results = keys.map((k) => {
    const [a, b] = judgment.matches[k.id];
    return { key: k, outcome: combine(a, b, ruled[k.id]), indices: [a, b] };
  });
  const claimed = new Set(results.filter((r) => r.indices[0] !== null && r.indices[0] === r.indices[1] && isDefect(r.key)).map((r) => r.indices[0]));
  return results.map(({ key, outcome, indices }) => (
    !isDefect(key) && outcome === 'hit' && indices.every((i) => i === null || claimed.has(i))
      ? { key, outcome: 'miss' }
      : { key, outcome }
  ));
}
