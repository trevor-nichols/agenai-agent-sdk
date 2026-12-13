// ------------------------------------------------------------------------------------------------
//                loginCancelOutcomes.test.ts - What a Codex login cancel confirmed, from Codex's answer and account - Dependencies: authHomes
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import {
  AUTH_NOW,
  assertNoToken,
  createScriptedCodexLogin,
  outcome,
  progressOf,
  type CodexCancelAnswer,
  type ScriptedCodexLogin,
} from './support/authLogin.js';
import { createCodexHomes, type CodexHomeAccount } from './support/authHomes.js';
import { settleWithin } from './support/providerExecutionReader.js';

const TIMEOUT = { timeout: 5_000 };
const HOME = '/srv/codex-homes/cancel';
const LIMITS = { cancelGraceMs: 50 };
const WAIT_MS = 2_000;

async function cancelHome(t: TestContext, account: CodexHomeAccount, logins: readonly ScriptedCodexLogin[]) {
  const accounts: Record<string, CodexHomeAccount> = { [HOME]: account };
  const homes = await createCodexHomes(t, {
    accounts, instances: { 'codex-cancel-a': HOME, 'codex-cancel-b': HOME }, logins: { [HOME]: logins }, options: { limits: LIMITS },
  });
  return { homes, accounts, authentication: homes.authentication('codex-cancel-a') };
}

/** Starts a browser login, waits at Codex's URL, cancels it, and returns the receipt and what followed `awaiting_user`. */
async function cancelAwaitingLogin(t: TestContext, account: CodexHomeAccount, answer: CodexCancelAnswer) {
  const login = createScriptedCodexLogin({ cancel: answer });
  const { homes, accounts, authentication } = await cancelHome(t, account, [login]);
  const attempt = homes.read(authentication.start({ attemptId: 'login-cancel', flow: 'browser' }));
  await attempt.untilAwaitingUser();
  const ending = attempt.rest();
  const receipt = await settleWithin(authentication.cancel({ attemptId: 'login-cancel', reason: 'user_requested' }), 'the cancel receipt', WAIT_MS);
  const after = await ending;
  assert.deepEqual(login.params('account/login/cancel'), [{ loginId: login.loginId }]);
  assert.equal(login.codex.killed(), true);
  assertNoToken(attempt.outputs);
  return { homes, accounts, authentication, receipt, after };
}

test("Codex's notFound answer confirms no cancel: the receipt stays accepted, no canceled progress follows, and a later cancel reads Codex again", TIMEOUT, async (t) => {
  const { homes, authentication, receipt, after } = await cancelAwaitingLogin(t, 'none', 'notFound');
  assert.deepEqual(receipt, { status: 'accepted' });
  assert.deepEqual(after, []);

  const probes = homes.count('probe', HOME);
  assert.deepEqual(await authentication.cancel({ attemptId: 'login-cancel' }), { status: 'accepted' });
  assert.equal(homes.count('probe', HOME), probes + 1);
});

test('a JSON-RPC error answering the cancel confirms no cancel', TIMEOUT, async (t) => {
  const { receipt, after } = await cancelAwaitingLogin(t, 'none', 'error');
  assert.deepEqual(receipt, { status: 'accepted' });
  assert.deepEqual(after, []);
});

test('Codex honoring the cancel in a home that stays signed out is canceled', TIMEOUT, async (t) => {
  for (const answer of ['canceled', 'canceled_without_completion'] as const) {
    await t.test(answer, async (sub) => {
      const { receipt, after } = await cancelAwaitingLogin(sub, 'none', answer);
      assert.deepEqual(receipt, { status: 'canceled' });
      assert.deepEqual(after.map(progressOf), [{
        attemptId: 'login-cancel', status: 'canceled', occurredAt: AUTH_NOW, providerLoginId: 'codex-login-1',
      }]);
    });
  }
});

test('a login Codex completed before the cancel arrived is completed, for the receipt and the progress, whatever the home held', TIMEOUT, async (t) => {
  for (const before of ['none', 'chatgpt'] as const) {
    await t.test(`home held ${before}`, async (sub) => {
      const login = createScriptedCodexLogin({ cancel: 'completed' });
      const { homes, accounts, authentication } = await cancelHome(sub, before, [login]);
      const attempt = homes.read(authentication.start({ attemptId: 'login-raced', flow: 'device_code' }));
      await attempt.untilAwaitingUser();
      accounts[HOME] = 'chatgpt';

      assert.deepEqual(await authentication.cancel({ attemptId: 'login-raced', reason: 'user_requested' }), { status: 'completed' });
      assert.deepEqual((await attempt.rest()).map(progressOf), [{
        attemptId: 'login-raced', status: 'completed', occurredAt: AUTH_NOW, providerLoginId: login.loginId,
        accountLabel: 'ChatGPT Plus Subscription',
      }]);
      assert.equal((await homes.instance('codex-cancel-b').checkReadiness()).status, 'ready');
    });
  }
});

test('with a ChatGPT account already in the home, only a cancel Codex honored and completed as failed is canceled', TIMEOUT, async (t) => {
  const unconfirmed = await cancelAwaitingLogin(t, 'chatgpt', 'canceled_without_completion');
  assert.deepEqual(unconfirmed.receipt, { status: 'accepted' });
  assert.deepEqual(unconfirmed.after, []);

  const confirmed = await cancelAwaitingLogin(t, 'chatgpt', 'canceled');
  assert.deepEqual(confirmed.receipt, { status: 'canceled' });
  assert.deepEqual(confirmed.after.map(outcome), ['canceled']);
});

test("a retried cancel reads Codex against its own attempt: its own login landing completes it, a later login from another instance on the home does not", TIMEOUT, async (t) => {
  for (const landedBy of ['its own login', 'a later login'] as const) {
    await t.test(landedBy, async (sub) => {
      const first = createScriptedCodexLogin({ cancel: 'notFound' });
      const later = createScriptedCodexLogin({ loginId: 'codex-login-later' });
      const { homes, accounts, authentication } = await cancelHome(sub, 'none', [first, later]);
      const attempt = homes.read(authentication.start({ attemptId: 'login-first', flow: 'browser' }));
      await attempt.untilAwaitingUser();
      assert.deepEqual(await authentication.cancel({ attemptId: 'login-first' }), { status: 'accepted' });
      assert.deepEqual(await attempt.rest(), []);

      if (landedBy === 'a later login') {
        const next = homes.read(homes.authentication('codex-cancel-b').start({ attemptId: 'login-later', flow: 'browser' }));
        await next.untilAwaitingUser();
        accounts[HOME] = 'chatgpt';
        later.complete(true);
        assert.deepEqual((await next.rest()).map(outcome), ['completed']);
      } else {
        accounts[HOME] = 'chatgpt';
      }
      assert.deepEqual(await authentication.cancel({ attemptId: 'login-first' }),
        { status: landedBy === 'its own login' ? 'completed' : 'accepted' });
    });
  }
});

test("a retried cancel never claims a later sign-out's result: the home signed out after the attempt leaves it accepted", TIMEOUT, async (t) => {
  const login = createScriptedCodexLogin({ cancel: 'canceled_without_completion' });
  const signOut = createScriptedCodexLogin({ loginId: 'codex-sign-out' });
  const { homes, accounts, authentication } = await cancelHome(t, 'chatgpt', [login, signOut]);
  const attempt = homes.read(authentication.start({ attemptId: 'login-before-sign-out', flow: 'browser' }));
  await attempt.untilAwaitingUser();
  assert.deepEqual(await authentication.cancel({ attemptId: 'login-before-sign-out' }), { status: 'accepted' });
  assert.deepEqual(await attempt.rest(), []);

  accounts[HOME] = 'none';
  assert.deepEqual(await homes.authentication('codex-cancel-b').signOut!({}), { status: 'completed' });
  assert.deepEqual(await authentication.cancel({ attemptId: 'login-before-sign-out' }), { status: 'accepted' });
});

test('a cancel Codex never answers ends within the grace as accepted, and closes the login process', TIMEOUT, async (t) => {
  const login = createScriptedCodexLogin({ hold: ['account/login/cancel'] });
  const { homes, authentication } = await cancelHome(t, 'none', [login]);
  const attempt = homes.read(authentication.start({ attemptId: 'login-unanswered', flow: 'browser' }));
  await attempt.untilAwaitingUser();

  const receipt = await settleWithin(authentication.cancel({ attemptId: 'login-unanswered' }), 'the unanswered cancel to end', WAIT_MS);
  assert.deepEqual(receipt, { status: 'accepted' });
  assert.deepEqual(await attempt.rest(), []);
  assert.deepEqual(login.params('account/login/cancel'), [{ loginId: login.loginId }]);
  assert.equal(login.codex.killed(), true);
});

test('a login start Codex never answers ends within the grace once aborted, canceled by the deadline as expired', TIMEOUT, async (t) => {
  const aborted = createScriptedCodexLogin({ hold: ['account/login/start'] });
  const expired = createScriptedCodexLogin({ hold: ['account/login/start'] });
  const { homes, authentication } = await cancelHome(t, 'none', [aborted, expired]);
  const controller = new AbortController();
  const first = homes.read(authentication.start({ attemptId: 'login-start-held', flow: 'browser', signal: controller.signal }));
  assert.deepEqual([await first.next(), await first.next()].map(outcome), ['process.started', 'process.ready']);
  const ending = assert.rejects(first.rest(), { name: 'AbortError' });
  await aborted.received('account/login/start');

  controller.abort();
  const receipt = await settleWithin(authentication.cancel({ attemptId: 'login-start-held' }), 'the cancel of a held start', WAIT_MS);
  assert.deepEqual(receipt, { status: 'canceled' });
  await ending;
  assert.equal(aborted.codex.killed(), true);
  assert.deepEqual(aborted.params('account/login/cancel'), []);

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const deadlineAt = new Date(Date.parse(AUTH_NOW) + 50).toISOString();
  const second = homes.read(authentication.start({ attemptId: 'login-start-expired', flow: 'device_code', deadlineAt }));
  const secondEnding = second.rest();
  await expired.received('account/login/start');
  t.mock.timers.tick(50);
  t.mock.timers.tick(LIMITS.cancelGraceMs);
  assert.deepEqual((await secondEnding).map(outcome), ['process.started', 'process.ready', 'expired']);
  assert.equal(expired.codex.killed(), true);
});

test("a login's home stays claimed until its process has closed: a failed close keeps it, a later start retries the close", TIMEOUT, async (t) => {
  const stubborn = createScriptedCodexLogin();
  const next = createScriptedCodexLogin({ loginId: 'codex-login-next' });
  const accounts: Record<string, CodexHomeAccount> = { [HOME]: 'none' };
  const homes = await createCodexHomes(t, {
    accounts, instances: { 'codex-cancel-a': HOME, 'codex-cancel-b': HOME }, logins: { [HOME]: [stubborn, next] },
    options: { limits: { ...LIMITS, terminationGracePeriodMs: 20, terminationKillWaitMs: 20 } },
  });
  stubborn.codex.ignoreShutdown();
  const a = homes.authentication('codex-cancel-a');
  const attempt = homes.read(a.start({ attemptId: 'login-stubborn', flow: 'browser' }));
  await attempt.untilAwaitingUser();
  assert.deepEqual(await a.cancel({ attemptId: 'login-stubborn' }), { status: 'canceled' });
  assert.deepEqual((await attempt.rest()).map(outcome), ['canceled']);

  const otherInstance = homes.read(homes.authentication('codex-cancel-b').start({ attemptId: 'login-b', flow: 'browser' }));
  assert.equal(outcome(await otherInstance.next()), 'codex_login_in_progress');
  const retried = await Array.fromAsync(a.start({ attemptId: 'login-retry', flow: 'browser' }));
  assert.deepEqual(retried.map(outcome), ['codex_login_cleanup_failed']);
  assert.equal(homes.count('login', HOME), 1);

  stubborn.codex.exit(0);
  const after = homes.read(a.start({ attemptId: 'login-after-close', flow: 'browser' }));
  assert.equal((await after.untilAwaitingUser()).providerLoginId, next.loginId);
  next.complete(false);
  assert.deepEqual((await after.rest()).map(outcome), ['codex_chatgpt_login_failed']);
});

test('cancel during the initial account read gives a definitive receipt when the caller leaves', TIMEOUT, async (t) => {
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const homes = await createCodexHomes(t, {
    accounts: { [HOME]: 'none' }, instances: { instance: HOME },
    holdProbeAnswer: (_home, method) => {
      if (method === 'account/read') {
        reading.resolve();
        return release.promise;
      }
    },
  });
  const authentication = homes.authentication('instance');
  const attemptId = 'cancel-before-start';
  const ending = homes.read(authentication.start({ attemptId, flow: 'browser' })).rest();
  await reading.promise;
  const caller = new AbortController();
  const receipt = authentication.cancel({ attemptId, signal: caller.signal });
  caller.abort();
  release.resolve();
  assert.deepEqual((await ending).map(outcome), ['canceled']);
  assert.equal(homes.count('login', HOME), 0);
  assert.deepEqual(await receipt, { status: 'canceled' });
});

for (const [account, cancel, status] of [
  ['none', 'canceled_without_completion', 'canceled'],
  ['chatgpt', 'canceled', 'canceled'],
  ['chatgpt', 'completed', 'completed'],
] as const) {
  test(`login cancel at stdin closure reconciles ${cancel} in a ${account} home`, TIMEOUT, async (t) => {
    const method = 'account/login/cancel';
    const login = createScriptedCodexLogin({ hold: [method], cancel });
    const { authentication, homes } = await cancelHome(t, account, [login]);
    const attemptId = 'cancel-at-close';
    const attempt = homes.read(authentication.start({ attemptId, flow: 'browser' }));
    await attempt.untilAwaitingUser();
    const ending = attempt.rest();
    login.codex.ignoreShutdown();
    login.codex.process.stdin.once('finish', () => {
      login.answer(method);
      login.codex.exit(0);
    });
    assert.deepEqual(await authentication.cancel({ attemptId }), { status });
    assert.deepEqual((await ending).map(outcome), [status]);
    assert.deepEqual(login.params(method), [{ loginId: login.loginId }]);
  });
}

test('an acknowledged cancel keeps its own completion when the process outlives bounded close', TIMEOUT, async (t) => {
  const login = createScriptedCodexLogin({ cancel: 'canceled_without_completion' });
  const homes = await createCodexHomes(t, {
    accounts: { [HOME]: 'chatgpt' }, instances: { instance: HOME }, logins: { [HOME]: [login] },
    options: { limits: { ...LIMITS, terminationGracePeriodMs: 20, terminationKillWaitMs: 20 } },
  });
  const auth = homes.authentication('instance');
  const attemptId = 'cancel-before-close';
  const attempt = homes.read(auth.start({ attemptId, flow: 'browser' }));
  await attempt.untilAwaitingUser();
  const ending = attempt.rest();
  login.codex.ignoreShutdown();
  login.codex.process.stdin.once('finish', () => {
    login.codex.push({ method: 'account/login/completed', params: { loginId: 'other-login', success: true } });
    login.complete(false);
  });
  try {
    assert.deepEqual(await auth.cancel({ attemptId }), { status: 'canceled' });
    assert.deepEqual((await ending).map(outcome), ['canceled']);
  } finally {
    login.codex.exit(0);
  }
});

test('reconciling an unsettled login leaves its previous cancel receipt without a caller', TIMEOUT, async (t) => {
  const method = 'account/login/cancel';
  const login = createScriptedCodexLogin({ hold: [method] });
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let retrying = false;
  const diagnostics: string[] = [];
  const homes = await createCodexHomes(t, {
    accounts: { [HOME]: 'chatgpt' }, instances: { instance: HOME }, logins: { [HOME]: [login] },
    options: {
      limits: { ...LIMITS, terminationGracePeriodMs: 20, terminationKillWaitMs: 20 },
      onDiagnostic(event) { if (event.operation === method) diagnostics.push(event.reasonCode); },
    },
    holdProbeAnswer(_home, operation) {
      if (retrying && operation === 'account/read') {
        reading.resolve();
        return release.promise;
      }
    },
  });
  const auth = homes.authentication('instance');
  const attemptId = 'unsettled-retry';
  const attempt = homes.read(auth.start({ attemptId, flow: 'browser' }));
  await attempt.untilAwaitingUser();
  login.codex.ignoreShutdown();
  try {
    assert.deepEqual(await auth.cancel({ attemptId }), { status: 'accepted' });
    assert.deepEqual(await attempt.rest(), []);
    retrying = true;
    const retry = auth.cancel({ attemptId });
    await reading.promise;
    const closed = new Promise<void>((resolve) => login.codex.process.once('close', () => resolve()));
    login.answer(method);
    login.codex.exit(0);
    await closed;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(diagnostics, ['codex_call_answered_after_wait']);
    release.resolve();
    assert.deepEqual(await retry, { status: 'accepted' });
    assert.equal(login.params(method).length, 1);
  } finally {
    release.resolve();
    login.codex.exit(0);
  }
});
