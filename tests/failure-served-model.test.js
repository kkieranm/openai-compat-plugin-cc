// A failure that follows a reply names the model that served it, so a caller
// scoring the run attributes it to the model that actually answered. A failure
// before any reply names none.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { errorReport } from '../plugins/oai/scripts/lib/review-report.mjs';
import { unparsedReply } from '../plugins/oai/scripts/lib/review-unparsed.mjs';
import { completionFrames, modelList, reasoningFrames, respondJson, respondStream, reviewScenario, runCompanion } from './helpers.mjs';

const SERVED = 'someone-else';
const SHORT_REASONING = 'thinking it over briefly. '.repeat(4);

/** A one-request-at-a-time server: models listing, then `chat(response, n)` per chat request. */
function chatServer(chat) {
  let n = 0;
  return (request, response) => {
    if (!request.url.includes('/chat/completions')) return respondJson(response, modelList('test-model'));
    n += 1;
    return chat(response, n);
  };
}

async function failureOf(handler) {
  const { dir, server, configPath } = await reviewScenario(handler);
  try {
    const result = await runCompanion(['review', '--json', '--max-attempts', '1'], { configPath, cwd: dir });
    assert.equal(result.status, 1, result.stderr);
    return JSON.parse(result.stdout);
  } finally {
    await server.close();
  }
}

test('a reasoning-only reply refused for salvage names the served model on the failure envelope', async () => {
  const envelope = await failureOf(chatServer((res) => respondStream(res, reasoningFrames(SHORT_REASONING, { model: SERVED }))));
  assert.equal(envelope.reason, 'reasoning-only');
  assert.equal(envelope.model, SERVED);
  assert.equal(envelope.modelReported, true);
  assert.equal(envelope.requestedModel, 'test-model');
});

test('a length-capped reply names the served model on the failure envelope', async () => {
  const envelope = await failureOf(chatServer((res) => respondStream(res, completionFrames('{"findings": [', { finishReason: 'length', model: SERVED }))));
  assert.equal(envelope.reason, 'token-exhaustion');
  assert.equal(envelope.model, SERVED);
  assert.equal(envelope.modelReported, true);
  assert.equal(envelope.partial, null, 'the served id rides the error itself, not a partial');
});

test('a reply cut at the reasoning reserve, with no follow-up answered, names the served model', async () => {
  const frame = `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model: SERVED, choices: [{ index: 0, delta: { reasoning_content: 'still reasoning about this commit in great detail. ' }, finish_reason: null }] })}\n\n`;
  const envelope = await failureOf(chatServer((res, n) => {
    if (n > 1) return res.destroy();
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    for (let i = 0; i < 130; i += 1) res.write(frame);
    return undefined;
  }));
  assert.equal(envelope.reason, 'token-reserve-cutoff');
  assert.equal(envelope.model, SERVED);
  assert.equal(envelope.modelReported, true);
});

test('a whitespace-only reply names the served model on the failure envelope', async () => {
  const envelope = await failureOf(chatServer((res) => respondStream(res, completionFrames('   \n ', { model: SERVED }))));
  assert.match(envelope.message, /empty answer/);
  assert.equal(envelope.model, SERVED);
  assert.equal(envelope.modelReported, true);
});

test('a failure before any reply names no served model', async () => {
  const envelope = await failureOf(chatServer((res) => res.destroy()));
  assert.equal(envelope.model, null);
  assert.equal(envelope.modelReported, null);
  assert.equal(envelope.requestedModel, 'test-model');
});

test('the failure envelope copies a served id only as a non-empty string and a boolean', () => {
  const report = (fields) => errorReport(Object.assign(new Error('x'), fields));
  assert.deepEqual([report({ model: 'm', modelReported: true }).model, report({ model: 'm', modelReported: true }).modelReported], ['m', true]);
  assert.deepEqual([report({ model: 'm', modelReported: 'yes' }).model, report({ model: 'm', modelReported: 'yes' }).modelReported], ['m', null]);
  for (const model of ['', 7, {}, null, undefined]) {
    const r = report({ model, modelReported: true });
    assert.deepEqual([r.model, r.modelReported], [null, null], String(model));
  }
});

test('the refusals unparsedReply throws after a reply carry that reply\'s served id', () => {
  const context = { structured: false, profile: { name: 'p' }, ledger: null, salvaged: false };
  const reply = (over) => ({ content: '', reasoning: '', usage: null, model: SERVED, modelReported: true, finishReason: 'stop', ...over });
  const thrown = (result) => {
    try {
      unparsedReply(result, context);
    } catch (error) {
      return error;
    }
    return assert.fail('expected a refusal');
  };
  for (const result of [reply({ finishReason: 'length', content: '{"find' }), reply({ content: '  \n' })]) {
    const error = thrown(result);
    assert.equal(error.model, SERVED);
    assert.equal(error.modelReported, true);
    assert.equal(error.answer, undefined, 'a partial is not attached');
  }
});

test('every throw site that follows a reply carries the served id', () => {
  const read = (path) => readFileSync(new URL(`../plugins/oai/scripts/lib/${path}`, import.meta.url), 'utf8');
  const request = read('review-request.mjs');
  const envelopeBody = request.slice(request.indexOf('function replyEnvelope('), request.indexOf('\n}\n', request.indexOf('function replyEnvelope(')));
  assert.match(envelopeBody, /model: result\.model/);
  assert.match(envelopeBody, /modelReported: result\.modelReported/);
  const answers = (request.match(/failure\.answer = [^;]+;/g) ?? []).filter((assignment) => !/original\.answer/.test(assignment));
  assert.equal(answers.length, 3, 'the reasoning-only, length-capped and empty-answer reply failures');
  for (const assignment of answers) assert.match(assignment, /replyEnvelope\(result\)/, 'every reply failure builds its envelope through replyEnvelope');
  const unparsed = read('review-unparsed.mjs');
  assert.equal((unparsed.match(/\.model = result\.model;/g) ?? []).length, 2, 'the length-capped refusal and the empty-answer refusal');
  assert.equal((unparsed.match(/\.modelReported = result\.modelReported;/g) ?? []).length, 2);
  const stream = read('stream-collect.mjs');
  assert.match(stream, /failure\.answer = answer;/, 'the reserve cutoff carries the raw accumulator');
});
