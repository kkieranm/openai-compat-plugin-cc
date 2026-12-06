// The one definition of a review-benchmark case. Cases live outside this repo
// (see path-guard.mjs); a case directory holds `case.json` plus the `before/`
// and `after/` trees of the change under review. Tooling that writes cases
// imports `validateCase` from here so writer and reader cannot drift.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { UserError } from '../../plugins/oai/scripts/lib/errors.mjs';

const run = promisify(execFile);

const SCHEMA_VERSION = 1;

/**
 * Where a key item came from, and what it asserts. A `fix-commit` item is a
 * defect a later commit fixed; a `review-fixed` item is a defect a review stage
 * found and the author fixed before committing; a `review-dismissed` item is a
 * finding a review stage raised and dismissed with a reason, so a model that
 * raises it again has made a false finding. A `seeded` item is a defect planted
 * by hand in a real change; it counts among all keys, never in the headline.
 */
const KEY_SOURCES = Object.freeze({
  'fix-commit': 'defect',
  'review-fixed': 'defect',
  'review-dismissed': 'non-defect',
  seeded: 'defect',
});

/** The headline stratum: defects a later commit proved real. */
export const HEADLINE_SOURCE = 'fix-commit';

const ID = /^[a-z0-9][a-z0-9._-]*$/;

/** Every problem with `c` as a case definition; empty when it is valid. */
export function validateCase(c) {
  const errors = [];
  if (!c || typeof c !== 'object' || Array.isArray(c)) return ['case must be an object'];
  if (c.schema !== SCHEMA_VERSION) errors.push(`schema must be ${SCHEMA_VERSION}`);
  if (typeof c.id !== 'string' || !ID.test(c.id)) errors.push('id must be a lowercase slug');
  if (typeof c.origin?.repo !== 'string' || c.origin.repo === '') errors.push('origin.repo is required');
  if (!Array.isArray(c.keys) || c.keys.length === 0) {
    errors.push('keys must be a non-empty array');
    return errors;
  }
  const seen = new Set();
  c.keys.forEach((k, i) => {
    const at = `keys[${i}]`;
    if (typeof k?.id !== 'string' || !ID.test(k.id)) errors.push(`${at}.id must be a lowercase slug`);
    else if (seen.has(k.id)) errors.push(`${at}.id ${k.id} is repeated`);
    else seen.add(k.id);
    if (!Object.hasOwn(KEY_SOURCES, k?.source)) errors.push(`${at}.source must be one of ${Object.keys(KEY_SOURCES).join(', ')}`);
    if (typeof k?.file !== 'string' || k.file === '') errors.push(`${at}.file is required`);
    if (typeof k?.summary !== 'string' || k.summary.trim() === '') errors.push(`${at}.summary is required`);
    if (k?.lines !== undefined) {
      const [a, b] = Array.isArray(k.lines) ? k.lines : [];
      if (!(Number.isInteger(a) && Number.isInteger(b) && a >= 1 && b >= a)) errors.push(`${at}.lines must be [start, end] with 1 <= start <= end`);
    }
  });
  if (!c.keys.some((k) => KEY_SOURCES[k?.source] === 'defect')) errors.push('keys must include at least one defect');
  return errors;
}

export const isDefect = (key) => KEY_SOURCES[key.source] === 'defect';

/** Reads and validates `<dir>/case.json`; throws listing every problem. */
export function loadCase(dir) {
  const c = JSON.parse(readFileSync(join(dir, 'case.json'), 'utf8'));
  const errors = validateCase(c);
  if (!existsSync(join(dir, 'after'))) errors.push('after/ tree is missing');
  if (errors.length) throw new UserError(`case ${dir} is invalid:\n- ${errors.join('\n- ')}`);
  return { ...c, dir };
}

// A case repository ignores the user's git configuration (commit signing, a
// global excludes file), so every machine builds the same repository.
const ISOLATED_GIT = Object.freeze({ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });

async function git(args, cwd) {
  return (await run('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 << 20, env: { ...process.env, ...ISOLATED_GIT } })).stdout;
}

/**
 * A fresh repository outside this one whose last commit is `before/` and whose
 * working tree is `after/`, so `/oai:review` sees the change as uncommitted
 * work. The base commit is made even when `before/` is absent (a change that
 * only adds files). Returns the repository's real path.
 */
export async function materializeCase(caseDir, { parent = tmpdir() } = {}) {
  const dir = realpathSync(mkdtempSync(join(parent, 'oai-review-case-')));
  await git(['init', '--quiet', '--initial-branch=main'], dir);
  await git(['config', 'user.email', 'bench@example.com'], dir);
  await git(['config', 'user.name', 'Bench'], dir);
  const before = join(caseDir, 'before');
  if (existsSync(before)) cpSync(before, dir, { recursive: true });
  await git(['add', '-A'], dir);
  await git(['commit', '--quiet', '--allow-empty', '-m', 'base'], dir);
  for (const path of (await git(['ls-files', '-z'], dir)).split('\0').filter(Boolean)) {
    rmSync(join(dir, path), { force: true });
  }
  cpSync(join(caseDir, 'after'), dir, { recursive: true });
  return dir;
}

/** SHA-256 over every file under the case directory, paths and contents. */
export function caseTreeHash(caseDir) {
  const hash = createHash('sha256');
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else hash.update(`${relative(caseDir, path)}\0`).update(readFileSync(path)).update('\0');
    }
  };
  walk(caseDir);
  return hash.digest('hex');
}
