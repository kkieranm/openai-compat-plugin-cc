// What `--json` promises about each attempt record and about inline flag
// values, for any harness that reads the envelope.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCommandLine } from '../plugins/oai/scripts/lib/args.mjs';
import { createLedger } from '../plugins/oai/scripts/lib/attempt-ledger.mjs';
import { REVIEW_SPEC } from '../plugins/oai/scripts/lib/cmd-review.mjs';
import { parseNumber } from '../plugins/oai/scripts/lib/parse-number.mjs';
import { parseSampling } from '../plugins/oai/scripts/lib/sampling.mjs';
import { completionFrames, deltaFrame, respondStream, reviewScenario, runCompanion, scriptOf } from './helpers.mjs';

test('every way a ledger entry can close leaves the same fields', () => {
  // JSON round-tripped, the form a reader sees; this also pins that
  // `markRefused` stays non-enumerable and never appears as a field.
  const body = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };
  const cause = { answerAttempt: 1, degrade: null };
  const ledger = createLedger();
  ledger.begin({ body, cause }).settle({ prefillMs: 12, generationMs: 34 });
  ledger.begin({ body, cause }).fail({ reason: 'transport' }, { prefillMs: 7 });
  // `refuse` closes it, and the NEXT `begin` reclassifies it.
  ledger.begin({ body, cause }).refuse({ reason: null });
  ledger.begin({ body, cause }).fail({ reason: 'shape-rejected' }, {});

  const serialized = JSON.parse(JSON.stringify(ledger.entries()));
  assert.equal(serialized.length, 4);
  assert.deepEqual(serialized.map((e) => e.outcome), ['answered', 'failed', 'refused', 'failed']);
  const expected = ['cause', 'generationMs', 'index', 'maxTokens', 'outcome', 'prefillMs', 'promptChars', 'reason', 'serverResponded', 'waitedMs', 'warmEligible'];
  assert.deepEqual(Object.keys(serialized[0]).sort(), expected, 'an entry carries exactly these fields');
  for (const [n, entry] of serialized.entries()) {
    assert.deepEqual(Object.keys(entry).sort(), expected, `entry ${n + 1} closed with a different shape`);
  }
});

test('a dropped request records no prefill; the attempt that answered does', async () => {
  const blank = (response) => respondStream(response, [
    deltaFrame({ role: 'assistant', content: '' }),
    { ...deltaFrame({}), choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ]);
  const findings = JSON.stringify({
    analysis: 'read each changed file in full',
    findings: [{ file: 'seed.txt', line: 2, severity: 'high', summary: 'a defect', evidence: 'edited' }],
    summary: 'One defect found.',
  });
  const { dir, server, configPath } = await reviewScenario(
    scriptOf([blank, (response) => respondStream(response, completionFrames(findings))]),
    { contextLength: 131_072, provider: { retrySeconds: 0 } },
  );
  const result = await runCompanion(['review', '--json'], { configPath, cwd: dir });
  await server.close();
  assert.equal(result.status, 0, result.stderr);
  const [dropped, answered] = JSON.parse(result.stdout).attempts;
  assert.equal(dropped.outcome, 'failed');
  assert.equal(dropped.prefillMs, null, 'no text arrived, so no prefill was measured');
  assert.notEqual(answered.prefillMs, null, 'the attempt that answered did measure one');
});

test('an inline --flag=value reaches the review exactly as a separate value would, empty ones included', () => {
  const inline = (options) => parseCommandLine(Object.entries(options).map(([k, v]) => `--${k}=${v}`), REVIEW_SPEC).options;
  for (const options of [
    { 'min-p': '' }, { 'top-p': ' ' }, { 'presence-penalty': '-0.5' }, { 'reasoning-effort': 'a=b' }, { 'top-k': '20' },
    { 'enable-thinking': ' FALSE ' },
  ]) {
    assert.deepEqual(parseSampling(inline(options)), parseSampling(options), JSON.stringify(options));
  }
  assert.equal(parseNumber(inline({ temperature: '' }).temperature, 'temperature', { min: 0, max: 2 }), 0);
});
