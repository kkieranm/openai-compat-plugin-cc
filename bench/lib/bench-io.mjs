// What the review-bench drivers share: JSON files on disk, safe file names, and
// the command-line wrapper that prints a user's mistake without a stack.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from '../../plugins/oai/scripts/lib/args.mjs';
import { UserError } from '../../plugins/oai/scripts/lib/errors.mjs';

export const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

/** Writes `value` to a temp file and renames it into place, so a killed run never leaves a truncated file. */
export function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temp, path);
}

/** A file name for `s` that no other arm label maps to. */
export const fileName = (s) => encodeURIComponent(s);

/** Parses `argv` against `spec`; a stray positional is refused. */
export function parseFlags(argv, spec) {
  const { options, positionals } = parseArgs(argv, spec);
  if (positionals.length) throw new UserError(`Refusing: ${positionals.map((t) => `"${t}"`).join(', ')} is not an option this command takes.`, { hint: 'Flags only, each starting with --.' });
  return options;
}

/** Runs `run`; a UserError prints its message and hint, anything else its stack; either sets exit code 1. */
export function runCli(run) {
  return Promise.resolve().then(run).catch((error) => {
    process.stderr.write(error instanceof UserError ? `${error.message}\n${error.hint ? `${error.hint}\n` : ''}` : `${error?.stack ?? error}\n`);
    process.exitCode = 1;
  });
}
