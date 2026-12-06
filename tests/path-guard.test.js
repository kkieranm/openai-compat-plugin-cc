import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { guardPaths, REPO_ROOT } from '../bench/lib/path-guard.mjs';
import { tempDir } from './helpers.mjs';

test('accepts --cases and --out outside the repo and returns real paths', () => {
  const root = realpathSync(tempDir('oai-path-guard-'));
  const got = guardPaths({ cases: join(root, 'cases'), out: join(root, 'out', 'run1') });
  assert.equal(got.cases, join(root, 'cases'));
  assert.equal(got.out, join(root, 'out', 'run1'));
});

test('each flag is required, with no default', () => {
  const root = tempDir('oai-path-guard-');
  assert.throws(() => guardPaths({ out: root }), /--cases is required/);
  assert.throws(() => guardPaths({ cases: root }), /--out is required/);
  assert.throws(() => guardPaths({ cases: '', out: root }), /--cases is required/);
});

test('refuses a path inside the repo, the repo root itself included', () => {
  const outside = tempDir('oai-path-guard-');
  assert.throws(() => guardPaths({ cases: outside, out: join(REPO_ROOT, 'bench', 'results', 'x') }), /--out .* inside this public repository/);
  assert.throws(() => guardPaths({ cases: REPO_ROOT, out: outside }), /--cases .* inside this public repository/);
});

test('refuses an outside-looking path that a symlink resolves into the repo, for both flags', () => {
  const root = tempDir('oai-path-guard-');
  const link = join(root, 'looks-outside');
  symlinkSync(REPO_ROOT, link);
  assert.throws(() => guardPaths({ cases: join(link, 'bench'), out: root }), /--cases/);
  assert.throws(() => guardPaths({ cases: root, out: join(link, 'not', 'yet', 'created') }), /--out/);
});

test('a sibling directory sharing the repo name as a prefix is outside', () => {
  const root = realpathSync(tempDir('oai-path-guard-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const sibling = join(root, 'repo-private');
  mkdirSync(sibling);
  assert.deepEqual(guardPaths({ cases: sibling, out: sibling }, { repoRoot: repo }), { cases: sibling, out: sibling });
});

test('a name that merely starts with .. is still inside the repo', () => {
  const outside = tempDir('oai-path-guard-');
  assert.throws(() => guardPaths({ cases: outside, out: join(REPO_ROOT, '..results') }), /--out .* inside/);
});

test('a differently-cased spelling of the repo path is inside it', (t) => {
  const outside = tempDir('oai-path-guard-');
  const upper = join(dirname(REPO_ROOT), REPO_ROOT.split('/').pop().toUpperCase());
  if (upper === REPO_ROOT || !existsSync(upper)) {
    t.skip('this volume is case-sensitive');
    return;
  }
  assert.throws(() => guardPaths({ cases: outside, out: join(upper, 'bench', 'x') }), /--out .* inside/);
});

test('a dangling symlink is refused, wherever it points', () => {
  const root = tempDir('oai-path-guard-');
  const link = join(root, 'dangling');
  symlinkSync(join(REPO_ROOT, 'bench', 'no-such-target-for-path-guard'), link);
  assert.throws(() => guardPaths({ cases: root, out: link }), /--out .* dangling symlink/);
});
