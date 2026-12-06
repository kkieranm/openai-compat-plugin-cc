import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UserError } from '../../plugins/oai/scripts/lib/errors.mjs';

export const REPO_ROOT = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));

/**
 * The real path `p` names, or would name once created: the nearest existing
 * ancestor is resolved through every symlink and the missing tail re-appended,
 * so a not-yet-created `--out` under a link into the repo is still caught.
 * Callers must use the returned path, never the raw flag value. A dangling
 * symlink is refused: writing through it would create its target, wherever
 * that is.
 */
function realTarget(p) {
  let head = resolve(p);
  const tail = [];
  while (!existsSync(head)) {
    let dangling = false;
    try { dangling = lstatSync(head).isSymbolicLink(); } catch { /* absent */ }
    if (dangling) throw new Error(`${head} is a dangling symlink`);
    const parent = dirname(head);
    if (parent === head) break;
    tail.unshift(basename(head));
    head = parent;
  }
  const existing = realpathSync(head);
  return { real: join(existing, ...tail), existing };
}

/**
 * Whether existing directory `dir` is `root` or below it, compared by device
 * and inode so case-insensitive spellings and names like `..x` cannot slip by.
 */
function isInside(dir, root) {
  const r = statSync(root);
  for (let p = dir; ; p = dirname(p)) {
    const s = statSync(p);
    if (s.dev === r.dev && s.ino === r.ino) return true;
    if (dirname(p) === p) return false;
  }
}

/**
 * Private case material (`--cases`) and results (`--out`) must live outside
 * this public repo. Each flag is required, with no default, and refused when its
 * real path is inside `repoRoot`. Returns the resolved real paths.
 */
export function guardPaths(values, { flags = ['cases', 'out'], repoRoot = REPO_ROOT } = {}) {
  const out = {};
  for (const flag of flags) {
    const value = values[flag];
    if (typeof value !== 'string' || value === '') {
      throw new UserError(`--${flag} is required: point it at a directory outside this repository`);
    }
    let target;
    try {
      target = realTarget(value);
    } catch (error) {
      throw new UserError(`--${flag} ${value}: ${error.message}`);
    }
    if (isInside(target.existing, repoRoot)) {
      throw new UserError(`--${flag} ${value} resolves to ${target.real}, inside this public repository; case material and results must live outside it`);
    }
    out[flag] = target.real;
  }
  return out;
}

/**
 * Refuses unless `git config core.hooksPath` in `root` resolves to
 * `<root>/.githooks` and that directory holds an executable `pre-push`, the
 * hook that scans a push for private case material. A relative value is
 * resolved against `root`. A clone that produces benchmark results therefore
 * scans its own pushes.
 */
export function assertHooksEnabled(root = REPO_ROOT) {
  let configured = '';
  try {
    configured = execFileSync('git', ['config', 'core.hooksPath'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { /* unset */ }
  const real = (p) => {
    const abs = resolve(root, p);
    return existsSync(abs) ? realpathSync(abs) : abs;
  };
  if (configured === '' || real(configured) !== real('.githooks')) {
    throw new UserError(`core.hooksPath is ${configured === '' ? 'not set' : `${configured}, not ${join(root, '.githooks')}`} in ${root}, so a push from this clone would not be scanned for private case material; run \`git config core.hooksPath .githooks\` there first`);
  }
  const hook = join(root, '.githooks', 'pre-push');
  try {
    accessSync(hook, constants.X_OK);
  } catch {
    throw new UserError(`${hook} is missing or not executable, so a push from this clone would not be scanned for private case material`);
  }
}
