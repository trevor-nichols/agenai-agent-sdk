// ------------------------------------------------------------------------------------------------
//                fifthAuthenticationReview.test.ts - Retry authority and confirmed cached sign-in
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import test from 'node:test';
import { createGrokBuildAccountOwner } from '../dist/node/authentication/ownership.js';
import { createGrokBuildAdapterHarness } from './support/grokBuildAdapterTestHarness.js';
import { createLoginFixture, readProgress } from './support/loginFixture.js';

for (const successor of ['other instance', 'native account change'] as const) {
  test(`uncertain Grok sign-out cannot remove a successor through ${successor}`, { timeout: 12_000 }, async (t) => {
    const { authentication, alternate, mark, wait, read } = await createLoginFixture(t, { sharedHome: true });
    assert.equal(alternate?.kind, 'supported');
    await mark('signed-in', 'original-fixture-account');
    const controller = new AbortController();
    const signOut = authentication.signOut!({ signal: controller.signal });
    await wait('logout-entered');
    controller.abort();
    assert.deepEqual(await signOut, { status: 'accepted' });
    if (successor === 'other instance') {
      const login = alternate.start({ attemptId: 'successor', flow: 'device_code' })[Symbol.asyncIterator]();
      assert.equal((await readProgress(login)).error?.code, 'grok_build_login_in_progress');
      assert.equal((await login.next()).done, true);
      await mark('release-logout');
      assert.deepEqual(await authentication.signOut!(), { status: 'completed' });
      return;
    }
    // A native login outside the SDK can change the file while this provider owns its retry.
    await mark('signed-in', 'successor-fixture-account');
    await mark('release-logout');
    const retry = await authentication.signOut!();
    assert.equal(retry.error?.code, 'grok_build_logout_account_changed');
    assert.equal(await read('signed-in'), 'successor-fixture-account');
  });
}

test('Grok resolves a dangling home alias to the same claim as its later target', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'grok-home-identity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, 'created-later');
  const alias = join(root, 'alias');
  await symlink(target, alias);
  // Test the real filesystem registry without requiring the fixture CLI to create a home.
  const owner = (home: string) => createGrokBuildAccountOwner({ cwd: root, env: { GROK_HOME: home }, binaryPath: () => undefined });
  const held = owner(alias).claim();
  assert.ok(held);
  t.after(held.release);
  await mkdir(target);
  const contender = owner(target);
  assert.equal(contender.claim(), undefined);
  held.release();
  const acquired = contender.claim();
  assert.ok(acquired);
  acquired.release();
});

test('the Grok home claim follows the existing directory identity after a rename', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'grok-home-inode-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = join(root, 'prior');
  const renamed = join(root, 'renamed');
  await mkdir(first);
  const owner = (home: string) => createGrokBuildAccountOwner({ cwd: root, env: { GROK_HOME: home }, binaryPath: () => undefined });
  const claim = owner(first).claim();
  assert.ok(claim);
  t.after(claim.release);
  await rename(first, renamed);
  assert.equal(owner(renamed).claim(), undefined);
  claim.release();
  const contender = owner(renamed).claim();
  assert.ok(contender);
  contender.release();
});

test('Grok readiness and authentication state require cached ACP authentication to succeed', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: { async authenticate() { throw new Error('fixture cached token was rejected'); } },
  });
  t.after(harness.cleanup);
  const instance = await harness.instance;
  assert.equal((await instance.checkReadiness()).status, 'missing_credentials');
  assert.equal((await instance.authenticationState?.read())?.status, 'unauthenticated');
  await assert.rejects(harness.createSession(), { reasonCode: 'acp_remote_error' });
  assert.deepEqual(harness.peer.received.filter(({ method }) => method === 'authenticate').map(({ params }) => params),
    Array.from({ length: 3 }, () => ({ methodId: 'cached_token' })));
});

test('a Grok initialize error leaves authentication unknown', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: { processFactory(launch) {
      const child = harness.peer.processFactory(launch);
      const stdout = child.stdout.pipe(new Transform({ transform(chunk, _encoding, callback) {
        const { id, result } = JSON.parse(String(chunk));
        const error = { code: -32603, message: 'Fixture initialize error' };
        callback(null, result?.protocolVersion ? `${JSON.stringify({ jsonrpc: '2.0', id, error })}\n` : chunk);
      } }));
      return { ...child, stdout };
    } },
  });
  t.after(harness.cleanup);
  const instance = await harness.instance;
  assert.equal((await instance.checkReadiness()).status, 'unavailable');
  assert.equal((await instance.authenticationState?.read())?.status, 'unknown');
  assert.equal(harness.peer.received.some(({ method }) => method === 'authenticate'), false);
});
