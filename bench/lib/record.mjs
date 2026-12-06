import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Where a run's two artefacts go, and the writing of them. */

/**
 * Both artefacts, under one stamp.
 *
 * Raw records beside the summary: the summary is an argument, and an argument
 * whose evidence was thrown away cannot be rechecked. This repo has already lost
 * one experiment that way — two documents disagree on whether it was four runs
 * or five, because only the conclusion was written down.
 *
 * And the *rendered* report beside the raw one, because the JSON does not carry
 * the caveats — those are prose, generated at render time, and they are the half
 * that says what the numbers may not be used for. A reused log path would
 * silently overwrite an earlier run's report, so each run's artefacts are kept
 * under their own stamp rather than a shared or reused path.
 *
 * One stamp for the pair, computed by the caller before rendering rather than
 * after, so the two files cannot end up named for different instants.
 */
export function persist(root, stamp, record, markdown) {
  const resultsDir = join(root, 'bench/results');
  mkdirSync(resultsDir, { recursive: true });
  const recordPath = join(resultsDir, `${stamp}.json`);
  const reportPath = join(resultsDir, `${stamp}.md`);
  writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`);
  writeFileSync(reportPath, `${markdown}\n`);
  return { recordPath, reportPath };
}
