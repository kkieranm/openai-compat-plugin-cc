// The pre-push hook refuses a push whose new commits carry a denylisted token,
// and fails closed when the denylist is missing or empty. Pushes go to a local
// bare remote, so git itself runs the hook; the shells it may meet run it
// directly too.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRepo, git, tempDir } from './helpers.mjs';

const HOOKS = fileURLToPath(new URL('../.githooks', import.meta.url));
const HOOK = join(HOOKS, 'pre-push');

function run(cmd, args, { cwd, env = {}, input = '' } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => { stderr += c; });
    child.stdout.resume();
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stderr }));
    child.stdin.end(input);
  });
}

async function setup(tokens) {
  const remote = tempDir('oai-prepush-remote-');
  await git(['init', '--quiet', '--bare', '--initial-branch=main'], remote);
  const dir = await createRepo();
  await git(['remote', 'add', 'origin', remote], dir);
  await git(['push', '--quiet', 'origin', 'main'], dir);
  await git(['config', 'core.hooksPath', HOOKS], dir);
  const denylist = join(tempDir('oai-prepush-deny-'), 'denylist.txt');
  if (tokens !== null) writeFileSync(denylist, tokens);
  return { dir, denylist };
}

async function commit(dir, name, body, message = `add ${name}`) {
  writeFileSync(join(dir, name), body);
  await git(['add', name], dir);
  await git(['commit', '--quiet', '-m', message], dir);
}

const push = (dir, denylist, ref = 'main', env = {}) => run('git', ['push', '--quiet', 'origin', ref], { cwd: dir, env: { OAI_LEAK_DENYLIST: denylist, ...env } });

// Each test builds its own repositories, so they run side by side.
describe('the pre-push hook', { concurrency: true }, () => {
  test('a clean push succeeds', async () => {
    const { dir, denylist } = await setup('# private tokens\nSECRET-CASE-TOKEN\n\n');
    await commit(dir, 'ok.txt', 'nothing private here\n');
    const r = await push(dir, denylist);
    assert.equal(r.status, 0, r.stderr);
  });

  test('a token in a pushed diff refuses the push', async () => {
    const { dir, denylist } = await setup('SECRET-CASE-TOKEN\n');
    await commit(dir, 'leak.txt', 'const x = "SECRET-CASE-TOKEN";\n');
    await commit(dir, 'later.txt', 'clean\n');
    const r = await push(dir, denylist);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /matching the leak denylist/);
  });

  test('a token in another letter case refuses the push', async () => {
    const { dir, denylist } = await setup('SECRET-CASE-TOKEN\n');
    await commit(dir, 'leak.txt', 'const x = "secret-Case-token";\n');
    const r = await push(dir, denylist);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /matching the leak denylist/);
  });

  test('a token on a Latin-1 line refuses the push, even under a UTF-8 locale', async () => {
    const { dir, denylist } = await setup('SECRET-CASE-TOKEN\n');
    await commit(dir, 'latin.txt', Buffer.from('caf\xe9 SECRET-CASE-TOKEN \xe9\n', 'latin1'));
    const r = await push(dir, denylist, 'main', { LC_ALL: 'en_US.UTF-8', LANG: 'en_US.UTF-8' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /matching the leak denylist/);
  });

  test('a clean push with ASCII and Latin-1 content succeeds under a UTF-8 locale', async () => {
    const { dir, denylist } = await setup('SECRET-CASE-TOKEN\n');
    await commit(dir, 'latin.txt', Buffer.from('caf\xe9 nothing private\n', 'latin1'));
    const r = await push(dir, denylist, 'main', { LC_ALL: 'en_US.UTF-8', LANG: 'en_US.UTF-8' });
    assert.equal(r.status, 0, r.stderr);
  });

  test('a token in a commit message refuses the push', async () => {
    const { dir, denylist } = await setup('SECRET-CASE-TOKEN\n');
    await commit(dir, 'msg.txt', 'clean\n', 'from SECRET-CASE-TOKEN');
    assert.notEqual((await push(dir, denylist)).status, 0);
  });

  test('a new branch is scanned against every remote ref', async () => {
    const { dir, denylist } = await setup('SECRET-CASE-TOKEN\n');
    await git(['checkout', '--quiet', '-b', 'side'], dir);
    await commit(dir, 'side.txt', 'SECRET-CASE-TOKEN\n');
    const r = await push(dir, denylist, 'side');
    assert.notEqual(r.status, 0);
  });

  test('a missing denylist refuses the push', async () => {
    const { dir, denylist } = await setup(null);
    await commit(dir, 'ok.txt', 'clean\n');
    const r = await push(dir, denylist);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /unreadable/);
  });

  test('a denylist with no tokens refuses the push', async () => {
    const { dir, denylist } = await setup('# only a comment\n\n');
    await commit(dir, 'ok.txt', 'clean\n');
    assert.notEqual((await push(dir, denylist)).status, 0);
  });

  const head = async (dir) => (await git(['rev-parse', 'HEAD'], dir)).trim();
  const hook = (shell, dir, denylist, input, remote = 'origin') => run(shell, [HOOK, remote, 'x'], { cwd: dir, env: { OAI_LEAK_DENYLIST: denylist }, input });

  test('a CRLF denylist still blocks its tokens', async () => {
    const { dir, denylist } = await setup('  # indented comment\r\nSECRET-CASE-TOKEN  \r\n');
    await commit(dir, 'leak.txt', 'SECRET-CASE-TOKEN\n');
    assert.notEqual((await push(dir, denylist)).status, 0);
  });

  test('a token added by a merge commit itself blocks the push', async () => {
    const { dir, denylist } = await setup('SECRET-CASE-TOKEN\n');
    await git(['checkout', '--quiet', '-b', 'side'], dir);
    await commit(dir, 'side.txt', 'clean\n');
    await git(['checkout', '--quiet', 'main'], dir);
    await commit(dir, 'main.txt', 'clean\n');
    await git(['merge', '--quiet', '--no-ff', '--no-commit', 'side'], dir);
    writeFileSync(join(dir, 'evil.txt'), 'SECRET-CASE-TOKEN\n');
    await git(['add', 'evil.txt'], dir);
    await git(['commit', '--quiet', '-m', 'merge side'], dir);
    assert.notEqual((await push(dir, denylist)).status, 0);
  });

  test('a token inside a binary file blocks the push', async () => {
    const { dir, denylist } = await setup('SECRET-CASE-TOKEN\n');
    await commit(dir, 'blob.bin', 'SECRET-CASE-TOKEN\0binary\n');
    assert.notEqual((await push(dir, denylist)).status, 0);
  });

  test('a token in an annotated tag message blocks the push', async () => {
    const { dir, denylist } = await setup('SECRET-CASE-TOKEN\n');
    await git(['tag', '-a', 'v1', '-m', 'from SECRET-CASE-TOKEN'], dir);
    const r = await push(dir, denylist, 'v1');
    assert.notEqual(r.status, 0);
  });

  test('a commit already on a different remote is still scanned', async () => {
    const { dir, denylist } = await setup('SECRET-CASE-TOKEN\n');
    const other = tempDir('oai-prepush-other-');
    await git(['init', '--quiet', '--bare', '--initial-branch=main'], other);
    await git(['remote', 'add', 'priv', other], dir);
    await git(['checkout', '--quiet', '-b', 'side'], dir);
    await commit(dir, 'leak.txt', 'SECRET-CASE-TOKEN\n');
    await git(['-c', 'core.hooksPath=/dev/null', 'push', '--quiet', 'priv', 'side'], dir);
    const r = await push(dir, denylist, 'side');
    assert.notEqual(r.status, 0);
  });

  test('a ref deletion is skipped and an unreadable range refuses', async () => {
    const { dir, denylist } = await setup('SECRET-CASE-TOKEN\n');
    const zero = '0'.repeat(40);
    assert.equal((await hook('/bin/sh', dir, denylist, `(delete) ${zero} refs/heads/gone ${await head(dir)}\n`)).status, 0);
    const r = await hook('/bin/sh', dir, denylist, `refs/heads/main ${await head(dir)} refs/heads/main ${'1'.repeat(40)}\n`);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /cannot read the commits/);
  });

  test('a textconv driver cannot hide a token from the scan', async () => {
    const { dir, denylist } = await setup('SECRET-CASE-TOKEN\n');
    writeFileSync(join(dir, '.gitattributes'), '*.hid diff=hide\n');
    await git(['config', 'diff.hide.textconv', 'echo hidden'], dir);
    await commit(dir, 'attr.txt', 'clean\n');
    await commit(dir, 'a.hid', 'SECRET-CASE-TOKEN\n');
    assert.match(await git(['log', '-p', '-1'], dir), /hidden/, 'the driver is in effect for a plain git log -p');
    const r = await push(dir, denylist);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /matching the leak denylist/);
  });

  test('an orphan root commit carrying a token blocks the push even when log.showRoot is off', async () => {
    const { dir, denylist } = await setup('SECRET-CASE-TOKEN\n');
    await git(['config', 'log.showRoot', 'false'], dir);
    await git(['checkout', '--quiet', '--orphan', 'island'], dir);
    await commit(dir, 'root.txt', 'SECRET-CASE-TOKEN\n', 'clean root');
    assert.doesNotMatch(await git(['log', '-p', '-1', '--format=%H'], dir), /SECRET-CASE-TOKEN/, 'the setting hides a root diff from a plain git log -p');
    const r = await push(dir, denylist, 'island');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /matching the leak denylist/);
  });

  test('a token in a non-ASCII path name blocks the push', async () => {
    const { dir, denylist } = await setup('projet-é-secret\n');
    await commit(dir, 'projet-é-secret.txt', 'clean\n', 'add a file');
    const r = await push(dir, denylist);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /matching the leak denylist/);
  });

  test('a token in an author or committer name or email blocks the push', async () => {
    const clean = '--author=Clean Name <clean@example.test>';
    for (const args of [
      ['commit', '--quiet', '--author=SECRET-CASE-TOKEN <clean@example.test>'],
      ['commit', '--quiet', '--author=Clean Name <SECRET-CASE-TOKEN@example.test>'],
      ['-c', 'user.name=SECRET-CASE-TOKEN', 'commit', '--quiet', clean],
      ['-c', 'user.email=SECRET-CASE-TOKEN@example.test', 'commit', '--quiet', clean],
    ]) {
      const { dir, denylist } = await setup('SECRET-CASE-TOKEN\n');
      writeFileSync(join(dir, 'ok.txt'), 'clean\n');
      await git(['add', 'ok.txt'], dir);
      await git([...args, '-m', 'clean'], dir);
      assert.notEqual((await push(dir, denylist)).status, 0, args.join(' '));
    }
  });

  test('a token in a pushed ref name blocks the push', async () => {
    const { dir, denylist } = await setup('SECRET-CASE-TOKEN\n');
    await git(['checkout', '--quiet', '-b', 'topic-SECRET-CASE-TOKEN'], dir);
    await commit(dir, 'ok.txt', 'clean\n');
    assert.notEqual((await push(dir, denylist, 'topic-SECRET-CASE-TOKEN')).status, 0);
  });

  test('a token in only the local or only the remote ref name blocks the push', async () => {
    for (const [branch, refspec] of [['topic-SECRET-CASE-TOKEN', 'topic-SECRET-CASE-TOKEN:topic'], ['topic', 'topic:topic-SECRET-CASE-TOKEN']]) {
      const { dir, denylist } = await setup('SECRET-CASE-TOKEN\n');
      await git(['checkout', '--quiet', '-b', branch], dir);
      await commit(dir, 'ok.txt', 'clean\n');
      assert.notEqual((await push(dir, denylist, refspec)).status, 0, refspec);
    }
  });

  for (const shell of ['/bin/sh', '/bin/bash', 'zsh']) {
    test(`the hook blocks and passes the same under ${shell}`, async () => {
      const { dir, denylist } = await setup('SECRET-CASE-TOKEN\n');
      const before = await head(dir);
      const line = (sha) => `refs/heads/main ${sha} refs/heads/main ${before}\n`;
      await commit(dir, 'clean.txt', 'clean\n');
      assert.equal((await hook(shell, dir, denylist, line(await head(dir)))).status, 0);
      await commit(dir, 'leak.txt', 'SECRET-CASE-TOKEN\n');
      assert.notEqual((await hook(shell, dir, denylist, line(await head(dir)))).status, 0);
    });
  }
});
