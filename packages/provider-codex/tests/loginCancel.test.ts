// ------------------------------------------------------------------------------------------------
//                loginCancel.test.ts - Ending Codex's login natively: cancel, deadline, abort, disposal, sign-out - Dependencies: authLogin
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { fakeClock } from './support/fakeClock.js';
import { runAuthCallScenario } from './support/authCallScenarios.js';
import {
  AUTH_NOW,
  AUTH_NOW_MS,
  assertNoToken,
  createCodexLoginTestInstance,
  createScriptedCodexLogin,
  isPending,
  loginError,
  outcome,
  progressOf,
} from './support/authLogin.js';

const TIMEOUT = { timeout: 5_000 };

test("cancel sends account/login/cancel with Codex's loginId and resolves canceled only after Codex answered", TIMEOUT, async (t) => {
  const login = createScriptedCodexLogin({ hold: ['account/login/cancel'] });
  const { authentication, read } = await createCodexLoginTestInstance(t, { logins: [login] });
  const attempt = read(authentication.start({ attemptId: 'login-cancel', flow: 'browser' }));
  await attempt.untilAwaitingUser();
  const ending = attempt.rest();

  const canceling = authentication.cancel({ attemptId: 'login-cancel', reason: 'user_requested' });
  await login.received('account/login/cancel');
  assert.deepEqual(login.params('account/login/cancel'), [{ loginId: login.loginId }]);
  assert.equal(await isPending(canceling), true);
  assert.equal(await isPending(ending), true);

  login.answer('account/login/cancel');
  assert.deepEqual(await canceling, { status: 'canceled' });
  assert.deepEqual((await ending).map(progressOf), [{
    attemptId: 'login-cancel', status: 'canceled', occurredAt: AUTH_NOW, providerLoginId: login.loginId,
  }]);
  assert.equal(login.codex.killed(), true);
  assertNoToken(attempt.outputs);
});

test('the deadline cancels the login natively and ends it expired', TIMEOUT, async (t) => {
  const login = createScriptedCodexLogin();
  const { authentication, read } = await createCodexLoginTestInstance(t, { logins: [login] });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const deadlineAt = new Date(AUTH_NOW_MS + 100).toISOString();
  const attempt = read(authentication.start({ attemptId: 'login-deadline', flow: 'device_code', deadlineAt }));
  assert.equal((await attempt.untilAwaitingUser()).expiresAt, deadlineAt);
  t.mock.timers.tick(100);

  assert.deepEqual((await attempt.rest()).map(progressOf), [{
    attemptId: 'login-deadline', status: 'expired', occurredAt: AUTH_NOW, providerLoginId: login.loginId,
  }]);
  assert.deepEqual(login.params('account/login/cancel'), [{ loginId: login.loginId }]);
  assert.equal(login.codex.killed(), true);
  assertNoToken(attempt.outputs);
});

test('aborting the start signal releases the iterator while Codex owns the native cancel', TIMEOUT, async (t) => {
  const login = createScriptedCodexLogin({ hold: ['account/login/cancel'] });
  const { authentication, read } = await createCodexLoginTestInstance(t, { logins: [login] });
  const controller = new AbortController();
  const attempt = read(authentication.start({ attemptId: 'login-abort', flow: 'browser', signal: controller.signal }));
  await attempt.untilAwaitingUser();
  const ended = assert.rejects(attempt.rest(), { name: 'AbortError' });

  controller.abort();
  await login.received('account/login/cancel');
  assert.deepEqual(login.params('account/login/cancel'), [{ loginId: login.loginId }]);
  await ended;
  assert.equal(login.codex.killed(), false);

  const cleanup = authentication.cancel({ attemptId: 'login-abort' });
  login.answer('account/login/cancel');
  assert.deepEqual(await cleanup, { status: 'canceled' });
  assert.equal(login.codex.killed(), true);
  assertNoToken(attempt.outputs);
});

test('disposing the registry during an awaiting login cancels it natively and closes the login process', TIMEOUT, async (t) => {
  const login = createScriptedCodexLogin();
  const { authentication, harness, read } = await createCodexLoginTestInstance(t, { logins: [login] });
  const attempt = read(authentication.start({ attemptId: 'login-dispose', flow: 'device_code' }));
  await attempt.untilAwaitingUser();

  await harness.registry.dispose();
  assert.deepEqual(login.params('account/login/cancel'), [{ loginId: login.loginId }]);
  assert.equal(login.codex.killed(), true);
  assert.deepEqual((await attempt.rest()).map(outcome), ['canceled']);
  assertNoToken(attempt.outputs);
});

test('signOut sends account/logout in a login process of its own, completes only after Codex answered, and readiness reads Codex again', TIMEOUT, async (t) => {
  const logout = createScriptedCodexLogin({ hold: ['account/logout'] });
  const { authentication, harness } = await createCodexLoginTestInstance(t, { logins: [logout] });
  await harness.instance.checkReadiness();
  await harness.instance.checkReadiness();

  const signingOut = authentication.signOut!({});
  await logout.received('account/logout');
  assert.deepEqual(logout.codex.sentMessages.flatMap((message) => 'method' in message ? [message.method] : []),
    ['initialize', 'initialized', 'config/read', 'configRequirements/read', 'account/logout']);
  assert.equal(await isPending(signingOut), true);

  logout.answer('account/logout');
  assert.deepEqual(await signingOut, { status: 'completed' });
  assert.equal(logout.codex.killed(), true);
  await harness.instance.checkReadiness();
  assert.deepEqual(harness.spawned.map((record) => record.purpose), ['probe', 'login', 'probe']);
});

test('signOut fails codex_login_in_progress while a login is active', TIMEOUT, async (t) => {
  const login = createScriptedCodexLogin();
  const { authentication, count, read } = await createCodexLoginTestInstance(t, { logins: [login] });
  const attempt = read(authentication.start({ attemptId: 'login-before-sign-out', flow: 'browser' }));
  await attempt.untilAwaitingUser();

  assert.deepEqual(await authentication.signOut!({}), {
    status: 'failed', error: loginError('codex_login_in_progress', 'Codex cannot sign out while a login is in progress.'),
  });
  assert.equal(count('login'), 1);
  assert.equal(login.params('account/logout').length, 0);

  await authentication.cancel({ attemptId: 'login-before-sign-out', reason: 'user_requested' });
  assert.deepEqual((await attempt.rest()).map(outcome), ['canceled']);
  assert.equal(login.codex.killed(), true);
  assertNoToken(attempt.outputs);
});

for (const operation of ['account/logout', 'account/login/cancel'] as const) {
  for (const allLeave of [true, false]) {
    test(`${operation} reports its late answer only when every joined caller left (allLeave=${allLeave})`, TIMEOUT, async (t) => {
      const run = await runAuthCallScenario(t, { operation, outcome: 'acknowledge', abort: [true, allLeave] });
      const cancel = operation === 'account/login/cancel';
      const second = allLeave ? 'accepted' : cancel ? 'canceled' : 'completed';
      assert.deepEqual(run.receipts, [{ status: 'accepted' }, { status: second }]);
      assert.equal(run.writes.length, 1);
      assert.deepEqual(run.progress, cancel ? ['canceled'] : []);
      // The reader reading through receives the login's end, a separate write from the cancel.
      assert.deepEqual(run.diagnostics, allLeave ? ['codex_call_answered_after_wait'] : []);
    });
  }
}

for (const abort of [[], [true]] as const) {
  test(`a provider-initiated cancel reconciles a late reply with ${abort.length} departed application caller(s)`, TIMEOUT, async (t) => {
    fakeClock(t);
    const run = await runAuthCallScenario(t, { operation: 'account/login/cancel', outcome: 'acknowledge', abort, startAbort: true, afterRpcGrace: true });
    assert.equal(run.writes.length, 1);
    assert.deepEqual(run.receipts, abort.map(() => ({ status: 'accepted' })));
    // The departed reader gets one report of the login's end; departed cancel callers get one of the cancel's answer.
    assert.deepEqual(run.diagnostics, [...abort.map(() => 'codex_call_answered_after_wait'), 'codex_login_canceled_after_wait']);
    assert.deepEqual(run.progress, []);
    assert.equal(run.readerError, 'AbortError');
  });
}
