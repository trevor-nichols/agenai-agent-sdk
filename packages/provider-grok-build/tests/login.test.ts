// ------------------------------------------------------------------------------------------------
//                login.test.ts - Auth lifecycles through the Grok provider's validated instance
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createLoginFixture, processIsRunning, processStopsWithin, readOutput, readProgress } from './support/loginFixture.js';

test('Grok device login and logout complete after the native commands finish, with independent state reads', { timeout: 15_000 }, async (t) => {
  const { authentication, authenticationState, diagnostics, homePath, read, mark, wait } = await createLoginFixture(t);
  const attemptId = 'grok:device';
  const events = authentication.start({ attemptId, flow: 'device_code' })[Symbol.asyncIterator]();
  const started = await readOutput(events);
  assert.equal(started.kind, 'lifecycle');
  assert.equal(started.lifecycle.type, 'process.started');
  await wait('launch');
  assert.deepEqual(JSON.parse(await read('launch')), {
    args: ['login', '--device-auth'], home: homePath,
    suppliedApiKey: false, suppliedCommand: false, sentinel: 'inherited-sentinel',
  });
  const prompt = await readProgress(events);
  assert.equal(prompt.status, 'awaiting_user');
  assert.deepEqual(prompt.interaction, {
    kind: 'device_code', verificationUrl: 'https://fixture.example/device', userCode: 'ABCD-EFGH',
  });
  assert.equal(JSON.stringify(prompt).includes('fixture-private-stderr'), false);
  const before = await authenticationState.read();
  assert.deepEqual([before.status, before.method], ['unauthenticated', undefined]);

  const concurrent = authentication.start({ attemptId: 'grok:second', flow: 'device_code' })[Symbol.asyncIterator]();
  assert.equal((await readProgress(concurrent)).error?.code, 'grok_build_login_in_progress');
  assert.equal((await concurrent.next()).done, true);
  await mark('release-login');
  const completion = await readProgress(events);
  assert.deepEqual([completion.status, completion.accountLabel], ['completed', 'Grok account']);
  assert.equal((await events.next()).done, true);
  const after = await authenticationState.read();
  assert.deepEqual([after.status, after.method, after.accountLabel], ['authenticated', 'harness_login', 'Grok account']);

  const reused = authentication.start({ attemptId, flow: 'device_code' })[Symbol.asyncIterator]();
  assert.equal((await readProgress(reused)).error?.code, 'grok_build_login_attempt_reused');
  assert.equal((await reused.next()).done, true);
  assert.equal(authentication.respond, undefined);

  assert.ok(authentication.signOut);
  let finished = false;
  const receipt = Promise.resolve(authentication.signOut()).then((result) => {
    finished = true;
    return result;
  });
  await wait('logout-entered');
  assert.equal(finished, false);
  assert.equal((await authenticationState.read()).status, 'authenticated');
  await mark('release-logout');
  assert.deepEqual(await receipt, { status: 'completed' });
  assert.equal(await read('logout-finished'), '');
  assert.equal((await authenticationState.read()).status, 'unauthenticated');
  assert.deepEqual(diagnostics, []);
});

test('cancelling Grok browser login stops its descendant before the definitive receipt', { timeout: 10_000 }, async (t) => {
  const { authentication, read, mark, wait } = await createLoginFixture(t, { descendant: true, holdTermination: true });
  const attemptId = 'grok:browser';
  const events = authentication.start({ attemptId, flow: 'browser' })[Symbol.asyncIterator]();
  await readOutput(events);
  assert.deepEqual((await readProgress(events)).interaction, {
    kind: 'browser', url: 'https://fixture.example/browser?state=fixture',
  });
  const pid = Number(await read('descendant-pid'));
  assert.equal(await processIsRunning(pid), true);
  let settled = false;
  const receipt = Promise.resolve(authentication.cancel({ attemptId, reason: 'user_requested' })).then((result) => {
    settled = true;
    return result;
  });
  await wait('termination-entered');
  const settledBeforeTermination = settled;
  await mark('release-termination');
  assert.equal(settledBeforeTermination, false);
  assert.deepEqual(await receipt, { status: 'canceled' });
  assert.equal(await processIsRunning(pid), false);
  assert.equal((await readProgress(events)).status, 'canceled');
  assert.equal((await events.next()).done, true);
  assert.deepEqual(await authentication.cancel({ attemptId }), { status: 'completed' });
});

test('canceling after native Grok sign-in waits for account confirmation and reports completed', { timeout: 10_000 }, async (t) => {
  const { authentication, authenticationState, mark, wait } = await createLoginFixture(t, { holdConfirmation: true });
  const attemptId = 'grok:cancel-after-login';
  const events = authentication.start({ attemptId, flow: 'device_code' })[Symbol.asyncIterator]();
  await readOutput(events);
  assert.equal((await readProgress(events)).status, 'awaiting_user');
  await mark('release-login');
  await wait('confirmation-entered');

  const receipt = Promise.resolve(authentication.cancel({ attemptId }));
  const preRelease = await Promise.race([receipt, new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 200))]);
  await mark('release-confirmation');
  assert.deepEqual([await receipt, (await readProgress(events)).status, (await authenticationState.read()).status], [
    { status: 'completed' }, 'completed', 'authenticated',
  ]);
  assert.equal(preRelease, 'pending');
  assert.equal((await events.next()).done, true);
});

test('canceling a running Grok login after it stores sign-in reports completed', { timeout: 10_000 }, async (t) => {
  const { authentication, authenticationState, mark, wait } = await createLoginFixture(t, { holdAfterStore: true });
  const attemptId = 'grok:cancel-before-command-exit';
  const events = authentication.start({ attemptId, flow: 'device_code' })[Symbol.asyncIterator]();
  await readOutput(events);
  assert.equal((await readProgress(events)).status, 'awaiting_user');
  await mark('release-login');
  await wait('signed-in');

  const receipt = await authentication.cancel({ attemptId });
  const progress = await readProgress(events);
  const state = await authenticationState.read();
  assert.deepEqual([receipt, progress.status, progress.accountLabel, state.status], [
    { status: 'completed' }, 'completed', 'Grok account', 'authenticated',
  ]);
  assert.equal((await events.next()).done, true);
});

for (const change of ['same account', 'different account'] as const) {
  test(`canceling Grok device login with an existing account reconciles the ${change}`, { timeout: 12_000 }, async (t) => {
    const { authentication, authenticationState, mark, read, wait } = await createLoginFixture(t, {
      holdAfterStore: true, loginAccount: 'replacement-fixture-account',
    });
    await mark('signed-in', 'existing-fixture-account');
    const attemptId = 'grok:existing-account';
    const events = authentication.start({ attemptId, flow: 'device_code' })[Symbol.asyncIterator]();
    await readOutput(events);
    assert.equal((await readProgress(events)).status, 'awaiting_user');
    if (change === 'different account') {
      await mark('release-login');
      await wait('login-stored');
    }
    const receipt = await authentication.cancel({ attemptId });
    const progress = await readProgress(events);
    const account = await authenticationState.read();
    assert.deepEqual([receipt.status, progress.status, account.status, account.accountLabel, await read('signed-in')],
      change === 'same account'
        ? ['canceled', 'canceled', 'authenticated', 'Grok account', 'existing-fixture-account']
        : ['completed', 'completed', 'authenticated', 'Grok account', 'replacement-fixture-account']);
    assert.equal((await events.next()).done, true);
  });
}

test('Grok cancel keeps an unrecognized native account outcome unsettled until a later read', { timeout: 12_000 }, async (t) => {
  const { authentication, authenticationState, mark, wait } = await createLoginFixture(t, {
    holdAfterStore: true, loginAccount: 'new-fixture-account', models: 'unknown-after-login',
  });
  const attemptId = 'grok:unsettled-account';
  const events = authentication.start({ attemptId, flow: 'device_code' })[Symbol.asyncIterator]();
  await readOutput(events);
  assert.equal((await readProgress(events)).status, 'awaiting_user');
  await mark('release-login');
  await wait('login-stored');
  assert.deepEqual(await authentication.cancel({ attemptId }), { status: 'accepted' });
  assert.equal((await events.next()).done, true);
  assert.equal((await authenticationState.read()).status, 'unknown');
  assert.deepEqual(await authentication.cancel({ attemptId }), { status: 'accepted' });
  await mark('reveal-account');
  assert.equal((await authenticationState.read()).status, 'authenticated');
  assert.deepEqual(await authentication.cancel({ attemptId }), { status: 'completed' });
});

for (const mode of ['abort', 'return', 'dispose', 'expire'] as const) {
  test(`Grok login stops its process group on ${mode}`, { timeout: 15_000 }, async (t) => {
    const { authentication, read, registry } = await createLoginFixture(t, { descendant: true });
    const controller = new AbortController();
    const events = authentication.start({
      attemptId: 'grok:teardown', flow: 'device_code', signal: controller.signal,
      ...(mode === 'expire' ? { deadlineAt: new Date(Date.now() + 6_000).toISOString() } : {}),
    })[Symbol.asyncIterator]();
    await readOutput(events);
    assert.equal((await readProgress(events)).status, 'awaiting_user');
    const pid = Number(await read('descendant-pid'));
    assert.equal(await processIsRunning(pid), true);
    if (mode === 'abort') controller.abort();
    if (mode === 'dispose') await registry.dispose();
    if (mode === 'return') {
      assert.equal((await events.return?.())?.done, true);
      // The runtime releases the reader at once and finishes the provider's return in the background.
      assert.equal(await processStopsWithin(pid, 5_000), true);
    } else {
      assert.equal((await readProgress(events)).status, mode === 'expire' ? 'expired' : 'canceled');
      assert.equal((await events.next()).done, true);
      assert.equal(await processIsRunning(pid), false);
    }
  });
}

for (const outcome of ['rejected', 'not-stored'] as const) {
  test(`Grok login surfaces ${outcome} without publishing CLI output`, { timeout: 10_000 }, async (t) => {
    const { authentication, authenticationState, diagnostics, homePath, mark } = await createLoginFixture(t, { outcome });
    await mark('release-login');
    const events = authentication.start({ attemptId: 'grok:failure', flow: 'device_code' })[Symbol.asyncIterator]();
    const outputs = [];
    for (let next = await events.next(); !next.done; next = await events.next()) outputs.push(next.value);
    const final = outputs.at(-1);
    assert.equal(final?.kind, 'authentication');
    const code = outcome === 'rejected' ? 'grok_build_login_failed' : 'grok_build_login_not_stored';
    assert.deepEqual([final.progress.status, final.progress.error?.code], ['failed', code]);
    assert.deepEqual(diagnostics, [{
      reasonCode: code, exitCode: outcome === 'rejected' ? 3 : 0, signal: null,
      stderrBytes: Buffer.byteLength('fixture-private-stderr\nThen enter this code:\n\u001b[1mABCD-EFGH\u001b[0m\n'),
      harnessLogs: [homePath + '/logs'],
    }]);
    assert.equal(JSON.stringify({ outputs, diagnostics }).includes('fixture-private-stderr'), false);
    assert.equal((await authenticationState.read()).status, 'unauthenticated');
  });
}

test('an expired Grok login deadline never spawns the CLI', { timeout: 5_000 }, async (t) => {
  const { authentication, read } = await createLoginFixture(t);
  const events = authentication.start({
    attemptId: 'grok:expired', flow: 'device_code', deadlineAt: '2020-01-01T00:00:00.000Z',
  })[Symbol.asyncIterator]();
  assert.equal((await readProgress(events)).status, 'expired');
  assert.equal((await events.next()).done, true);
  await assert.rejects(read('launch'), { code: 'ENOENT' });
});

test('Grok model discovery confirms a signed-out line that precedes native renewal', { timeout: 5_000 }, async (t) => {
  const { authenticationState } = await createLoginFixture(t, { models: 'refresh' });
  const { status, method, accountLabel } = await authenticationState.read();
  assert.deepEqual([status, method, accountLabel], ['authenticated', 'harness_login', 'Grok account']);
});

test('unrecognized Grok models output leaves native login state unknown', { timeout: 5_000 }, async (t) => {
  const { authenticationState } = await createLoginFixture(t, { models: 'unknown' });
  const { status, method, accountLabel } = await authenticationState.read();
  assert.deepEqual([status, method, accountLabel], ['unknown', undefined, undefined]);
});

test('Grok instances serialize login and logout by the resolved native home', { timeout: 12_000 }, async (t) => {
  const { authentication, alternate, mark, wait } = await createLoginFixture(t, { sharedHome: true });
  assert.equal(alternate?.kind, 'supported');
  const start = (port: typeof authentication, attemptId: string) => port.start({ attemptId, flow: 'device_code' })[Symbol.asyncIterator]();
  const existing = start(authentication, 'home-owner');
  await readOutput(existing);
  assert.equal((await readProgress(existing)).status, 'awaiting_user');
  const concurrent = start(alternate, 'home-contender');
  assert.equal((await readProgress(concurrent)).error?.code, 'grok_build_login_in_progress');
  assert.equal((await concurrent.next()).done, true);
  const deniedLogout = await alternate.signOut?.();
  assert.equal(deniedLogout?.error?.code, 'grok_build_login_in_progress');
  assert.deepEqual(await alternate.cancel({ attemptId: 'home-owner' }), { status: 'completed' });
  await mark('release-login');
  assert.equal((await readProgress(existing)).status, 'completed');
  assert.equal((await existing.next()).done, true);
  const logout = Promise.resolve(alternate.signOut?.());
  await wait('logout-entered');
  const duringLogout = start(authentication, 'during-logout');
  assert.equal((await readProgress(duringLogout)).error?.code, 'grok_build_login_in_progress');
  assert.equal((await duringLogout.next()).done, true);
  await mark('release-logout');
  assert.deepEqual(await logout, { status: 'completed' });
});
