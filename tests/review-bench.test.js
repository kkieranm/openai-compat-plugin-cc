// The review benchmark runner, end to end against a fake model server and a
// stub `claude` executable: canonical capture, both arms, cell status, the
// Claude gate, budget stop and resume.
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureCanonical } from '../bench/lib/capture-server.mjs';
import { HEADLINE_SOURCE, isDefect, loadCase, materializeCase, validateCase } from '../bench/lib/case-schema.mjs';
import { claudeRecord, invokeClaude, readCliVersion } from '../bench/lib/claude-arm.mjs';
import { evaluateGate } from '../bench/lib/claude-gate.mjs';
import { cellStatus, hashRequest, localRecord, MODEL_SIDE_REASONS, modelAnswered, SALVAGE_REASONS, servedWindow } from '../bench/lib/local-arm.mjs';
import { UserError } from '../plugins/oai/scripts/lib/errors.mjs';
import { fileName } from '../bench/lib/bench-io.mjs';
import { compareBench } from '../bench/compare-bench.mjs';
import { assertHooksEnabled } from '../bench/lib/path-guard.mjs';
import { startRecordingProxy } from '../bench/lib/recording-proxy.mjs';
import { parseArms, pluginCommit, pluginIdentity, runBench, SYNTHETIC_CASES } from '../bench/review-bench.mjs';
import { payload } from './findings-fixtures.mjs';
import { isFinal, isScored } from '../bench/lib/status.mjs';
import { chatRequests, closedPort, completionFrames, git, modelList, reasoningFrames, respondJson, respondStream, startFakeServer, tempDir } from './helpers.mjs';

const REPLY = payload([{ file: 'sum.js', line: 3, severity: 'high', summary: 'reads past the end', evidence: 'i <= xs.length' }]);
const FIXTURE = join(SYNTHETIC_CASES, 'off-by-one');
const CLI_VERSION = '2.1.0';

function fakeUpstream() {
  return startFakeServer((r, res) => {
    if (r.url.endsWith('/chat/completions')) respondStream(res, completionFrames(REPLY, { model: 'stub' }));
    else if (r.url === '/v1/models') respondJson(res, modelList('stub'));
    else { res.writeHead(404); res.end(); }
  });
}

/** A `claude` stand-in: answers like `claude -p --output-format json`, logging its argv and stdin. */
function stubClaude({ turns = 1, result = REPLY } = {}) {
  const dir = tempDir('oai-claude-stub-');
  const bin = join(dir, 'claude');
  const log = join(dir, 'calls.jsonl');
  writeFileSync(bin, `#!/usr/bin/env node
let input = '';
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), input, cwd: process.cwd(), entries: require('node:fs').readdirSync(process.cwd()) }) + '\\n');
  const n = input.length;
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, num_turns: ${turns}, result: ${JSON.stringify(result)}, duration_ms: 5, total_cost_usd: 0.01, usage: { input_tokens: 600 + Math.ceil(n / 4), cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 9 } }));
});
`);
  writeFileSync(join(dir, 'package.json'), '{"type":"commonjs"}');
  chmodSync(bin, 0o755);
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  return { bin, calls };
}

function dirs() {
  return { cases: tempDir('oai-rb-cases-'), out: tempDir('oai-rb-out-') };
}

function copyFixture(casesDir, id = 'off-by-one') {
  cpSync(join(SYNTHETIC_CASES, id), join(casesDir, id), { recursive: true });
}

function writeGate(out, label, gate) {
  mkdirSync(join(out, 'gates'), { recursive: true });
  writeFileSync(join(out, 'gates', `${fileName(label)}.json`), JSON.stringify(gate));
}

function failingClaude() {
  const dir = tempDir('oai-claude-fail-');
  const bin = join(dir, 'claude');
  writeFileSync(bin, '#!/bin/sh\ncat >/dev/null\necho \'{"type":"result","is_error":true,"result":"rate limited","total_cost_usd":0}\'\nexit 1\n');
  chmodSync(bin, 0o755);
  return bin;
}

const localDeps = (baseUrl, extra = {}) => ({
  pluginCommit: () => ({ sha: 'test', dirty: false }),
  readProfile: () => ({ raw: { baseUrl, defaultModel: 'stub' }, profile: { baseUrl } }),
  servedWindow: async () => ({ window: null, identityCheckable: null }),
  claudeVersion: async () => CLI_VERSION,
  pluginIdentity: () => ({ tree: 'test', dirty: false }),
  log: () => {},
  ...extra,
});

/** The identity readings a run makes capturing the canonical request of `cases` cases (before and after each), all clean. */
const captureReadings = (cases) => Array(2 * cases).fill({ tree: 'test', dirty: false });

const claudeDeps = (bin, extra = {}) => localDeps('http://unused', { invokeClaude: (a) => invokeClaude({ ...a, bin }), ...extra });

// The canonical and synthetic requests for both fixtures, captured once.
let captured;
before(async () => {
  const d = dirs();
  copyFixture(d.cases, 'off-by-one');
  copyFixture(d.cases, 'inverted-check');
  await runBench({ ...d, claude: ['m'] }, claudeDeps(failingClaude()));
  captured = d.out;
});

/**
 * Case and output directories for a run. `cases` are copied from the synthetic
 * fixtures; `gate` writes a passing gate for that Claude label; `captured`
 * starts the output with the already-captured requests.
 */
function setup({ cases = ['off-by-one'], gate = null, captured: seeded = true } = {}) {
  const d = dirs();
  for (const id of cases) copyFixture(d.cases, id);
  if (gate) writeGate(d.out, gate, { pass: true, reasons: [], oMin: 590, cliVersion: CLI_VERSION });
  if (seeded) for (const dir of ['canonical', 'synthetic']) cpSync(join(captured, dir), join(d.out, dir), { recursive: true });
  return d;
}

test('every synthetic fixture is a valid case', () => {
  for (const id of readdirSync(SYNTHETIC_CASES)) {
    assert.deepEqual(validateCase(JSON.parse(readFileSync(join(SYNTHETIC_CASES, id, 'case.json'), 'utf8'))), [], id);
  }
});

test('the validator names each problem', () => {
  const errors = validateCase({ schema: 1, id: 'Bad Id', origin: {}, keys: [{ id: 'k', source: 'review-dismissed', file: 'a', summary: 's', lines: [3, 1] }] });
  assert.ok(errors.some((e) => /id must be a lowercase slug/.test(e)));
  assert.ok(errors.some((e) => /origin.repo/.test(e)));
  assert.ok(errors.some((e) => /lines must be/.test(e)));
  assert.ok(errors.some((e) => /at least one defect/.test(e)));
  assert.ok(validateCase({ schema: 1, id: 'a', origin: { repo: 'r' }, keys: [{ id: 'k', source: 'guess', file: 'a', summary: 's' }] }).some((e) => /source must be one of/.test(e)));
});

test('a seeded key is a defect outside the headline stratum', () => {
  const key = { id: 'k', source: 'seeded', file: 'a', summary: 's' };
  assert.deepEqual(validateCase({ schema: 1, id: 'a', origin: { repo: 'r' }, keys: [key] }), []);
  assert.equal(isDefect(key), true);
  assert.notEqual(HEADLINE_SOURCE, 'seeded');
});

test('a materialised case shows the change as uncommitted work', async () => {
  const repo = await materializeCase(FIXTURE, { parent: tempDir('oai-rb-case-') });
  const diff = await git(['diff'], repo);
  assert.match(diff, /-  for \(let i = 0; i < xs.length/);
  assert.match(diff, /\+  for \(let i = 0; i <= xs.length/);
});

test('a case repository ignores the user\'s git signing configuration', async () => {
  const dir = tempDir('oai-rb-gitconfig-');
  const config = join(dir, 'gitconfig');
  writeFileSync(config, '[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = false\n');
  const saved = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = config;
  try {
    const repo = await materializeCase(FIXTURE, { parent: tempDir('oai-rb-case-') });
    assert.match(await git(['log', '--format=%s'], repo), /base/);
  } finally {
    if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = saved;
  }
});

test('the canonical request is a system and a user message, stable across captures', async () => {
  const parent = tempDir('oai-rb-case-');
  const a = await captureCanonical(await materializeCase(FIXTURE, { parent }));
  const b = await captureCanonical(await materializeCase(FIXTURE, { parent }));
  assert.deepEqual(a.messages.map((m) => m.role), ['system', 'user']);
  assert.match(a.messages[1].content, /i <= xs\.length/);
  assert.equal(a.sha256, b.sha256);
});

test('cell status: identical, diverged, retried, failed', () => {
  assert.equal(cellStatus({ requests: 1, firstSha: 'a', canonicalSha: 'a' }), 'identical');
  assert.equal(cellStatus({ requests: 1, firstSha: 'b', canonicalSha: 'a' }), 'diverged');
  assert.equal(cellStatus({ requests: 2, firstSha: 'a', canonicalSha: 'a' }), 'retried');
  assert.equal(cellStatus({ requests: 0, firstSha: null, canonicalSha: 'a' }), 'failed');
});

test('the local arm sends the canonical request through the proxy and records a readable run', async () => {
  const server = await fakeUpstream();
  try {
    const d = setup();
    const { written } = await runBench({ ...d, local: ['fake:stub'] }, localDeps(server.baseUrl));
    assert.equal(written.length, 1);
    const [r] = written;
    assert.equal(r.status, 'identical');
    assert.equal(r.readable, true);
    assert.equal(r.findings.length, 1);
    assert.equal(r.window, 61696);
    assert.deepEqual(r.plugin, { sha: 'test', dirty: false });
    const canonical = JSON.parse(readFileSync(join(d.out, 'canonical', 'off-by-one.json'), 'utf8'));
    const chats = chatRequests(server);
    assert.equal(chats.length, 1);
    assert.deepEqual(chats[0].body.messages, canonical.messages);
  } finally {
    await server.close();
  }
});

test('a server serving a smaller window than the bench is unfit and never called', async () => {
  const server = await fakeUpstream();
  try {
    const d = setup();
    const { written } = await runBench({ ...d, local: ['fake:stub'] }, localDeps(server.baseUrl, { servedWindow: async () => ({ window: 4096, identityCheckable: true }) }));
    assert.equal(written[0].status, 'unfit');
    assert.equal(chatRequests(server).length, 0);
  } finally {
    await server.close();
  }
});

test('the Claude arm replays the canonical request through the gated flags from an empty directory', async () => {
  const stub = stubClaude();
  const d = setup({ gate: 'claude-haiku-5-5' });
  const { written } = await runBench({ ...d, claude: ['claude-haiku-5-5'] }, claudeDeps(stub.bin));
  const [r] = written;
  assert.equal(r.status, 'identical');
  assert.equal(r.readable, true);
  assert.equal(r.sampling, 'not settable via claude -p');
  assert.equal(r.cliOverheadTokens, 590);
  const [c] = stub.calls();
  const canonical = JSON.parse(readFileSync(join(d.out, 'canonical', 'off-by-one.json'), 'utf8'));
  assert.equal(c.input, canonical.messages[1].content);
  assert.equal(c.argv[c.argv.indexOf('--system-prompt') + 1], canonical.messages[0].content);
  for (const flag of ['--safe-mode', '--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands']) assert.ok(c.argv.includes(flag), flag);
  assert.equal(c.argv[c.argv.indexOf('--tools') + 1], '');
  assert.equal(c.argv[c.argv.indexOf('--setting-sources') + 1], '');
  assert.deepEqual(c.entries, []);
  assert.equal(existsSync(c.cwd), false, 'the empty working directory is removed afterwards');
});

test('a multi-turn Claude reply is not identical, and an unparseable one is unreadable', () => {
  const call = (json) => ({ status: 0, json: { is_error: false, num_turns: 1, result: REPLY, usage: {}, total_cost_usd: 0, ...json }, stderr: '' });
  assert.equal(claudeRecord({ call: call({ num_turns: 2 }), model: 'm' }).status, 'retried');
  assert.equal(claudeRecord({ call: call({ result: 'I could not review this.' }), model: 'm' }).readable, false);
  assert.equal(claudeRecord({ call: { status: 1, json: null, stderr: 'boom' }, model: 'm' }).status, 'failed');
});

test('a Claude model that fails its gate gets no runs', async () => {
  const stub = stubClaude();
  const d = setup();
  writeGate(d.out, 'm', { pass: false, reasons: ['fixed block is 900 tokens'], oMin: 900, cliVersion: CLI_VERSION });
  const { written } = await runBench({ ...d, claude: ['m'] }, claudeDeps(stub.bin));
  assert.equal(written[0].status, 'skipped');
  assert.match(written[0].reason, /claude gate failed/);
  assert.equal(stub.calls().length, 0);
});

test('the gate rejects drifting overhead, a large fixed block, a second turn or an unparseable reply', () => {
  const ok = { overheads: [601, 602, 601], fixedBlocks: [590], turns: [1, 1], parsed: [true, true, true] };
  assert.equal(evaluateGate(ok).pass, true);
  assert.equal(evaluateGate({ ...ok, overheads: [600, 621] }).pass, false);
  assert.equal(evaluateGate({ ...ok, overheads: [600, 620] }).pass, true);
  assert.equal(evaluateGate({ ...ok, fixedBlocks: [651] }).pass, false);
  assert.equal(evaluateGate({ ...ok, turns: [1, 2] }).pass, false);
  assert.equal(evaluateGate({ ...ok, parsed: [true, false] }).pass, false);
});

test('the Claude budget stops the run, and a re-run resumes from the last finished cell', async () => {
  const stub = stubClaude();
  const d = setup({ cases: ['off-by-one', 'inverted-check'], gate: 'm' });
  const deps = claudeDeps(stub.bin);
  const first = await runBench({ ...d, claude: ['m'], 'claude-budget': '0.005' }, deps);
  assert.equal(first.stopped, 'claude-budget');
  assert.equal(first.written.length, 1);
  const second = await runBench({ ...d, claude: ['m'] }, deps);
  assert.equal(second.written.length, 1);
  assert.notEqual(second.written[0].caseId, first.written[0].caseId);
  assert.equal((await runBench({ ...d, claude: ['m'] }, deps)).written.length, 0);
});

test('a loaded case must carry an after/ tree', () => {
  const d = tempDir('oai-rb-bad-');
  writeFileSync(join(d, 'case.json'), readFileSync(join(FIXTURE, 'case.json')));
  assert.throws(() => loadCase(d), /after\/ tree is missing/);
});

test('a non-numeric Claude budget is refused, not read as unlimited', async () => {
  const d = setup({ captured: false });
  await assert.rejects(runBench({ ...d, claude: ['m'], 'claude-budget': '$0' }, localDeps('http://unused')), /--claude-budget must be a number/);
});

test('an exhausted budget stops before a gate is paid for', async () => {
  const stub = stubClaude();
  const d = setup();
  const r = await runBench({ ...d, claude: ['m'], 'claude-budget': '0' }, claudeDeps(stub.bin));
  assert.equal(r.stopped, 'claude-budget');
  assert.equal(stub.calls().length, 0);
});

test('a gate that cannot finish records its cells as skipped and lets the other arms run', async () => {
  const server = await fakeUpstream();
  try {
    const d = setup();
    const r = await runBench({ ...d, claude: ['m'], local: ['fake:stub'] }, localDeps(server.baseUrl, { invokeClaude: (a) => invokeClaude({ ...a, bin: failingClaude() }) }));
    assert.deepEqual(r.written.map((x) => [x.arm, x.status]), [['fake:stub', 'identical'], ['m', 'skipped']]);
    assert.match(r.written[1].reason, /claude gate did not complete/);
    assert.equal(existsSync(join(d.out, 'gates', 'm.json')), false);
  } finally {
    await server.close();
  }
});

test('a failed cell is tried again on resume; a finished one is not', async () => {
  const d = setup({ gate: 'm' });
  const first = await runBench({ ...d, claude: ['m'] }, claudeDeps(failingClaude()));
  assert.equal(first.written[0].status, 'failed');
  const deps = claudeDeps(stubClaude().bin);
  assert.equal((await runBench({ ...d, claude: ['m'] }, deps)).written[0].status, 'identical');
  assert.equal((await runBench({ ...d, claude: ['m'] }, deps)).written.length, 0);
});

test('a case edited so its request changes is refused with both shas before any arm runs', async () => {
  const d = setup({ gate: 'm', captured: false });
  const stub = stubClaude();
  const deps = claudeDeps(stub.bin);
  await runBench({ ...d, claude: ['m'] }, deps);
  const saved = JSON.parse(readFileSync(join(d.out, 'canonical', 'off-by-one.json'), 'utf8'));
  const callsBefore = stub.calls().length;
  writeFileSync(join(d.cases, 'off-by-one', 'after', 'sum.js'), 'export const changed = true;\n');
  await assert.rejects(runBench({ ...d, claude: ['m'], reps: '2' }, deps), (e) => e instanceof UserError && e.message.includes('off-by-one') && e.message.includes(saved.sha256) && /fresh --out directory/.test(e.message) && /delete that case's canonical file and its records/.test(e.message));
  assert.equal(stub.calls().length, callsBefore, 'no arm ran');
});

test('a saved canonical whose sha256 differs refuses with both shas, and an unchanged one proceeds', async () => {
  const d = setup();
  const path = join(d.out, 'canonical', 'off-by-one.json');
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  const deps = claudeDeps(stubClaude().bin);
  await runBench({ ...d, claude: ['m'], 'claude-budget': '0' }, deps);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).sha256, saved.sha256, 'an unchanged canonical proceeds');
  writeFileSync(path, JSON.stringify({ ...saved, sha256: 'altered' }));
  await assert.rejects(runBench({ ...d, claude: ['m'], 'claude-budget': '0' }, deps), (e) => e instanceof UserError && e.message.includes('altered') && e.message.includes(saved.sha256) && e.message.includes('off-by-one'));
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).sha256, 'altered', 'a refused run leaves the saved canonical alone');
});

test('a saved canonical without max_tokens, or with another max_tokens, refuses with both shas and no local request is made', async () => {
  const server = await fakeUpstream();
  try {
    const d = setup();
    const path = join(d.out, 'canonical', 'off-by-one.json');
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    const { max_tokens: maxTokens, ...old } = saved;
    for (const tampered of [{ ...old, sha256: hashRequest({ messages: saved.messages }) }, { ...saved, max_tokens: maxTokens + 1, sha256: hashRequest({ messages: saved.messages, max_tokens: maxTokens + 1 }) }]) {
      writeFileSync(path, JSON.stringify(tampered));
      await assert.rejects(runBench({ ...d, local: ['fake:stub'] }, localDeps(server.baseUrl)), (e) => e instanceof UserError && e.message.includes(tampered.sha256) && e.message.includes(saved.sha256));
    }
    assert.equal(chatRequests(server).length, 0);
  } finally {
    await server.close();
  }
});

test('a key-only case.json edit refreshes the saved basis, keeps the records, and compare-bench proceeds with no cell re-run', async () => {
  const d = setup({ gate: 'm' });
  const stub = stubClaude();
  const deps = claudeDeps(stub.bin);
  const first = await runBench({ ...d, claude: ['m'] }, deps);
  assert.equal(first.written.length, 1);
  const canonicalPath = join(d.out, 'canonical', 'off-by-one.json');
  const before = JSON.parse(readFileSync(canonicalPath, 'utf8'));
  const casePath = join(d.cases, 'off-by-one', 'case.json');
  const edited = JSON.parse(readFileSync(casePath, 'utf8'));
  edited.keys[0].summary = `${edited.keys[0].summary} (reworded)`;
  writeFileSync(casePath, JSON.stringify(edited, null, 2));
  const callsBefore = stub.calls().length;
  const again = await runBench({ ...d, claude: ['m'] }, deps);
  assert.equal(again.written.length, 0, 'no cell re-run');
  assert.equal(stub.calls().length, callsBefore);
  const after = JSON.parse(readFileSync(canonicalPath, 'utf8'));
  assert.equal(after.sha256, before.sha256);
  assert.notEqual(after.basis.caseTree, before.basis.caseTree, 'the basis names the case as it is now');
  const judge = async () => ({ status: 0, json: { result: JSON.stringify({ matches: { 'off-by-one': 0 } }), total_cost_usd: 0 } });
  const { report } = await compareBench(d, { claudeVersion: async () => CLI_VERSION, invokeClaude: judge, log: () => {} });
  assert.match(report, /`m`/);
});

test('a local effort is sent as reasoning_effort without changing the canonical messages', async () => {
  const server = await fakeUpstream();
  try {
    const d = setup();
    const { written } = await runBench({ ...d, local: ['fake:stub@high'] }, localDeps(server.baseUrl));
    const [chat] = chatRequests(server);
    assert.equal(chat.body.reasoning_effort, 'high');
    assert.equal(written[0].status, 'identical');
    assert.equal(written[0].reasoning, 'high');
  } finally {
    await server.close();
  }
});

test('one out directory never mixes filler and plain runs', async () => {
  const d = setup({ gate: 'm' });
  const deps = claudeDeps(stubClaude().bin);
  await runBench({ ...d, claude: ['m'] }, deps);
  await assert.rejects(runBench({ ...d, claude: ['m'], filler: '600' }, deps), /holds runs made differently \(--filler: 0 there, 600 now\)/);
});

test('a provider whose baseUrl carries a query string is refused', async () => {
  const d = setup({ captured: false });
  const deps = localDeps('http://127.0.0.1:1/v1?tenant=a', { readProfile: () => ({ raw: { baseUrl: 'http://127.0.0.1:1/v1?tenant=a' }, profile: { baseUrl: 'http://127.0.0.1:1/v1' } }) });
  await assert.rejects(runBench({ ...d, local: ['fake:stub'] }, deps), /query string/);
});

test('one out directory never mixes windows or plugin commits', async () => {
  const d = setup({ gate: 'm' });
  const deps = claudeDeps(stubClaude().bin);
  await runBench({ ...d, claude: ['m'] }, deps);
  await assert.rejects(runBench({ ...d, claude: ['m'], window: '4096' }, deps), /--window: 61696 there, 4096 now/);
  await assert.rejects(runBench({ ...d, claude: ['m'], 'allow-dirty': true }, { ...deps, pluginCommit: () => ({ sha: 'other', dirty: true }) }), /the plugin commit: test there, other now; uncommitted plugin code: false there, true now/);
});

test('the budget also stops a gate partway, leaving no gate file', async () => {
  const stub = stubClaude();
  const d = setup();
  const r = await runBench({ ...d, claude: ['m'], 'claude-budget': '0.015' }, claudeDeps(stub.bin));
  assert.equal(r.stopped, 'claude-budget');
  assert.equal(stub.calls().length, 2);
  assert.equal(existsSync(join(d.out, 'gates', 'm.json')), false);
});

test('numeric flags are whole numbers where they count something', async () => {
  const d = setup({ captured: false });
  const deps = localDeps('http://unused');
  await assert.rejects(runBench({ ...d, claude: ['m'], reps: '0' }, deps), /--reps must be an integer at least 1/);
  await assert.rejects(runBench({ ...d, claude: ['m'], window: '1.5' }, deps), /--window must be an integer at least 1/);
  await assert.rejects(runBench({ ...d, claude: ['m'], filler: '-1' }, deps), /--filler must be an integer at least 0/);
});

/** Runs one local cell against a server answering chat requests with `chat`; returns the record and its out dir. */
async function localAgainst(chat, { baseUrl, extra = {} } = {}) {
  const server = await startFakeServer((r, res) => {
    if (r.url.endsWith('/chat/completions')) chat(res);
    else if (r.url === '/v1/models') respondJson(res, modelList('stub'));
    else { res.writeHead(404); res.end(); }
  });
  try {
    const d = setup();
    const { written } = await runBench({ ...d, local: ['fake:stub'] }, localDeps(baseUrl ?? server.baseUrl, extra));
    return { record: written[0], d };
  } finally {
    await server.close();
  }
}

const reasoningOnlyReply = (res) => {
  const frame = (delta, finishReason) => `data: ${JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion.chunk', model: 'stub', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(`${frame({ reasoning_content: 'thinking, briefly.' }, null)}${frame({}, 'stop')}data: [DONE]\n\n`);
};

test('a local cell is failed when the server was unreachable, errored or dropped the stream', async () => {
  const closed = await localAgainst(() => {}, { baseUrl: `http://127.0.0.1:${await closedPort()}/v1` });
  assert.equal(closed.record.status, 'failed');
  const http500 = await localAgainst((res) => respondJson(res, { error: { message: 'boom' } }, 500));
  assert.equal(http500.record.status, 'failed');
  const dropStarted = Date.now();
  const dropped = await localAgainst((res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify(completionFrames(REPLY)[1])}\n\n`);
    setTimeout(() => res.destroy(), 20);
  });
  assert.equal(dropped.record.status, 'failed');
  for (const { record } of [closed, http500, dropped]) assert.equal(record.readable, false);
  assert.equal(dropped.record.reason, 'transport', 'the companion saw the drop as a transport failure');
  assert.ok(Date.now() - dropStarted < 10_000, 'the drop reached the companion without waiting out its idle budget');
});

test('a local cell whose failure carries no reason is failed, and one the model answered is not', () => {
  const proxy = { requests: 1, firstSha: 'a' };
  const review = (attempts) => ({ status: 1, stderr: '', json: { parsed: false, attempts } });
  const status = (attempts) => localRecord({ review: review(attempts), proxy, canonicalSha: 'a' }).status;
  assert.equal(status([{ outcome: 'failed', reason: null }]), 'failed');
  assert.equal(status([{ outcome: 'failed', reason: 'some-new-reason' }]), 'failed');
  assert.equal(status(null), 'failed');
  assert.equal(localRecord({ review: { status: 1, stderr: 'x', json: null }, proxy, canonicalSha: 'a' }).status, 'failed');
  assert.equal(status([{ outcome: 'answered', reason: null }]), 'identical');
  for (const reason of MODEL_SIDE_REASONS) assert.equal(status([{ outcome: 'failed', reason }]), 'identical', reason);
  assert.equal(modelAnswered({ attempts: [{ outcome: 'failed', reason: null }, { outcome: 'answered' }] }), false, 'a first attempt that got no model response is not rescued by a later one');
  assert.equal(modelAnswered({ attempts: [{ outcome: 'refused', reason: null }, { outcome: 'answered' }] }), true);
  assert.equal(modelAnswered({ attempts: [{ outcome: 'failed', reason: 'reasoning-only' }, { outcome: 'failed', reason: null }] }), true, 'the first attempt reached the model');
});

test('a reasoning-only reply is an unreadable scored run, not a failed cell', async () => {
  const { record } = await localAgainst(reasoningOnlyReply);
  assert.equal(record.status, 'identical');
  assert.equal(record.readable, false);
});

test('a failed local cell is tried again on resume', async () => {
  const server = await startFakeServer((r, res) => {
    if (!r.url.endsWith('/chat/completions')) return respondJson(res, modelList('stub'));
    return server.requests.filter((q) => q.url.endsWith('/chat/completions')).length === 1 ? respondJson(res, { error: { message: 'boom' } }, 500) : respondStream(res, completionFrames(REPLY, { model: 'stub' }));
  });
  try {
    const d = setup();
    const deps = localDeps(server.baseUrl);
    assert.equal((await runBench({ ...d, local: ['fake:stub'] }, deps)).written[0].status, 'failed');
    assert.equal((await runBench({ ...d, local: ['fake:stub'] }, deps)).written[0].status, 'identical');
  } finally {
    await server.close();
  }
});

test('a dirty plugin or bench tree is refused before any paid call, unless allowed', async () => {
  const stub = stubClaude();
  const d = setup({ gate: 'm' });
  const dirty = claudeDeps(stub.bin, { pluginCommit: () => ({ sha: 'test', dirty: true }) });
  await assert.rejects(runBench({ ...d, claude: ['m'] }, dirty), /uncommitted changes.*--allow-dirty/);
  assert.equal(stub.calls().length, 0);
  assert.equal(existsSync(join(d.out, 'run-settings.json')), false, 'nothing was claimed');
  const { written } = await runBench({ ...d, claude: ['m'], 'allow-dirty': true }, dirty);
  assert.deepEqual(written[0].plugin, { sha: 'test', dirty: true });
});

test('final Claude records made by another CLI version refuse the run before any gate or paid call, naming the files', async () => {
  const stub = stubClaude();
  const d = setup({ gate: 'm' });
  const first = await runBench({ ...d, claude: ['m'] }, claudeDeps(stub.bin));
  assert.equal(first.written[0].cliVersion, CLI_VERSION);
  const before = stub.calls().length;
  const file = join(d.out, 'runs', 'm', 'off-by-one', '1.json');
  await assert.rejects(
    runBench({ ...d, claude: ['m'] }, claudeDeps(stub.bin, { claudeVersion: async () => '2.2.0' })),
    (e) => e.message.includes('1 final Claude record(s)') && e.message.includes(`${file} (${CLI_VERSION})`) && /installed 2\.2\.0/.test(e.message) && /delete those files.*run with the CLI that made them/.test(e.message),
  );
  assert.equal(stub.calls().length, before, 'no paid call');
  assert.equal(JSON.parse(readFileSync(join(d.out, 'gates', 'm.json'), 'utf8')).cliVersion, CLI_VERSION, 'the gate was not re-run');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).cliVersion, CLI_VERSION);
});

test('a refusal over CLI versions lists at most five files and counts the rest', async () => {
  const d = setup({ gate: 'm' });
  for (let rep = 1; rep <= 7; rep += 1) {
    mkdirSync(join(d.out, 'runs', 'm', 'off-by-one'), { recursive: true });
    writeFileSync(join(d.out, 'runs', 'm', 'off-by-one', `${rep}.json`), JSON.stringify({ kind: 'claude', status: 'identical', cliVersion: CLI_VERSION }));
  }
  await assert.rejects(runBench({ ...d, claude: ['m'] }, claudeDeps(stubClaude().bin, { claudeVersion: async () => '2.2.0' })), (e) => e.message.startsWith('7 final Claude record(s)') && /, and 2 more;/.test(e.message) && !/6\.json/.test(e.message));
});

test('a budget-stopped run resumed after a CLI version change makes no paid call', async () => {
  const stub = stubClaude();
  const d = setup({ cases: ['off-by-one', 'inverted-check'], gate: 'm' });
  const first = await runBench({ ...d, claude: ['m'], 'claude-budget': '0.005' }, claudeDeps(stub.bin));
  assert.equal(first.stopped, 'claude-budget');
  const before = stub.calls().length;
  await assert.rejects(runBench({ ...d, claude: ['m'] }, claudeDeps(stub.bin, { claudeVersion: async () => '2.2.0' })), /made by a Claude CLI other than the installed 2\.2\.0/);
  assert.equal(stub.calls().length, before);
});

test('a saved gate of another CLI version is re-run when no final record of another version exists', async () => {
  const stub = stubClaude();
  const d = setup({ gate: 'm' });
  const { written } = await runBench({ ...d, claude: ['m'] }, claudeDeps(stub.bin, { claudeVersion: async () => '2.2.0' }));
  assert.equal(written[0].cliVersion, '2.2.0');
  assert.equal(JSON.parse(readFileSync(join(d.out, 'gates', 'm.json'), 'utf8')).cliVersion, '2.2.0');
});

test('a CLI update partway through an arm stops the Claude arms before the next paid call', async () => {
  const stub = stubClaude();
  const d = setup({ gate: 'm' });
  const lines = [];
  let reads = 0;
  // Reads: the start-of-run check, the arm's start, then one before and one after each cell.
  const claudeVersion = async () => { reads += 1; return reads <= 4 ? CLI_VERSION : '2.2.0'; };
  const result = await runBench({ ...d, claude: ['m'], reps: '2' }, claudeDeps(stub.bin, { claudeVersion, log: (l) => lines.push(l) }));
  assert.deepEqual(result.written.map((r) => r.cliVersion), [CLI_VERSION]);
  assert.equal(result.stopped, 'claude-cli-version');
  assert.equal(stub.calls().length, 1, 'no call after the change');
  assert.ok(lines.some((l) => /other than the installed 2\.2\.0.*stopping the Claude arms/.test(l)));
  assert.equal(JSON.parse(readFileSync(join(d.out, 'gates', 'm.json'), 'utf8')).cliVersion, CLI_VERSION, 'the gate was not re-run');
});

test('a Claude arm that starts after the CLI updated mid-run stops before its gate', async () => {
  const stub = stubClaude();
  const d = setup({ cases: ['off-by-one'], gate: 'm' });
  let reads = 0;
  const claudeVersion = async () => { reads += 1; return reads <= 4 ? CLI_VERSION : '2.2.0'; };
  const result = await runBench({ ...d, claude: ['m', 'n'] }, claudeDeps(stub.bin, { claudeVersion }));
  assert.deepEqual(result.written.map((r) => r.arm), ['m']);
  assert.equal(result.stopped, 'claude-cli-version');
  assert.equal(existsSync(join(d.out, 'gates', 'n.json')), false, 'no gate was paid for');
});

test('an unreadable CLI version is not refused over records of another version, and leaves its cells skipped', async () => {
  const d = setup({ cases: ['off-by-one', 'inverted-check'], gate: 'm' });
  await runBench({ ...d, claude: ['m'], case: ['off-by-one'] }, claudeDeps(stubClaude().bin));
  const { written } = await runBench({ ...d, claude: ['m'] }, claudeDeps(stubClaude().bin, { claudeVersion: async () => null }));
  assert.deepEqual(written.map((r) => [r.caseId, r.status]), [['inverted-check', 'skipped']]);
});

test('a local-only run proceeds into an out directory holding Claude records of another CLI version', async () => {
  const server = await fakeUpstream();
  try {
    const d = setup({ gate: 'm' });
    await runBench({ ...d, claude: ['m'] }, claudeDeps(stubClaude().bin));
    const { written } = await runBench({ ...d, local: ['fake:stub'] }, localDeps(server.baseUrl, { claudeVersion: async () => '2.2.0' }));
    assert.deepEqual(written.map((r) => [r.arm, r.status]), [['fake:stub', 'identical']]);
  } finally {
    await server.close();
  }
});

test('a CLI update across a gate call keeps the readings taken before it, saves no gate and stops the Claude arms', async () => {
  const stub = stubClaude();
  const d = setup({});
  const lines = [];
  let reads = 0;
  // Reads: the start-of-run check, the arm's start, then one before and one after each gate call.
  const claudeVersion = async () => { reads += 1; return reads <= 5 ? CLI_VERSION : '2.2.0'; };
  const result = await runBench({ ...d, claude: ['m', 'n'] }, claudeDeps(stub.bin, { claudeVersion, log: (l) => lines.push(l) }));
  assert.deepEqual(result.written, []);
  assert.equal(result.stopped, 'claude-cli-version');
  assert.equal(existsSync(join(d.out, 'gates', 'm.json')), false);
  const partial = JSON.parse(readFileSync(join(d.out, 'gates', 'm.partial.json'), 'utf8'));
  assert.equal(partial.cliVersion, CLI_VERSION);
  assert.equal(Object.keys(partial.readings).length, 1, 'only the call made under the starting version was kept');
  assert.equal(stub.calls().length, 2, 'the second arm made no call');
  assert.ok(lines.some((l) => /the Claude CLI changed from 2\.1\.0 to 2\.2\.0 while the m gate ran; stopping the Claude arms/.test(l)), lines.join('\n'));
});

test('a CLI update between two gate calls is caught before the next call is paid for', async () => {
  const stub = stubClaude();
  const d = setup({});
  let reads = 0;
  // Reads: the start-of-run check, the arm's start, before and after the first gate call, then before the second.
  const claudeVersion = async () => { reads += 1; return reads <= 4 ? CLI_VERSION : '2.2.0'; };
  const result = await runBench({ ...d, claude: ['m'] }, claudeDeps(stub.bin, { claudeVersion }));
  assert.equal(result.stopped, 'claude-cli-version');
  assert.equal(stub.calls().length, 1, 'no gate call was made under the new version');
});

test('a CLI update noticed only after the last gate call saves no gate and stops the Claude arms', async () => {
  const first = stubClaude();
  const clean = setup({});
  await runBench({ ...clean, claude: ['m'] }, claudeDeps(first.bin));
  const gateCalls = JSON.parse(readFileSync(join(clean.out, 'gates', 'm.json'), 'utf8')).overheads.length * 3 + 2 + 3;
  const stub = stubClaude();
  const d = setup({});
  const lines = [];
  let afterLast = 0;
  // Every read is the starting version until the gate's calls are done; the read after the last call's own
  // check is the gate's closing check, which sees the update.
  const claudeVersion = async () => {
    if (stub.calls().length < gateCalls) return CLI_VERSION;
    afterLast += 1;
    return afterLast === 1 ? CLI_VERSION : '2.2.0';
  };
  const result = await runBench({ ...d, claude: ['m', 'n'] }, claudeDeps(stub.bin, { claudeVersion, log: (l) => lines.push(l) }));
  assert.deepEqual(result.written, []);
  assert.equal(result.stopped, 'claude-cli-version');
  assert.equal(existsSync(join(d.out, 'gates', 'm.json')), false);
  assert.equal(stub.calls().length, gateCalls, 'the second arm made no call');
  assert.ok(lines.some((l) => /while the m gate ran; stopping the Claude arms/.test(l)), lines.join('\n'));
});

test('a gate stopped by a CLI update resumes under the starting version from its kept readings', async () => {
  const stub = stubClaude();
  const d = setup({});
  let reads = 0;
  await runBench({ ...d, claude: ['m'] }, claudeDeps(stub.bin, { claudeVersion: async () => { reads += 1; return reads <= 5 ? CLI_VERSION : '2.2.0'; } }));
  const callsBefore = stub.calls().length;
  const result = await runBench({ ...d, claude: ['m'] }, claudeDeps(stub.bin));
  const gate = JSON.parse(readFileSync(join(d.out, 'gates', 'm.json'), 'utf8'));
  assert.equal(existsSync(join(d.out, 'gates', 'm.partial.json')), false, 'removed once the verdict is written');
  assert.equal(result.written.length, 1);
  const gateCalls = gate.overheads.length * 3 + 2 + 3;
  assert.equal(stub.calls().length - callsBefore, gateCalls - 1 + 1, 'only the missing readings were taken, then the cell');
});

test('a CLI version unreadable around a gate call stops the Claude arms as unreadable and saves no reading from that call', async () => {
  const stub = stubClaude();
  const d = setup({});
  const lines = [];
  let reads = 0;
  // Reads: the start-of-run check, the arm's start, before the first gate call, then after it.
  const claudeVersion = async () => { reads += 1; return reads <= 3 ? CLI_VERSION : null; };
  const result = await runBench({ ...d, claude: ['m', 'n'] }, claudeDeps(stub.bin, { claudeVersion, log: (l) => lines.push(l) }));
  assert.deepEqual(result.written, []);
  assert.equal(result.stopped, 'no-cli-version');
  assert.equal(existsSync(join(d.out, 'gates', 'm.json')), false);
  assert.equal(existsSync(join(d.out, 'gates', 'm.partial.json')), false, 'the one call made saved no reading');
  assert.equal(stub.calls().length, 1, 'the second arm made no call');
  assert.ok(lines.some((l) => /changed from 2\.1\.0 to unreadable while the m gate ran; stopping the Claude arms/.test(l)), lines.join('\n'));
});

test('a plugin change stops the local arms, and a Claude budget stop after it still reports the plugin change', async () => {
  const server = await fakeUpstream();
  try {
    const d = setup({ cases: ['off-by-one', 'inverted-check'], gate: 'm' });
    // Readings: start, the two captures, then before and after the first local cell.
    const readings = [{ tree: 'test', dirty: false }, ...captureReadings(2), { tree: 'test', dirty: false }, { tree: 't2', dirty: false }];
    const result = await runBench({ ...d, local: ['fake:stub'], claude: ['m'], 'claude-budget': '0.005' }, localDeps(server.baseUrl, { invokeClaude: (a) => invokeClaude({ ...a, bin: stubClaude().bin }), pluginIdentity: () => (readings.length > 1 ? readings.shift() : readings[0]) }));
    assert.deepEqual(result.written.map((r) => r.arm), ['m']);
    assert.equal(result.stopped, 'plugin-changed');
  } finally {
    await server.close();
  }
});

test('a finished record made on another canonical input is redone on resume', async () => {
  const stub = stubClaude();
  const d = setup({ gate: 'm' });
  const deps = claudeDeps(stub.bin);
  await runBench({ ...d, claude: ['m'] }, deps);
  const path = join(d.out, 'runs', 'm', 'off-by-one', '1.json');
  const record = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...record, canonicalSha: 'older' }));
  const again = await runBench({ ...d, claude: ['m'] }, deps);
  assert.equal(again.written.length, 1);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).canonicalSha, record.canonicalSha);
});

/** A `claude` stand-in whose gate reply fails on call number `failOn` (1-based), otherwise as stubClaude. */
function flakyClaude(failOn) {
  const dir = tempDir('oai-claude-flaky-');
  const bin = join(dir, 'claude');
  const counter = join(dir, 'count');
  writeFileSync(join(dir, 'package.json'), '{"type":"commonjs"}');
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
let input = '';
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  const n = (fs.existsSync(${JSON.stringify(counter)}) ? Number(fs.readFileSync(${JSON.stringify(counter)}, 'utf8')) : 0) + 1;
  fs.writeFileSync(${JSON.stringify(counter)}, String(n));
  if (n === ${failOn}) { process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'rate limited' })); process.exit(1); }
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, num_turns: 1, result: ${JSON.stringify(REPLY)}, duration_ms: 5, total_cost_usd: 0.01, usage: { input_tokens: 600 + Math.ceil(input.length / 4), output_tokens: 9 } }));
});
`);
  chmodSync(bin, 0o755);
  return { bin, count: () => Number(readFileSync(counter, 'utf8')) };
}

test('a gate that stopped partway keeps its readings and resumes from them', async () => {
  const flaky = flakyClaude(5);
  const d = setup();
  const deps = claudeDeps(flaky.bin);
  const first = await runBench({ ...d, claude: ['m'] }, deps);
  assert.deepEqual(first.written.map((r) => r.status), ['skipped']);
  assert.equal(existsSync(join(d.out, 'gates', 'm.json')), false);
  const partial = JSON.parse(readFileSync(join(d.out, 'gates', 'm.partial.json'), 'utf8'));
  assert.equal(partial.cliVersion, CLI_VERSION);
  assert.equal(Object.keys(partial.readings).length, 4);
  const callsBefore = flaky.count();
  await runBench({ ...d, claude: ['m'] }, deps);
  assert.equal(existsSync(join(d.out, 'gates', 'm.partial.json')), false, 'removed once the verdict is written');
  assert.ok(existsSync(join(d.out, 'gates', 'm.json')));
  // 5 calls were spent first (4 readings + the failure); a fresh gate costs 18 overhead readings (6 differenced overheads of 3), 2 fixed-block readings and 3 synthetic cases: 23.
  const gateCalls = JSON.parse(readFileSync(join(d.out, 'gates', 'm.json'), 'utf8')).overheads.length * 3 + 2 + 3;
  assert.equal(flaky.count() - callsBefore, gateCalls - 4 + 1, 'only the missing readings were taken, then the cell');
});

test('a partial gate cut from other source text is not reused', async () => {
  const flaky = flakyClaude(5);
  const d = setup();
  await runBench({ ...d, claude: ['m'] }, claudeDeps(flaky.bin));
  const partialPath = join(d.out, 'gates', 'm.partial.json');
  writeFileSync(partialPath, JSON.stringify({ ...JSON.parse(readFileSync(partialPath, 'utf8')), sourceSha: 'other' }));
  const before = flaky.count();
  await runBench({ ...d, claude: ['m'] }, claudeDeps(flaky.bin));
  const gate = JSON.parse(readFileSync(join(d.out, 'gates', 'm.json'), 'utf8'));
  assert.equal(flaky.count() - before, gate.overheads.length * 3 + 2 + 3 + 1, 'every reading was taken again');
});

test('a partial gate from another CLI version is not reused', async () => {
  const flaky = flakyClaude(5);
  const d = setup();
  await runBench({ ...d, claude: ['m'] }, claudeDeps(flaky.bin));
  const before = flaky.count();
  await runBench({ ...d, claude: ['m'] }, claudeDeps(flaky.bin, { claudeVersion: async () => '9.9.9' }));
  const gate = JSON.parse(readFileSync(join(d.out, 'gates', 'm.json'), 'utf8'));
  assert.equal(flaky.count() - before, gate.overheads.length * 3 + 2 + 3 + 1, 'every reading was taken again');
});

/** A stub `claude` whose reply carries no total_cost_usd. */
function uncostedClaude() {
  const dir = tempDir('oai-claude-nocost-');
  const bin = join(dir, 'claude');
  writeFileSync(bin, `#!/bin/sh\ncat >/dev/null\necho '{"type":"result","is_error":false,"num_turns":1,"result":${JSON.stringify(REPLY).replace(/'/g, "'\\''")},"usage":{"input_tokens":700,"output_tokens":9}}'\n`);
  chmodSync(bin, 0o755);
  return bin;
}

test('a call that reports no cost stops further paid calls, leaves its cost unknown and says why', async () => {
  const d = setup({ cases: ['off-by-one', 'inverted-check'], gate: 'm' });
  const lines = [];
  const r = await runBench({ ...d, claude: ['m'] }, claudeDeps(uncostedClaude(), { log: (l) => lines.push(l) }));
  assert.equal(r.stopped, 'claude-unknown-cost');
  assert.equal(r.written.length, 1);
  assert.equal(r.written[0].costUsd, null);
  assert.equal(r.uncosted, 1);
  const stopLine = lines.find((l) => /stopping/.test(l));
  assert.match(stopLine, /no cost.*resume to continue, or skip that case/);
  assert.match(stopLine, /the claude call for m\/inverted-check\/1 reported no cost/);
  assert.doesNotMatch(stopLine, /Infinity|budget/);
});

test('an unknown-cost stop during a gate names the gate call that lost its cost', async () => {
  const d = setup();
  const lines = [];
  const r = await runBench({ ...d, claude: ['m'] }, claudeDeps(uncostedClaude(), { log: (l) => lines.push(l) }));
  assert.equal(r.stopped, 'claude-unknown-cost');
  assert.match(lines.find((l) => /stopping/.test(l)), /the claude call for the m gate reported no cost/);
});

test('an unreadable CLI version runs no Claude arm and records its cells as skipped', async () => {
  const stub = stubClaude();
  const d = setup({ gate: 'm' });
  const lines = [];
  const r = await runBench({ ...d, claude: ['m'] }, claudeDeps(stub.bin, { claudeVersion: async () => null, log: (l) => lines.push(l) }));
  assert.deepEqual(r.written.map((x) => [x.status, x.reason]), [['skipped', 'claude --version could not be read']]);
  assert.equal(stub.calls().length, 0);
  assert.ok(lines.some((l) => /claude --version could not be read, so no Claude arm runs/.test(l)));
});

test('a CLI version that changes across a Claude call keeps no record and skips the next Claude arm entirely', async () => {
  const stub = stubClaude();
  const d = setup({ cases: ['off-by-one'], gate: 'm' });
  const lines = [];
  let reads = 0;
  // Reads: the start-of-run check, the first arm's start, before its call, then after it.
  const claudeVersion = async () => { reads += 1; return reads <= 3 ? CLI_VERSION : '2.2.0'; };
  const result = await runBench({ ...d, claude: ['m', 'n'] }, claudeDeps(stub.bin, { claudeVersion, log: (l) => lines.push(l) }));
  assert.deepEqual(result.written, []);
  assert.equal(result.stopped, 'claude-cli-version');
  assert.equal(stub.calls().length, 1, 'the second arm made no call, gate or cell');
  assert.equal(existsSync(join(d.out, 'gates', 'n.json')), false);
  assert.ok(lines.some((l) => /changed from 2\.1\.0 to 2\.2\.0 during a Claude call, so that call is not kept/.test(l)), lines.join('\n'));
});

test('a CLI version that becomes unreadable across a Claude call keeps no record and stops the Claude arms', async () => {
  const stub = stubClaude();
  const d = setup({ cases: ['off-by-one'], gate: 'm' });
  const lines = [];
  let reads = 0;
  const claudeVersion = async () => { reads += 1; return reads <= 3 ? CLI_VERSION : null; };
  const result = await runBench({ ...d, claude: ['m', 'n'] }, claudeDeps(stub.bin, { claudeVersion, log: (l) => lines.push(l) }));
  assert.deepEqual(result.written, []);
  assert.equal(result.stopped, 'no-cli-version');
  assert.equal(stub.calls().length, 1);
  assert.ok(lines.some((l) => /changed from 2\.1\.0 to unreadable during a Claude call/.test(l)), lines.join('\n'));
});

test('a cell stops its Claude arm when the CLI version becomes unreadable mid-run', async () => {
  const stub = stubClaude();
  const d = setup({ cases: ['off-by-one', 'inverted-check'], gate: 'm' });
  const versions = [CLI_VERSION, CLI_VERSION, null];
  const lines = [];
  const r = await runBench({ ...d, claude: ['m'] }, claudeDeps(stub.bin, { claudeVersion: async () => (versions.length ? versions.shift() : null), log: (l) => lines.push(l) }));
  assert.deepEqual(r.written.map((x) => [x.caseId, x.status, x.reason]), [['inverted-check', 'skipped', 'claude --version could not be read'], ['off-by-one', 'skipped', 'claude --version could not be read']]);
  assert.equal(stub.calls().length, 0);
  assert.ok(lines.some((l) => /could not be read/.test(l)));
});

test('a failed local cell keeps the companion\'s reason, message and each attempt\'s outcome and reason', () => {
  const proxy = { requests: 0, firstSha: null };
  const json = { error: true, reason: 'connection-refused', message: 'could not connect', attempts: [{ outcome: 'failed', reason: 'connection-refused', ms: 4 }] };
  const r = localRecord({ review: { status: 1, stderr: '', json }, proxy, canonicalSha: 'a' });
  assert.equal(r.status, 'failed');
  assert.equal(r.reason, 'connection-refused');
  assert.equal(r.message, 'could not connect');
  assert.deepEqual(r.attempts, [{ outcome: 'failed', reason: 'connection-refused' }]);
  const noJson = localRecord({ review: { status: 1, stderr: 'crash trace', json: null }, proxy, canonicalSha: 'a' });
  assert.equal(noJson.error, 'crash trace');
  assert.equal(noJson.reason, undefined);
});

test('a local record is cut short at the length cap or after token exhaustion', () => {
  const proxy = { requests: 1, firstSha: 'a' };
  const cut = (json) => localRecord({ review: { status: 0, stderr: '', json: { parsed: true, findings: [], ...json } }, proxy, canonicalSha: 'a' }).cutShort;
  assert.equal(cut({ attempts: [{ outcome: 'answered' }], finishReason: 'length' }), true);
  assert.equal(cut({ attempts: [{ outcome: 'failed', reason: 'token-exhaustion' }] }), true);
  assert.equal(cut({ attempts: [{ outcome: 'failed', reason: 'token-reserve-cutoff' }] }), true);
  assert.equal(cut({ attempts: [{ outcome: 'answered' }], finishReason: 'stop' }), false);
  assert.equal(cut({ reason: 'token-exhaustion', attempts: [{ outcome: 'answered' }] }), true, 'the review\'s own reason counts');
  assert.equal(cut({ reason: 'token-reserve-cutoff', attempts: null }), true);
  assert.equal(cut({ reason: 'empty-answer', attempts: [{ outcome: 'answered' }] }), false);
});

test('a reply cut off mid-JSON at the length cap is a cut-short record', async () => {
  const { record } = await localAgainst((res) => respondStream(res, completionFrames(REPLY.slice(0, Math.floor(REPLY.length / 2)), { model: 'stub', finishReason: 'length' })));
  assert.equal(record.cutShort, true);
  assert.equal(record.readable, false);
});

test('local timings come from the companion\'s first-text boundary, not the proxy\'s first byte', async () => {
  const [role, ...rest] = completionFrames(REPLY, { model: 'stub' });
  const { record } = await localAgainst((res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify(role)}\n\n`);
    const keepalive = setInterval(() => res.write(': keepalive\n\n'), 50);
    setTimeout(() => {
      clearInterval(keepalive);
      for (const frame of rest) res.write(`data: ${JSON.stringify(frame)}\n\n`);
      res.end('data: [DONE]\n\n');
    }, 300);
  });
  assert.equal(record.status, 'identical');
  assert.ok(record.firstTokenMs >= 250, `firstTokenMs ${record.firstTokenMs}`);
  assert.ok(record.proxyFirstByteMs < 100, `proxyFirstByteMs ${record.proxyFirstByteMs}`);
  assert.ok(record.proxyTotalMs >= 250);
});

test('a first request refused with a stated output cap and answered on the retry is retried, not failed', async () => {
  let chats = 0;
  const { record } = await localAgainst((res) => {
    chats += 1;
    if (chats > 1) return respondStream(res, completionFrames(REPLY, { model: 'stub' }));
    return respondJson(res, { detail: 'Requested max output tokens exceed projected safe Metal headroom: requested=99999, safe_cap=5000. Reduce max_tokens or free memory.' }, 413);
  });
  assert.equal(chats, 2);
  assert.equal(record.status, 'retried');
  assert.equal(record.readable, true);
});

test('the bench\'s salvage reasons match the plugin\'s and are model-side, and every model-side reason is one the plugin writes', () => {
  const lib = join(import.meta.dirname, '..', 'plugins', 'oai', 'scripts', 'lib');
  const source = readFileSync(join(lib, 'review-request.mjs'), 'utf8');
  const match = /const SALVAGE_REASONS = new Set\(\[([^\]]*)\]\)/.exec(source);
  assert.notEqual(match, null, 'review-request.mjs still declares SALVAGE_REASONS as a Set literal');
  const plugin = [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual([...SALVAGE_REASONS].sort(), plugin.sort());
  for (const reason of SALVAGE_REASONS) assert.ok(MODEL_SIDE_REASONS.includes(reason), reason);
  const sources = readdirSync(lib).filter((f) => f.endsWith('.mjs')).map((f) => readFileSync(join(lib, f), 'utf8')).join('\n');
  for (const reason of MODEL_SIDE_REASONS) assert.ok(sources.includes(`'${reason}'`) || sources.includes(`"${reason}"`), `${reason} is written by the plugin`);
});

test('a client that abandons a streaming reply closes the upstream connection', async () => {
  let upstreamClosed;
  let upstream;
  const closed = new Promise((resolve) => { upstreamClosed = resolve; });
  const server = await startFakeServer((r, res) => {
    upstream = res;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': started\n\n');
    res.on('close', () => upstreamClosed(true));
  });
  const proxy = await startRecordingProxy(server.baseUrl);
  try {
    const abandoned = new Promise((resolve, reject) => {
      const req = httpRequest(`${proxy.baseUrl}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
        res.once('data', () => { req.destroy(); resolve(); });
      });
      req.on('error', () => {});
      req.end(JSON.stringify({ messages: [] }));
      setTimeout(() => reject(new Error('no reply to abandon')), 3_000).unref();
    });
    await abandoned;
    const outcome = await Promise.race([closed, new Promise((resolve) => setTimeout(() => resolve(false), 1_500))]);
    assert.equal(outcome, true, 'the server saw its connection close');
  } finally {
    upstream?.socket?.destroy();
    await proxy.close();
    await server.close();
  }
});

test('an unreachable upstream is answered with a 502 naming the proxy, not a dropped connection', async () => {
  const proxy = await startRecordingProxy(`http://127.0.0.1:${await closedPort()}/v1`);
  try {
    const outcome = await new Promise((resolve) => {
      const req = httpRequest(`${proxy.baseUrl}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      req.on('error', (error) => resolve({ error: error.code }));
      req.end(JSON.stringify({ messages: [] }));
      setTimeout(() => resolve({ error: 'still open' }), 2_000).unref();
    });
    assert.equal(outcome.status, 502, JSON.stringify(outcome));
    assert.match(outcome.body, /bench proxy: /);
  } finally {
    await proxy.close();
  }
});

test('an upstream stream that ends unfinished destroys the client\'s response at once', async () => {
  const server = await startFakeServer((r, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'transfer-encoding': 'chunked' });
    res.write(': started\n\n');
    setTimeout(() => res.socket.destroy(), 30);
  });
  const proxy = await startRecordingProxy(server.baseUrl);
  try {
    const started = Date.now();
    const outcome = await new Promise((resolve) => {
      const req = httpRequest(`${proxy.baseUrl}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
        res.on('data', () => {});
        res.on('end', () => resolve(res.complete ? 'complete' : 'incomplete'));
        res.on('error', () => resolve('error'));
        res.on('close', () => resolve(res.complete ? 'complete' : 'incomplete'));
      });
      req.on('error', () => resolve('error'));
      req.end(JSON.stringify({ messages: [] }));
      setTimeout(() => resolve('still open'), 2_000).unref();
    });
    assert.ok(outcome === 'incomplete' || outcome === 'error', `the client's response ended ${outcome}`);
    assert.ok(Date.now() - started < 2_000);
  } finally {
    await proxy.close();
    await server.close();
  }
});

test('the local arms stop before the next cell when the plugin identity changes, and records written before stand', async () => {
  const server = await fakeUpstream();
  try {
    const d = setup({ cases: ['off-by-one', 'inverted-check'] });
    // Readings: start, the two captures, then before and after each cell.
    const readings = [{ tree: 'test', dirty: false }, ...captureReadings(2), { tree: 'test', dirty: false }, { tree: 'test', dirty: false }, { tree: 't2', dirty: false }];
    const lines = [];
    const result = await runBench({ ...d, local: ['fake:stub'] }, localDeps(server.baseUrl, { pluginIdentity: () => (readings.length > 1 ? readings.shift() : readings[0]), log: (l) => lines.push(l) }));
    assert.equal(result.written.length, 1);
    assert.equal(result.stopped, 'plugin-changed');
    assert.equal(chatRequests(server).length, 1);
    assert.ok(lines.some((l) => /committed plugins\/ tree.*changed since the run started/.test(l)), lines.join('\n'));
  } finally {
    await server.close();
  }
});

test('a plugin identity that changes while a local cell runs writes no record for that cell and stops the local arms', async () => {
  const server = await fakeUpstream();
  try {
    const d = setup({ cases: ['off-by-one', 'inverted-check'] });
    const t1 = { tree: 'test', dirty: false };
    const readings = [t1, ...captureReadings(2), t1, { tree: 't2', dirty: false }];
    const lines = [];
    const result = await runBench({ ...d, local: ['fake:stub'] }, localDeps(server.baseUrl, { pluginIdentity: () => (readings.length > 1 ? readings.shift() : readings[0]), log: (l) => lines.push(l) }));
    assert.equal(result.written.length, 0);
    assert.equal(result.stopped, 'plugin-changed');
    assert.equal(chatRequests(server).length, 1);
    assert.ok(lines.some((l) => /changed while a local cell ran.*that cell is not kept/.test(l)), lines.join('\n'));
    assert.equal(existsSync(join(d.out, 'runs', fileName('fake:stub'))), false, 'no record directory');
  } finally {
    await server.close();
  }
});

test('once the plugin identity changes, later local arms run no cell even if the change is reverted', async () => {
  const server = await fakeUpstream();
  try {
    const d = setup({ cases: ['off-by-one', 'inverted-check'] });
    const t1 = { tree: 'test', dirty: false };
    const readings = [t1, ...captureReadings(2), t1, t1, { tree: 't2', dirty: false }, t1];
    const result = await runBench({ ...d, local: ['fake:stub', 'fake:stub@high'] }, localDeps(server.baseUrl, { pluginIdentity: () => (readings.length > 1 ? readings.shift() : readings[0]) }));
    assert.equal(result.written.length, 1);
    assert.equal(result.stopped, 'plugin-changed');
    assert.equal(chatRequests(server).length, 1);
  } finally {
    await server.close();
  }
});

test('a plugins edit made after a clean start stops the local arms, and a dirty start says later edits are not detected', async () => {
  const server = await fakeUpstream();
  try {
    const d = setup({ cases: ['off-by-one', 'inverted-check'] });
    const readings = [{ tree: 'test', dirty: false }, { tree: 'test', dirty: true }];
    const lines = [];
    const result = await runBench({ ...d, local: ['fake:stub'] }, localDeps(server.baseUrl, { pluginIdentity: () => (readings.length > 1 ? readings.shift() : readings[0]), log: (l) => lines.push(l) }));
    assert.equal(result.written.length, 0);
    assert.equal(result.stopped, 'plugin-changed');
    assert.ok(lines.some((l) => /uncommitted state \(clean to dirty\)/.test(l)));
    const dirtyStart = [];
    await runBench({ ...setup(), local: ['fake:stub'], 'allow-dirty': true }, localDeps(server.baseUrl, { pluginCommit: () => ({ sha: 'test', dirty: true }), pluginIdentity: () => ({ tree: 't', dirty: true }), log: (l) => dirtyStart.push(l) }));
    assert.ok(dirtyStart.some((l) => /not detected/.test(l)));
  } finally {
    await server.close();
  }
});

test('the plugin identity is the committed plugins tree and whether plugins/ is dirty, untracked files included', async () => {
  const root = tempDir('oai-rb-identity-');
  await git(['init', '-q'], root);
  await git(['config', 'status.showUntrackedFiles', 'no'], root);
  mkdirSync(join(root, 'plugins'));
  writeFileSync(join(root, 'plugins', 'a.mjs'), 'x\n');
  writeFileSync(join(root, 'README.md'), 'r\n');
  await git(['add', '.'], root);
  const commit = (m) => git(['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', m], root);
  await commit('c');
  const tree = (await git(['rev-parse', 'HEAD:plugins'], root)).trim();
  assert.deepEqual(pluginIdentity(root), { tree, dirty: false });
  writeFileSync(join(root, 'README.md'), 'changed\n');
  assert.deepEqual(pluginIdentity(root), { tree, dirty: false }, 'a change outside plugins/ is not the plugin');
  writeFileSync(join(root, 'plugins', 'new.mjs'), 'n\n');
  assert.deepEqual(pluginIdentity(root), { tree, dirty: true }, 'an untracked file counts');
  await git(['add', '.'], root);
  await commit('d');
  const next = pluginIdentity(root);
  assert.notEqual(next.tree, tree);
  assert.equal(next.dirty, false);
});

test('a budget stop still names the budget', async () => {
  const lines = [];
  const d = setup({ cases: ['off-by-one', 'inverted-check'], gate: 'm' });
  await runBench({ ...d, claude: ['m'], 'claude-budget': '0.005' }, claudeDeps(stubClaude().bin, { log: (l) => lines.push(l) }));
  assert.ok(lines.some((l) => /claude budget \$0\.005 reached; stopping before/.test(l)));
});

const REASONING = 'still reasoning about this change in great detail. '.repeat(20);

/** A server whose first chat request streams reasoning only; every later one goes to `followUp`. */
async function reasoningOnlyServer(followUp) {
  let chats = 0;
  const server = await startFakeServer((r, res) => {
    if (!r.url.endsWith('/chat/completions')) return respondJson(res, modelList('stub'));
    chats += 1;
    return chats === 1 ? respondStream(res, reasoningFrames(REASONING, { model: 'stub' })) : followUp(res);
  });
  return server;
}

/** Runs one local cell against `server`; returns its record, a rerun's written count and the chat requests seen. */
async function salvagedRun(server) {
  try {
    const d = setup();
    const deps = localDeps(server.baseUrl);
    const { written } = await runBench({ ...d, local: ['fake:stub'] }, deps);
    const seen = chatRequests(server).length;
    const again = await runBench({ ...d, local: ['fake:stub'] }, deps);
    return { record: written[0], redone: again.written.length, seen, after: chatRequests(server).length };
  } finally {
    await server.close();
  }
}

const SALVAGE_ANSWER = payload([{ file: 'sum.js', line: 3, severity: 'high', summary: 'concluded from partial reasoning', evidence: 'i <= xs.length' }]);

function assertSalvaged(record) {
  assert.equal(record.status, 'retried');
  assert.equal(isScored(record.status), false);
  assert.equal(record.readable, false);
  assert.deepEqual(record.findings, []);
  assert.equal(record.usage, null);
  assert.equal(record.finishReason, null);
  assert.equal(record.cutShort, false, 'a reasoning-only first reply is not cut short');
  assert.ok(record.firstTokenMs === null || Number.isFinite(record.firstTokenMs));
  assert.equal(record.totalMs, record.firstTokenMs === null || record.generationMs === null ? null : record.firstTokenMs + record.generationMs, 'timings are the first attempt\'s');
}

test('a reasoning-only first reply with an answered follow-up is retried, never scored, and is not redone', async () => {
  const { record, redone, seen, after } = await salvagedRun(await reasoningOnlyServer((res) => respondStream(res, completionFrames(SALVAGE_ANSWER, { model: 'stub' }))));
  assertSalvaged(record);
  assert.equal(record.salvage.readable, true);
  assert.equal(record.salvage.findings.length, 1);
  assert.equal(record.salvage.finishReason, 'stop');
  assert.equal(seen, 2, 'the follow-up was sent');
  assert.equal(redone, 0);
  assert.equal(after, 2, 'no request on resume');
});

test('a reasoning-only first reply with a dropped follow-up is retried the same way and is not redone', async () => {
  const { record, redone, after } = await salvagedRun(await reasoningOnlyServer((res) => res.destroy()));
  assertSalvaged(record);
  assert.equal(record.salvage.readable, false);
  assert.deepEqual(record.salvage.findings, []);
  assert.equal(redone, 0);
  assert.equal(after, 2);
});

test('a model-side first failure with no follow-up is not counted as salvaged', () => {
  const review = { status: 1, stderr: '', json: { error: true, reason: 'reasoning-only', attempts: [{ outcome: 'failed', reason: 'reasoning-only' }] } };
  const record = localRecord({ review, proxy: { requests: 1, firstSha: 's' }, canonicalSha: 's' });
  assert.equal(record.status, 'identical');
  assert.equal(record.salvage, undefined);
});

test('a first request dropped before any reply is failed', async () => {
  const { record } = await salvagedRun(await startFakeServer((r, res) => (r.url.endsWith('/chat/completions') ? res.destroy() : respondJson(res, modelList('stub')))));
  assert.equal(record.status, 'failed');
  assert.equal(record.salvage, undefined);
});

test('a salvaged record takes its timings and cut-short flag from the first attempt only', () => {
  const attempts = [{ outcome: 'failed', reason: 'token-reserve-cutoff', prefillMs: 120, generationMs: 300 }, { outcome: 'answered', prefillMs: 5, generationMs: 6 }];
  const json = { parsed: true, findings: [{ file: 'a', line: 1, summary: 'x' }], attempts, finishReason: 'stop', usage: { completion_tokens: 9 }, durationMs: 9999, prefillMs: 5, generationMs: 6 };
  const r = localRecord({ review: { status: 0, stderr: '', json }, proxy: { requests: 2, firstSha: 'a', proxyFirstByteMs: 77, proxyTotalMs: 4321 }, canonicalSha: 'a' });
  assert.equal(r.status, 'retried');
  assert.deepEqual([r.proxyFirstByteMs, r.proxyTotalMs], [77, 4321], 'the proxy\'s readings are kept beside the companion\'s');
  assert.deepEqual([r.firstTokenMs, r.totalMs, r.generationMs], [120, 420, 300]);
  assert.equal(r.cutShort, true);
  assert.deepEqual([r.usage, r.finishReason, r.readable, r.findings], [null, null, false, []]);
  assert.equal(r.salvage.findings.length, 1);
  const noTimes = localRecord({ review: { status: 0, stderr: '', json: { ...json, attempts: [{ outcome: 'failed', reason: 'reasoning-only', prefillMs: null, generationMs: null }, attempts[1]] } }, proxy: { requests: 2, firstSha: 'a' }, canonicalSha: 'a' });
  assert.deepEqual([noTimes.firstTokenMs, noTimes.totalMs, noTimes.generationMs], [null, null, null]);
  assert.equal(localRecord({ review: { status: 0, stderr: '', json }, proxy: { requests: 2, firstSha: 'b' }, canonicalSha: 'a' }).status, 'retried', 'a salvaged cell is retried whatever the first request carried');
});

test('an unsalvaged record takes its timings from the last attempt that answered', () => {
  const attempts = [{ outcome: 'answered', prefillMs: 10, generationMs: 20 }, { outcome: 'failed', reason: 'empty-answer', prefillMs: 1, generationMs: 1 }, { outcome: 'answered', prefillMs: 30, generationMs: 40 }];
  const r = localRecord({ review: { status: 0, stderr: '', json: { parsed: true, findings: [], attempts } }, proxy: { requests: 3, firstSha: 'a' }, canonicalSha: 'a' });
  assert.deepEqual([r.firstTokenMs, r.generationMs, r.totalMs], [30, 40, 70]);
});

test('a first attempt that failed without a model response leaves the cell failed whatever followed, and a refused first attempt is retried', () => {
  const run = (attempts) => localRecord({ review: { status: 0, stderr: '', json: { parsed: true, findings: [], attempts } }, proxy: { requests: 2, firstSha: 'a' }, canonicalSha: 'a' }).status;
  assert.equal(run([{ outcome: 'failed', reason: 'transport' }, { outcome: 'answered' }]), 'failed');
  assert.equal(run([{ outcome: 'failed', reason: null }, { outcome: 'answered' }]), 'failed');
  assert.equal(run([{ outcome: 'refused', reason: null }, { outcome: 'answered' }]), 'retried');
  assert.equal(run([{ outcome: 'failed', reason: 'empty-answer' }, { outcome: 'answered' }]), 'retried', 'a model-side failure with no salvage reason is not a salvage');
});

test('the canonical request stores max_tokens, and its sha covers messages and max_tokens', async () => {
  const d = setup({ captured: false });
  await runBench({ ...d, claude: ['m'], 'claude-budget': '0' }, claudeDeps(stubClaude().bin));
  const saved = JSON.parse(readFileSync(join(d.out, 'canonical', 'off-by-one.json'), 'utf8'));
  assert.ok(Number.isInteger(saved.max_tokens));
  assert.equal(saved.sha256, hashRequest({ messages: saved.messages, max_tokens: saved.max_tokens }));
  assert.notEqual(saved.sha256, hashRequest({ messages: saved.messages, max_tokens: saved.max_tokens + 1 }));
  const fresh = await captureCanonical(await materializeCase(FIXTURE, { parent: tempDir('oai-rb-case-') }));
  assert.equal(fresh.max_tokens, saved.max_tokens);
});

test('Claude records say max_tokens is not settable, beside the sampling note', () => {
  const call = { status: 0, json: { is_error: false, num_turns: 1, result: REPLY, usage: {}, total_cost_usd: 0 }, stderr: '' };
  const r = claudeRecord({ call, model: 'm' });
  assert.equal(r.maxTokens, 'not settable via claude -p');
  assert.equal(r.sampling, 'not settable via claude -p');
});

/** A `claude` stand-in on PATH whose `--version` runs `body`. */
function versionStub(body) {
  const dir = tempDir('oai-claude-version-');
  writeFileSync(join(dir, 'claude'), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, 'claude'), 0o755);
  return dir;
}

test('readCliVersion reads the version from `claude --version` on PATH and is null when it fails', async () => {
  const saved = process.env.PATH;
  try {
    process.env.PATH = `${versionStub('[ "$1" = "--version" ] && echo "2.3.4 (Claude Code)"')}:${saved}`;
    assert.equal(await readCliVersion(), '2.3.4 (Claude Code)');
    process.env.PATH = `${versionStub('echo broken >&2; exit 3')}:${saved}`;
    assert.equal(await readCliVersion(), null);
    process.env.PATH = `${versionStub('exit 0')}:${saved}`;
    assert.equal(await readCliVersion(), null, 'an empty answer is no version');
  } finally {
    process.env.PATH = saved;
  }
});

test('the plugin commit check reads the checkout: changes under plugins/ or bench/ are dirty, others are not', async () => {
  const root = tempDir('oai-rb-commit-');
  await git(['init', '-q'], root);
  for (const dir of ['plugins', 'bench']) {
    mkdirSync(join(root, dir));
    writeFileSync(join(root, dir, 'a.mjs'), 'x\n');
  }
  writeFileSync(join(root, 'README.md'), 'r\n');
  await git(['add', '.'], root);
  await git(['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'c'], root);
  const head = (await git(['rev-parse', 'HEAD'], root)).trim();
  assert.deepEqual(pluginCommit(root), { sha: head, dirty: false });
  writeFileSync(join(root, 'README.md'), 'changed\n');
  assert.equal(pluginCommit(root).dirty, false);
  writeFileSync(join(root, 'plugins', 'a.mjs'), 'changed\n');
  assert.equal(pluginCommit(root).dirty, true);
  await git(['checkout', '--', 'plugins'], root);
  await git(['config', 'status.showUntrackedFiles', 'no'], root);
  writeFileSync(join(root, 'bench', 'new.mjs'), 'n\n');
  assert.equal(pluginCommit(root).dirty, true, 'an untracked file counts even when git is configured to hide them');
});

const answered = (over = {}) => ({ status: 0, stderr: '', json: { parsed: true, findings: [], attempts: [{ outcome: 'answered' }], requestedModel: 'stub', model: 'stub', modelReported: true, ...over } });
const recordOf = (review) => localRecord({ review, proxy: { requests: 1, firstSha: 'a' }, canonicalSha: 'a' });

test('a reply from another model than requested is substituted: not scored, not final, tried again', () => {
  const r = recordOf(answered({ model: 'other' }));
  assert.equal(r.status, 'substituted');
  assert.equal(isScored(r.status), false);
  assert.equal(isFinal(r.status), false);
  assert.deepEqual(r.substitution, { requested: 'stub', served: 'other' });
  assert.equal(r.servedModel, 'other');
});

test('a reply naming the declared served id, or the requested id, is identical', () => {
  const declared = recordOf(answered({ model: 'stub-alias', declaredServedModel: 'stub-alias' }));
  assert.equal(declared.status, 'identical');
  assert.equal(declared.declaredServedModel, 'stub-alias');
  assert.equal(declared.substitution, undefined);
  const unreported = recordOf(answered({ modelReported: false }));
  assert.equal(unreported.status, 'identical');
  assert.equal(unreported.modelReported, false);
});

test('a failure envelope that names no served model is scored with modelReported null', () => {
  const r = recordOf({ status: 1, stderr: '', json: { parsed: false, attempts: [{ outcome: 'failed', reason: 'token-exhaustion' }] } });
  assert.equal(r.status, 'identical');
  assert.equal(r.modelReported, null);
  assert.equal(r.servedModel, null);
});

test('a model-side failure envelope naming another model is substituted, and one naming the requested model is scored', () => {
  for (const reason of MODEL_SIDE_REASONS) {
    const failed = (model) => ({ status: 1, stderr: '', json: { parsed: false, reason, requestedModel: 'stub', model, modelReported: true, attempts: [{ outcome: 'failed', reason }] } });
    const swapped = recordOf(failed('other'));
    assert.equal(swapped.status, 'substituted', reason);
    assert.deepEqual(swapped.substitution, { requested: 'stub', served: 'other' }, reason);
    const same = recordOf(failed('stub'));
    assert.equal(same.status, 'identical', reason);
    assert.equal(same.modelReported, true);
    const declared = recordOf({ status: 1, stderr: '', json: { ...failed('stub-alias').json, declaredServedModel: 'stub-alias' } });
    assert.equal(declared.status, 'identical', `${reason}: a declared pairing is honoured`);
  }
});

test('a failure before any reply carries no served id and stays failed', () => {
  const r = recordOf({ status: 1, stderr: '', json: { parsed: false, reason: 'connection-refused', requestedModel: 'stub', model: null, modelReported: null, attempts: [{ outcome: 'failed', reason: 'connection-refused' }] } });
  assert.equal(r.status, 'failed');
  assert.equal(r.substitution, undefined);
});

const salvageJson = (second, over = {}) => ({ parsed: false, requestedModel: 'stub', model: 'stub', modelReported: true, attempts: [{ outcome: 'failed', reason: 'reasoning-only' }, second], ...over });
const salvagedRecord = (json, identityCheckable = true) => localRecord({ review: { status: json.parsed ? 0 : 1, stderr: '', json }, proxy: { requests: 2, firstSha: 'a' }, canonicalSha: 'a', identityCheckable });

test('a salvaged cell is retried and never substituted, whichever model answered the follow-up', () => {
  const answeredLater = { outcome: 'answered' };
  for (const extra of [{ parsed: true, findings: [] }, { parsed: false, reason: 'token-exhaustion' }]) {
    for (const model of ['stub', 'other']) {
      const record = salvagedRecord(salvageJson(answeredLater, { ...extra, model }));
      assert.equal(record.status, 'retried', `${JSON.stringify(extra)} ${model}`);
      assert.equal(isScored(record.status), false);
      assert.equal(record.substitution, undefined);
    }
  }
});

test('a salvaged cell whose follow-up did not answer is retried whichever model the first reply named', () => {
  const dropped = salvageJson({ outcome: 'failed', reason: 'transport' }, { reason: 'reasoning-only' });
  for (const model of ['stub', 'other']) {
    const record = salvagedRecord({ ...dropped, model });
    assert.equal(record.status, 'retried', model);
    assert.equal(record.substitution, undefined);
  }
});

test('every record carries whether the server could confirm a served id', () => {
  assert.equal(recordOf(answered()).identityCheckable, null, 'unknown by default');
  assert.equal(salvagedRecord(salvageJson({ outcome: 'answered' }, { parsed: true, findings: [] }), false).identityCheckable, false);
  const checkable = localRecord({ review: answered(), proxy: { requests: 1, firstSha: 'a' }, canonicalSha: 'a', identityCheckable: true });
  assert.equal(checkable.identityCheckable, true);
});

/** One local cell at a small window, so a cut-off lands without streaming a huge reply; returns its record. */
async function windowedCell(handler) {
  const server = await startFakeServer(handler);
  try {
    const d = setup({ captured: false });
    const { written } = await runBench({ ...d, local: ['fake:stub'], window: '8192' }, localDeps(server.baseUrl));
    return written[0];
  } finally {
    await server.close();
  }
}

/** Streams a reply for the first chat request under `model`; any later request is dropped. */
const firstReplyOnly = (stream) => {
  let chats = 0;
  return (r, res) => {
    if (!r.url.endsWith('/chat/completions')) return respondJson(res, modelList('stub'));
    chats += 1;
    return chats === 1 ? stream(res) : res.destroy();
  };
};

const SHORT_REASONING = 'thinking it over briefly. '.repeat(4);
const reserveFrame = (model) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { reasoning_content: 'still reasoning about this commit in great detail. ' }, finish_reason: null }] })}\n\n`;
const streams = {
  'a reasoning-only reply': (model) => (res) => respondStream(res, reasoningFrames(SHORT_REASONING, { model })),
  'a length-capped reply': (model) => (res) => respondStream(res, completionFrames('{"findings": [', { finishReason: 'length', model })),
  'a reply cut at the reasoning reserve': (model) => (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    for (let i = 0; i < 130; i += 1) res.write(reserveFrame(model));
  },
};

for (const [name, stream] of Object.entries(streams)) {
  const salvageable = name === 'a reply cut at the reasoning reserve';
  test(`${name} from a substituted model is ${salvageable ? 'retried (salvaged)' : 'substituted'}, not a scored miss, end to end`, async () => {
    const swapped = await windowedCell(firstReplyOnly(stream('someone-else')));
    const control = await windowedCell(firstReplyOnly(stream('stub')));
    if (salvageable) {
      assert.equal(swapped.status, 'retried');
      assert.equal(control.status, 'retried');
      return;
    }
    assert.equal(swapped.status, 'substituted');
    assert.deepEqual(swapped.substitution, { requested: 'stub', served: 'someone-else' });
    assert.equal(control.status, 'identical', 'the same reply from the requested model is a scored miss');
    assert.equal(control.modelReported, true);
    assert.equal(control.readable, false);
  });
}

test('a reasoning-only first reply, then a length-capped follow-up, is retried whichever model the follow-up named', async () => {
  const followUp = (model) => (res) => respondStream(res, completionFrames('{"findings": [', { finishReason: 'length', model }));
  for (const model of ['someone-else', 'stub']) {
    const { record } = await salvagedRun(await reasoningOnlyServer(followUp(model)));
    assertSalvaged(record);
  }
});

const listing = (catalogue) => (r, res) => {
  const path = r.url.split('?')[0];
  if (path.endsWith('/v1/models')) return catalogue.listing ? respondJson(res, modelList('stub')) : respondJson(res, { error: 'down' }, 500);
  if (catalogue.native && path === catalogue.native.path) return respondJson(res, catalogue.native.body);
  return respondJson(res, { error: 'not found' }, 404);
};

test('a discovery reports a model catalogue only when it lists ids, and null when it throws', async () => {
  const lmStudio = { listing: true, native: { path: '/api/v0/models', body: { data: [{ id: 'stub', type: 'llm', state: 'loaded', max_context_length: 8192, loaded_context_length: 4096 }] } } };
  const llamaCpp = { listing: true, native: { path: '/props', body: { default_generation_settings: { n_ctx: 4096 }, total_slots: 1 } } };
  const expected = [
    ['a non-empty catalogue', lmStudio, { window: 4096, identityCheckable: true }],
    ['an empty catalogue (llama.cpp)', llamaCpp, { window: 4096, identityCheckable: false }],
    ['an absent catalogue (an unrecognised server)', { listing: true }, { window: null, identityCheckable: false }],
    ['a discovery that throws', { listing: false }, { window: null, identityCheckable: null }],
  ];
  for (const [label, catalogue, want] of expected) {
    const server = await startFakeServer(listing(catalogue));
    try {
      assert.deepEqual(await servedWindow({ name: 'p', baseUrl: server.baseUrl }, 'stub'), want, label);
    } finally {
      await server.close();
    }
  }
});

test('a reply naming the requested model counts unconfirmed when the server has no per-model catalogue, and not when it lists one', async () => {
  const server = await fakeUpstream();
  try {
    for (const [identityCheckable, wantUnconfirmed] of [[true, false], [false, true], [null, true]]) {
      const d = setup();
      const { written } = await runBench({ ...d, local: ['fake:stub'] }, localDeps(server.baseUrl, { servedWindow: async () => ({ window: null, identityCheckable }) }));
      assert.equal(written[0].status, 'identical');
      assert.equal(written[0].modelReported, true);
      assert.equal(written[0].identityCheckable, identityCheckable);
      assert.equal(written[0].identityCheckable !== true, wantUnconfirmed);
    }
  } finally {
    await server.close();
  }
});

test('a window the server serves below the bench window is unfit, read from the same discovery', async () => {
  const server = await fakeUpstream();
  try {
    const { written } = await runBench({ ...setup(), local: ['fake:stub'] }, localDeps(server.baseUrl, { servedWindow: async () => ({ window: 100, identityCheckable: true }) }));
    assert.equal(written[0].status, 'unfit');
  } finally {
    await server.close();
  }
});

/** A run whose canonical request is captured under changing plugin identity: `readings` are consumed in order, the last repeats. */
const sequence = (readings) => () => (readings.length > 1 ? readings.shift() : readings[0]);
const CLEAN = { tree: 'test', dirty: false };
const DIRTY = { tree: 'test', dirty: true };

test('an edit applied after the start reading and reverted before the first cell saves no canonical and stops a mixed run', async () => {
  const server = await fakeUpstream();
  try {
    for (const readings of [[CLEAN, DIRTY, CLEAN], [CLEAN, CLEAN, DIRTY, CLEAN]]) {
      const d = setup({ captured: false });
      const result = await runBench({ ...d, local: ['fake:stub'], claude: ['m'] }, localDeps(server.baseUrl, { invokeClaude: (a) => invokeClaude({ ...a, bin: stubClaude().bin }), pluginIdentity: sequence(readings) }));
      assert.equal(result.stopped, 'plugin-changed');
      assert.deepEqual(result.written, []);
      assert.equal(existsSync(join(d.out, 'canonical', 'off-by-one.json')), false, 'a capture under changed code is not saved');
      assert.equal(chatRequests(server).length, 0, 'no arm ran');
    }
  } finally {
    await server.close();
  }
});

test('an edit applied after the start reading and reverted before the first cell saves no canonical and stops a Claude-only run', async () => {
  for (const readings of [[CLEAN, DIRTY, CLEAN], [CLEAN, CLEAN, DIRTY, CLEAN]]) {
    const stub = stubClaude();
    const d = setup({ captured: false, gate: 'm' });
    const result = await runBench({ ...d, claude: ['m'] }, claudeDeps(stub.bin, { pluginIdentity: sequence(readings) }));
    assert.equal(result.stopped, 'plugin-changed');
    assert.deepEqual(result.written, []);
    assert.equal(existsSync(join(d.out, 'canonical', 'off-by-one.json')), false);
    assert.equal(stub.calls().length, 0);
  }
});

test('a lazy synthetic capture under a changed plugin tree stops the Claude arms without recording skipped cells', async () => {
  const stub = stubClaude();
  const d = setup({ captured: false });
  cpSync(join(captured, 'canonical'), join(d.out, 'canonical'), { recursive: true });
  const lines = [];
  const result = await runBench({ ...d, claude: ['m', 'n'] }, claudeDeps(stub.bin, { pluginIdentity: sequence([CLEAN, ...captureReadings(1), DIRTY, CLEAN]), log: (l) => lines.push(l) }));
  assert.equal(result.stopped, 'plugin-changed');
  assert.deepEqual(result.written, []);
  assert.equal(existsSync(join(d.out, 'runs')), false, 'no skipped record');
  assert.equal(existsSync(join(d.out, 'gates', 'm.json')), false);
  assert.equal(stub.calls().length, 0);
  assert.ok(lines.some((l) => /the Claude arms stop here/.test(l)), lines.join('\n'));
});

test('a saved synthetic canonical is captured afresh and never compared', async () => {
  const d = setup();
  const dir = join(d.out, 'synthetic', 'canonical');
  for (const f of readdirSync(dir)) {
    const path = join(dir, f);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), sha256: 'altered' }));
  }
  await runBench({ ...d, claude: ['m'] }, claudeDeps(failingClaude()));
  for (const f of readdirSync(dir)) assert.notEqual(JSON.parse(readFileSync(join(dir, f), 'utf8')).sha256, 'altered', f);
});

test('a local cell whose case cannot be materialised still closes its recording proxy', async () => {
  const server = await fakeUpstream();
  try {
    const d = setup();
    const listening = () => process.getActiveResourcesInfo().filter((r) => r === 'TCPServerWrap').length;
    const baseline = listening();
    let reads = 0;
    // Readings: start, the capture's two, then the one before the cell, where the case's after/ tree vanishes.
    const pluginIdentity = () => {
      reads += 1;
      if (reads === 4) rmSync(join(d.cases, 'off-by-one', 'after'), { recursive: true, force: true });
      return { tree: 'test', dirty: false };
    };
    await assert.rejects(runBench({ ...d, local: ['fake:stub'] }, localDeps(server.baseUrl, { pluginIdentity })), /ENOENT/);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(listening(), baseline, 'no proxy server is left listening');
  } finally {
    await server.close();
  }
});

test('a repository without core.hooksPath set to .githooks is refused, and one with it passes', async () => {
  const root = tempDir('oai-rb-hooks-');
  await git(['init', '-q'], root);
  assert.throws(() => assertHooksEnabled(root), (e) => e instanceof UserError && /git config core\.hooksPath \.githooks/.test(e.message));
  await git(['config', 'core.hooksPath', 'elsewhere'], root);
  assert.throws(() => assertHooksEnabled(root), (e) => e instanceof UserError && /elsewhere/.test(e.message));
  await git(['config', 'core.hooksPath', '.githooks'], root);
  assert.throws(() => assertHooksEnabled(root), (e) => e instanceof UserError && /pre-push.*missing or not executable/.test(e.message), 'a hooks directory without the hook is refused');
  mkdirSync(join(root, '.githooks'));
  writeFileSync(join(root, '.githooks', 'pre-push'), '#!/bin/sh\n');
  assert.throws(() => assertHooksEnabled(root), (e) => e instanceof UserError && /not executable/.test(e.message), 'a hook that is not executable is refused');
  chmodSync(join(root, '.githooks', 'pre-push'), 0o755);
  assert.doesNotThrow(() => assertHooksEnabled(root));
  await git(['config', 'core.hooksPath', join(root, '.githooks')], root);
  assert.doesNotThrow(() => assertHooksEnabled(root), 'an absolute path to the same directory passes');
  await git(['config', 'core.hooksPath', './.githooks/'], root);
  assert.doesNotThrow(() => assertHooksEnabled(root), 'a relative spelling is resolved against the repo root');
});

test('both benchmark drivers check the hook before anything else in main()', () => {
  for (const file of ['review-bench.mjs', 'compare-bench.mjs']) {
    const source = readFileSync(new URL(`../bench/${file}`, import.meta.url), 'utf8');
    const main = source.slice(source.indexOf('async function main('));
    const body = main.slice(main.indexOf('{') + 1);
    assert.match(body.trimStart(), /^assertHooksEnabled\(\);/, file);
  }
});
test('a reply from another model after a first attempt the server never answered is failed, not substituted', () => {
  const r = recordOf(answered({ model: 'other', attempts: [{ outcome: 'failed', reason: 'connection-refused' }, { outcome: 'answered' }] }));
  assert.equal(r.status, 'failed');
  assert.equal(r.substitution, undefined);
});

test('a server answering with another model id gives a substituted record that a resumed run tries again', async () => {
  const server = await startFakeServer((r, res) => {
    if (r.url.endsWith('/chat/completions')) respondStream(res, completionFrames(REPLY, { model: 'someone-else' }));
    else if (r.url === '/v1/models') respondJson(res, modelList('stub'));
    else { res.writeHead(404); res.end(); }
  });
  try {
    const d = setup();
    const deps = localDeps(server.baseUrl);
    const first = await runBench({ ...d, local: ['fake:stub'] }, deps);
    assert.equal(first.written[0].status, 'substituted');
    assert.deepEqual(first.written[0].substitution, { requested: 'stub', served: 'someone-else' });
    const onDisk = readdirSync(join(d.out, 'runs'), { recursive: true }).filter((f) => f.endsWith('.json'));
    assert.equal(onDisk.length, 1);
    assert.equal(JSON.parse(readFileSync(join(d.out, 'runs', onDisk[0]), 'utf8')).status, 'substituted');
    const second = await runBench({ ...d, local: ['fake:stub'] }, deps);
    assert.equal(second.written.length, 1, 'the substituted cell was run again');
  } finally {
    await server.close();
  }
});

test('an @ suffix is an effort only when it is an effort word; any other suffix stays in the model id', () => {
  const only = (spec) => parseArms({ local: [spec] })[0];
  assert.deepEqual([only('lmstudio:qwen/qwen3.6-27b@4bit').model, only('lmstudio:qwen/qwen3.6-27b@4bit').effort], ['qwen/qwen3.6-27b@4bit', null]);
  assert.deepEqual([only('lmstudio:qwen/qwen3.6-27b@4bit@high').model, only('lmstudio:qwen/qwen3.6-27b@4bit@high').effort], ['qwen/qwen3.6-27b@4bit', 'high']);
  const [claude] = parseArms({ claude: ['opus@high'] });
  assert.deepEqual([claude.model, claude.effort], ['opus', 'high']);
  assert.throws(() => parseArms({ local: ['lmstudio:m@'] }), (e) => e instanceof UserError && /--local lmstudio:m@.*no effort/.test(e.message));
});

test('a --claude arm takes only the efforts the Claude CLI accepts, and a local arm still takes none and minimal', () => {
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) assert.equal(parseArms({ claude: [`opus@${effort}`] })[0].effort, effort);
  for (const effort of ['none', 'minimal']) {
    assert.throws(() => parseArms({ claude: [`opus@${effort}`] }), (e) => e instanceof UserError && /--claude opus@.*accepts an effort of low, medium, high, xhigh, max/.test(e.message), effort);
    assert.equal(parseArms({ local: [`lmstudio:m@${effort}`] })[0].effort, effort);
  }
});

test('invokeClaude records a child that never reads its input as a failed call, and a missing binary as a failed call', async () => {
  const dir = tempDir('oai-claude-eager-exit-');
  const bin = join(dir, 'claude');
  writeFileSync(bin, '#!/bin/sh\necho nope >&2\nexit 3\n');
  chmodSync(bin, 0o755);
  const result = await invokeClaude({ system: 's', user: 'x'.repeat(4_000_000), model: 'm', bin });
  assert.equal(result.status, 3);
  assert.equal(result.json, null);
  const missing = await invokeClaude({ system: 's', user: 'u', model: 'm', bin: join(dir, 'absent') });
  assert.equal(missing.status, null);
  assert.equal(missing.json, null);
});
