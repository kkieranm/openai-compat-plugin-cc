// The benchmark report: one row per model, ranked by defects found among the
// headline keys (defects a later fix commit proved real). Only `identical`
// cells, where the model read exactly the canonical request, are scored; the
// rest are counted beside the table. Arms are ranked on the cases every ranked
// arm has a scored run of. Records that were not run the same way (window,
// plugin commit, CLI version, canonical input) are refused rather than ranked.
import { UserError } from '../../plugins/oai/scripts/lib/errors.mjs';
import { tokensPerSecond } from '../../plugins/oai/scripts/lib/throughput.mjs';
import { fileName } from './bench-io.mjs';
import { HEADLINE_SOURCE, isDefect } from './case-schema.mjs';
import { outcomes, recordKey } from './judge.mjs';
import { safeCodeSpan, safeInline } from './markdown-safe.mjs';
import { isFinal, isScored } from './status.mjs';

/** Linear-interpolated quantile; the median of [1, 3] is 2. */
const quantile = (xs, q) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const at = (s.length - 1) * q;
  const lo = Math.floor(at);
  return s[lo] + (s[Math.ceil(at)] - s[lo]) * (at - lo);
};

const SHOWN_FILES = 5;

/**
 * Which of `byVersion` (a map of CLI version to the files made by it) to keep
 * and which to delete: the installed version when it is among them, else the
 * one with the most files (the later version on a tie). Returns the kept
 * version and a description of the other versions' files, each list capped.
 */
export function minorityFiles(byVersion, installed = null) {
  const versions = [...byVersion.keys()].sort();
  const kept = installed !== null && byVersion.has(installed)
    ? installed
    : versions.reduce((best, v) => (best === null || byVersion.get(v).length >= byVersion.get(best).length ? v : best), null);
  const text = versions.filter((v) => v !== kept).map((v) => {
    const files = [...byVersion.get(v)].sort();
    const more = files.length > SHOWN_FILES ? `, and ${files.length - SHOWN_FILES} more` : '';
    return `${files.length} made by ${v}: ${files.slice(0, SHOWN_FILES).join(', ')}${more}`;
  });
  return { kept, text: text.join('; ') };
}

/**
 * Every way `records` were not run alike; empty when they may be ranked
 * together. `allowDiffer` exempts a difference that is expected: `filler` (some
 * runs used --filler). `installedCliVersion` names the CLI version installed
 * now, for the remedy when Claude records span versions.
 */
export function likeForLike(records, { allowDiffer = [], installedCliVersion = null } = {}) {
  const problems = [];
  const distinct = (f) => [...new Set(records.map(f))];
  const windows = distinct((r) => r.window);
  if (windows.length > 1) problems.push(`context windows differ: ${windows.join(', ')}`);
  const shas = distinct((r) => r.plugin?.sha ?? 'unknown');
  if (shas.length > 1) problems.push(`plugin commits differ: ${shas.join(', ')}`);
  if (records.some((r) => r.plugin?.dirty)) problems.push('some runs used uncommitted plugin code');
  const byVersion = new Map();
  const byArm = new Map();
  for (const r of records.filter((x) => x.kind === 'claude' && isFinal(x.status))) {
    const v = r.cliVersion ?? 'unknown';
    if (!byArm.has(r.arm)) byArm.set(r.arm, new Set());
    byArm.get(r.arm).add(v);
    if (!byVersion.has(v)) byVersion.set(v, []);
    byVersion.get(v).push(`runs/${fileName(r.arm)}/${r.caseId}/${r.rep}.json`);
  }
  if (byVersion.size > 1) {
    const { kept, text } = minorityFiles(byVersion, installedCliVersion);
    const named = [...byArm].map(([arm, v]) => `${arm}: ${[...v].sort().join(', ')}`).join('; ');
    problems.push(`Claude records were made by more than one CLI version (${named}); the CLI is part of the harness, so delete the records not made by ${kept} (${text}) and resume to re-run them, or drop an arm with --exclude`);
  }
  const fillers = distinct((r) => r.filler ?? 0);
  if (fillers.length > 1 && !allowDiffer.includes('filler')) problems.push(`runs with and without --filler are mixed: ${fillers.join(', ')}`);
  const inputs = new Map();
  for (const r of records.filter((x) => x.canonicalSha)) {
    if (!inputs.has(r.caseId)) inputs.set(r.caseId, new Set());
    inputs.get(r.caseId).add(r.canonicalSha);
  }
  const drifted = [...inputs].filter(([, s]) => s.size > 1).map(([id]) => id);
  if (drifted.length) problems.push(`cases whose canonical input changed between runs: ${drifted.join(', ')}`);
  return problems;
}

/** Throws unless `records` may be ranked together; see `likeForLike`. */
export function assertLikeForLike(records, options) {
  const problems = likeForLike(records, options);
  if (problems.length) throw new UserError(`refusing to rank records that were not run the same way:\n- ${problems.join('\n- ')}`);
}

/**
 * The arms that can be ranked and the cases they are ranked on. An arm with a
 * scored run is ranked; one without (a failed gate, unfit for every case) is
 * listed apart and does not shrink the set. `cases` holds the cases every
 * ranked arm has at least one scored run of; repetitions are interchangeable,
 * so they are not paired. `fewest` names the ranked arm with the fewest scored
 * cases, the first to drop when the set is empty.
 */
export function commonCaseSet(records) {
  const scored = new Map();
  const all = new Set();
  for (const r of records) {
    all.add(r.arm);
    if (!isScored(r.status)) continue;
    if (!scored.has(r.arm)) scored.set(r.arm, new Set());
    scored.get(r.arm).add(r.caseId);
  }
  const ranked = [...scored.keys()];
  let cases = null;
  for (const set of scored.values()) cases = cases ? new Set([...cases].filter((id) => set.has(id))) : new Set(set);
  const fewest = ranked.reduce((best, arm) => (best === null || scored.get(arm).size < scored.get(best).size ? arm : best), null);
  return { ranked, unranked: [...all].filter((arm) => !scored.has(arm)), cases: cases ?? new Set(), fewest, scoredCases: (arm) => scored.get(arm)?.size ?? 0, scoredSet: (arm) => scored.get(arm) ?? new Set() };
}

/**
 * One row per arm. `judgments` maps a record key to its saved judgment;
 * `cases` maps a case id to its definition. With `common` (a set of case ids),
 * only scored runs of those cases are scored; the others are counted in
 * `leftOut`.
 */
export function tabulate(records, { cases, judgments, rulings = {}, rulingPrefix = '', common = null }) {
  const rows = new Map();
  for (const r of records) {
    if (!rows.has(r.arm)) rows.set(r.arm, { arm: r.arm, kind: r.kind, provider: r.provider, reasoning: r.reasoning ?? null, runs: 0, byStatus: {}, scored: 0, leftOut: 0, cutShort: 0, salvaged: 0, readable: 0, headline: [0, 0], all: [0, 0], falseFindings: 0, splits: 0, unjudged: 0, times: [], speeds: [], costUsd: 0, uncosted: 0, cliOverheadTokens: null, unconfirmed: 0 });
    const row = rows.get(r.arm);
    row.runs += 1;
    row.byStatus[r.status] = (row.byStatus[r.status] ?? 0) + 1;
    row.costUsd += r.costUsd ?? 0;
    if (Number.isFinite(r.cliOverheadTokens)) row.cliOverheadTokens = Math.max(row.cliOverheadTokens ?? 0, r.cliOverheadTokens);
    if (r.salvage) row.salvaged += 1;
    if (r.kind === 'claude' && r.costUsd === null) row.uncosted += 1;
    if (r.kind === 'local' && (typeof r.cutShort === 'boolean' ? r.cutShort : r.finishReason === 'length')) row.cutShort += 1;
    if (!isScored(r.status)) continue;
    if (common && !common.has(r.caseId)) { row.leftOut += 1; continue; }
    row.scored += 1;
    if (r.kind === 'local') {
      const confirmed = r.modelReported === true && r.identityCheckable === true;
      if (!confirmed) row.unconfirmed += 1;
    }
    if (r.readable) row.readable += 1;
    if (Number.isFinite(r.totalMs)) row.times.push(r.totalMs / 1000);
    const speed = r.kind === 'local' ? tokensPerSecond(r.usage, r.generationMs) : null;
    if (speed !== null) row.speeds.push(speed);
    const judgment = judgments[recordKey(r)];
    for (const { key, outcome } of outcomes(r, cases[r.caseId].keys, judgment, rulings, rulingPrefix)) {
      if (outcome === 'unjudged') { row.unjudged += 1; continue; }
      if (outcome === 'split') { row.splits += 1; continue; }
      const hit = outcome === 'hit';
      if (isDefect(key)) {
        row.all[1] += 1;
        if (hit) row.all[0] += 1;
        if (key.source === HEADLINE_SOURCE) {
          row.headline[1] += 1;
          if (hit) row.headline[0] += 1;
        }
      } else if (hit) {
        row.falseFindings += 1;
      }
    }
  }
  return [...rows.values()].map((row) => ({
    ...row,
    timeMedian: quantile(row.times, 0.5),
    timeP90: quantile(row.times, 0.9),
    speed: quantile(row.speeds, 0.5),
  })).sort((a, b) => (b.headline[0] / (b.headline[1] || 1)) - (a.headline[0] / (a.headline[1] || 1)));
}

const fmt = (v, d = 1) => (v === null || v === undefined ? '—' : Number(v).toFixed(d));
const frac = ([n, d]) => (d ? `${n} / ${d}` : '—');

/** A dollar amount: 4 decimals below $1 so small spends do not read as zero, else 2. */
export const formatCost = (usd) => usd.toFixed(Math.abs(usd) < 1 ? 4 : 2);

const statusCounts = (byStatus) => Object.entries(byStatus).map(([s, n]) => `${n} ${safeInline(s)}`).join(', ') || '0';

/** The report as Markdown; throws when the records may not be ranked together. */
export function renderReport(records, context) {
  assertLikeForLike(records, { installedCliVersion: context.installedCliVersion });
  const set = commonCaseSet(records);
  const all = tabulate(records, { ...context, common: set.cases });
  const rows = all.filter((r) => set.ranked.includes(r.arm));
  const confounded = new Set(context.confounded ?? []);
  const notes = [];
  const headerWindow = records[0]?.window;
  const headerSha = String(records[0]?.plugin?.sha ?? '').slice(0, 12);
  const lines = [`Window ${safeInline(headerWindow)} tokens · plugin ${safeInline(headerSha)} · ${new Set(records.map((r) => r.caseId)).size} cases`, ''];
  if (set.cases.size) {
    lines.push(
      `Ranked on the ${set.cases.size} case(s) every ranked model has a scored run of.`,
      '',
      '| Model | Server | Reasoning | Bugs found (fix-commit keys) | Bugs found (all keys) | Readable reviews | False findings on known non-defects | Response time (median / p90, s) | Generation speed (tok/s) | Claude cost ($) | Failed runs (no model answer) | Unscored runs |',
      '|---|---|---|---|---|---|---|---|---|---|---|---|',
    );
    for (const r of rows) {
      const unscored = Object.entries(r.byStatus).filter(([s]) => !isScored(s) && s !== 'failed').map(([s, n]) => `${n} ${safeInline(s)}`).join(', ') || '0';
      const name = `\`${safeCodeSpan(r.arm, '(unnamed)')}\`${confounded.has(r.arm) ? ' (harness-confounded)' : ''}`;
      const cost = r.kind === 'claude' ? `${r.uncosted ? '≥ ' : ''}${formatCost(r.costUsd)}` : '—';
      lines.push(`| ${name} | ${safeInline(r.provider) || '—'} | ${safeInline(r.reasoning) || '—'} | ${frac(r.headline)} | ${frac(r.all)} | ${r.readable} / ${r.scored} | ${r.falseFindings} | ${fmt(r.timeMedian)} / ${fmt(r.timeP90)} | ${fmt(r.speed)} | ${cost} | ${r.byStatus.failed ?? 0} | ${unscored} |`);
    }
  } else if (set.ranked.length) {
    notes.push(`No ranking: no case has a scored run from every ranked model. \`${safeCodeSpan(set.fewest, '(unnamed)')}\` scored the fewest cases (${set.scoredCases(set.fewest)}); drop it with --exclude to rank the others.`);
  } else {
    notes.push('No ranking: no model has a scored run.');
  }
  for (const arm of set.unranked) {
    const row = all.find((r) => r.arm === arm);
    notes.push(`Not ranked, no scored run: \`${safeCodeSpan(arm, '(unnamed)')}\` (${statusCounts(row.byStatus)}).`);
  }
  for (const r of rows.filter((x) => x.leftOut)) {
    const dropped = [...set.scoredSet(r.arm)].filter((id) => !set.cases.has(id)).sort();
    const named = dropped.map((id) => `\`${safeCodeSpan(id, '(unnamed)')}\` (no scored run from ${set.ranked.filter((arm) => !set.scoredSet(arm).has(id)).map((arm) => `\`${safeCodeSpan(arm, '(unnamed)')}\``).join(', ')})`);
    notes.push(`\`${safeCodeSpan(r.arm, '(unnamed)')}\` lost ${r.leftOut} scored run(s) because another model had no scored run of that case: ${named.join('; ')}.`);
  }
  const uncosted = all.reduce((n, r) => n + r.uncosted, 0);
  if (uncosted) notes.push(`${uncosted} Claude run(s) reported no cost, so cost figures marked ≥ are lower bounds.`);
  const cut = all.map((r) => `\`${safeCodeSpan(r.arm, '(unnamed)')}\` ${r.kind === 'local' ? `${r.cutShort} of ${r.runs}` : 'not recorded'}`);
  notes.push(`Records cut short (at the length cap, or out of tokens), so a miss may be a truncated review: ${cut.join('; ')}. Claude records carry no stop reason.`);
  const salvaged = all.map((r) => `\`${safeCodeSpan(r.arm, '(unnamed)')}\` ${r.kind === 'local' ? `${r.salvaged} of ${r.runs}` : 'not applicable'}`);
  notes.push(`Salvaged runs (the first reply failed model-side and the companion sent a follow-up; not ranked, and the follow-up's output is not judged; an arm that salvages often has fewer scored cases, which can shrink the common set): ${salvaged.join('; ')}.`);
  const unconfirmed = all.filter((r) => r.unconfirmed > 0);
  if (unconfirmed.length) notes.push(`Scored runs that named no served model the server confirmed: the server reported none, or cannot confirm one, so a substituted model there cannot be seen: ${unconfirmed.map((r) => `\`${safeCodeSpan(r.arm, '(unnamed)')}\` ${r.unconfirmed} of ${r.scored}`).join('; ')}.`);
  const overheads = all.filter((r) => r.kind === 'claude' && r.cliOverheadTokens).map((r) => r.cliOverheadTokens);
  if (overheads.length) notes.push(`Claude models ran through \`claude -p\`, which adds a fixed block of up to ${Math.max(...overheads)} input tokens and does not let sampling or the canonical reply token budget (\`max_tokens\`) be set.`);
  const splits = rows.reduce((n, r) => n + r.splits, 0);
  if (splits) notes.push(`${splits} key item judgment(s) split between the judges and await an owner ruling (see disagreements.json); they are left out of the counts.`);
  const unjudged = rows.reduce((n, r) => n + r.unjudged, 0);
  if (unjudged) {
    const causes = (context.judgingStopped ?? []).map((c) => UNJUDGED_CAUSES[c] ?? c);
    const why = causes.length ? causes.join('; ') : 'judging did not complete';
    notes.push(`${unjudged} key item(s) are not yet judged (${why}); they are left out of the counts.`);
  }
  for (const arm of context.inertnessUndecided ?? []) notes.push(`The inertness check for \`${safeCodeSpan(arm, '(unnamed)')}\` is undecided, so its row is not known to be free of harness effects.`);
  if (confounded.size) notes.push('"harness-confounded": adding neutral filler to the input moved that model\'s score by more than its repeat-run spread.');
  return [...lines, '', ...notes.map((n) => `- ${n}`)].join('\n');
}

const UNJUDGED_CAUSES = {
  'claude-cli-version': 'judging stopped because the Claude CLI version changed',
  'no-cli-version': 'judging stopped because claude --version could not be read',
  budget: 'judging stopped because the judge budget was reached',
  'unknown-cost': 'judging stopped because a call reported no cost',
  'no-readable-verdict': 'a judge gave no readable verdict',
  'judge-call-failed': 'judging stopped because a judge call failed',
};

/** Per repetition, the share of all defect keys an arm found; identical cells only. */
export function repScores(records, context) {
  const byRep = new Map();
  for (const r of records.filter((x) => isScored(x.status))) {
    const t = tabulate([r], context)[0];
    const [n, d] = byRep.get(r.rep) ?? [0, 0];
    byRep.set(r.rep, [n + t.all[0], d + t.all[1]]);
  }
  return [...byRep.values()].filter(([, d]) => d > 0).map(([n, d]) => n / d);
}

/**
 * The inertness check for one Claude arm: `base` ran on the canonical input,
 * `filler` with neutral filler prepended to the user message. The arm is
 * harness-confounded when the mean score moved by more than the base runs'
 * own spread (max − min across repetitions), both measured on the cases the
 * filler run scored. Each side is judged and tabulated with its own context,
 * since both share record keys.
 */
export function inertness(base, filler, baseContext, fillerContext) {
  const scoredWithFiller = new Set(filler.filter((r) => isScored(r.status)).map((r) => r.caseId));
  const a = repScores(base.filter((r) => scoredWithFiller.has(r.caseId)), baseContext);
  const b = repScores(filler, fillerContext);
  if (a.length < 2 || !b.length) return { decided: false, reason: 'needs at least two base repetitions and one filler repetition' };
  const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
  const shift = Math.abs(mean(b) - mean(a));
  const spread = Math.max(...a) - Math.min(...a);
  return { decided: true, shift, spread, confounded: shift > spread };
}
