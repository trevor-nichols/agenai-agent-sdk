// ------------------------------------------------------------------------------------------------
//                login.test.ts - Codex's own browser and device-code login through the authentication port - Dependencies: authLogin
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentInstanceId, parseAgentProviderKey } from '@agen-ai/agent-protocol';

import { createCodexProviderDriver } from '../src/node/index.js';
import {
  AUTH_NOW,
  AUTH_NOW_MS,
  CODEX_AUTH_URL,
  CODEX_DEVICE_URL,
  CODEX_USER_CODE,
  assertNoToken,
  createCodexLoginTestInstance,
  createScriptedCodexLogin,
  loginError,
  outcome,
  progressOf,
} from './support/authLogin.js';
import { CODEX_TEST_BINARY } from './support/codexHarness.js';

const TIMEOUT = { timeout: 5_000 };
const DEFAULT_EXPIRY = new Date(AUTH_NOW_MS + 300_000).toISOString();

test("a browser login sends { type: 'chatgpt' }, waits at Codex's authUrl and completes once a fresh account/read shows the ChatGPT login", TIMEOUT, async (t) => {
  const login = createScriptedCodexLogin();
  const { authentication, count, read } = await createCodexLoginTestInstance(t, { logins: [login], probe: { planType: 'pro' } });
  const deadlineAt = new Date(AUTH_NOW_MS + 60_000).toISOString();
  const attempt = read(authentication.start({ attemptId: 'login-browser', flow: 'browser', deadlineAt }));

  const prompt = [await attempt.next(), await attempt.next(), await attempt.next()];
  assert.deepEqual(prompt.map(outcome), ['process.started', 'process.ready', 'awaiting_user']);
  assert.deepEqual(login.params('account/login/start'), [{ type: 'chatgpt' }]);
  assert.deepEqual(progressOf(prompt[2]), {
    attemptId: 'login-browser', status: 'awaiting_user', occurredAt: AUTH_NOW, providerLoginId: login.loginId,
    verificationUrl: CODEX_AUTH_URL, expiresAt: deadlineAt, interaction: { kind: 'browser', url: CODEX_AUTH_URL },
  });
  assert.equal(count('probe'), 2, 'the configuration and the account before the login');

  login.complete(true);
  const ending = await attempt.rest();
  assert.deepEqual(ending.map(progressOf), [{
    attemptId: 'login-browser', status: 'completed', occurredAt: AUTH_NOW, providerLoginId: login.loginId,
    accountLabel: 'ChatGPT Pro 20x Subscription',
  }]);
  assert.equal(count('probe'), 3);
  assert.equal(login.codex.killed(), true);
  assertNoToken(attempt.outputs);
});

test('a completed login makes readiness and the configuration catalog read Codex again', TIMEOUT, async (t) => {
  const login = createScriptedCodexLogin();
  const { authentication, harness, count, read } = await createCodexLoginTestInstance(t, { logins: [login] });
  await harness.instance.checkReadiness();
  await harness.instance.configuration?.listConfiguration();
  await harness.instance.checkReadiness();
  assert.equal(count('probe'), 1);

  const attempt = read(authentication.start({ attemptId: 'login-refresh', flow: 'device_code' }));
  await attempt.untilAwaitingUser();
  login.complete(true);
  assert.deepEqual((await attempt.rest()).map(outcome), ['completed']);
  assert.equal(count('probe'), 3, 'the account before the login and the one Codex stored');
  assert.equal(login.codex.killed(), true);

  await harness.instance.configuration?.listConfiguration();
  assert.equal(count('probe'), 4);
  await harness.instance.checkReadiness();
  assert.equal(count('probe'), 5);
  assertNoToken(attempt.outputs);
});

test("a device-code login sends { type: 'chatgptDeviceCode' }, shows Codex's URL and code, and success: false fails without Codex's error text", TIMEOUT, async (t) => {
  const login = createScriptedCodexLogin();
  const { authentication, count, read } = await createCodexLoginTestInstance(t, { logins: [login] });
  const attempt = read(authentication.start({ attemptId: 'login-device', flow: 'device_code' }));

  assert.deepEqual(await attempt.untilAwaitingUser(), {
    attemptId: 'login-device', status: 'awaiting_user', occurredAt: AUTH_NOW, providerLoginId: login.loginId,
    verificationUrl: CODEX_DEVICE_URL, userCode: CODEX_USER_CODE, expiresAt: DEFAULT_EXPIRY,
    interaction: { kind: 'device_code', verificationUrl: CODEX_DEVICE_URL, userCode: CODEX_USER_CODE },
  });
  assert.deepEqual(login.params('account/login/start'), [{ type: 'chatgptDeviceCode' }]);

  login.complete(false);
  assert.deepEqual((await attempt.rest()).map(progressOf), [{
    attemptId: 'login-device', status: 'failed', occurredAt: AUTH_NOW,
    error: loginError('codex_chatgpt_login_failed', 'Codex reported that the ChatGPT login failed.'),
  }]);
  assert.equal(count('probe'), 2, 'only the configuration and the account before the login');
  assert.equal(login.codex.killed(), true);
  assertNoToken(attempt.outputs);
});

test('success: true without a stored ChatGPT account fails codex_login_not_stored', TIMEOUT, async (t) => {
  const login = createScriptedCodexLogin();
  const { authentication, count, read } = await createCodexLoginTestInstance(t, { logins: [login], probe: { account: 'none' } });
  const attempt = read(authentication.start({ attemptId: 'login-unstored', flow: 'browser' }));
  await attempt.untilAwaitingUser();

  login.complete(true);
  assert.deepEqual((await attempt.rest()).map(progressOf), [{
    attemptId: 'login-unstored', status: 'failed', occurredAt: AUTH_NOW,
    error: loginError('codex_login_not_stored', 'Codex did not store the new login.'),
  }]);
  assert.equal(count('probe'), 3, 'the configuration and the account before the login, and the account after it');
  assert.equal(login.codex.killed(), true);
  assertNoToken(attempt.outputs);
});

test('one login runs per instance: a second start fails codex_login_in_progress without a process, and the slot frees after completion, failure, cancel and expiry', TIMEOUT, async (t) => {
  const logins = [1, 2, 3, 4, 5].map((index) => createScriptedCodexLogin({ loginId: `codex-login-${index}` }));
  const { authentication, count, read } = await createCodexLoginTestInstance(t, { logins });
  const endings = ['completed', 'failed', 'canceled', 'expired'] as const;
  const expiresAfterMs = 150;

  for (const [index, ending] of endings.entries()) {
    const attemptId = `login-slot-${index + 1}`;
    const login = logins[index]!;
    // The expiring attempt's deadline is on a mocked clock: it passes once the refused second start has been checked.
    if (ending === 'expired') t.mock.timers.enable({ apis: ['setTimeout'] });
    const attempt = read(authentication.start({
      attemptId, flow: 'device_code',
      ...(ending === 'expired' ? { deadlineAt: new Date(AUTH_NOW_MS + expiresAfterMs).toISOString() } : {}),
    }));
    await attempt.untilAwaitingUser();
    assert.equal(count('login'), index + 1);

    const refused = read(authentication.start({ attemptId: `login-refused-${index + 1}`, flow: 'browser' }));
    assert.deepEqual(progressOf(await refused.next()), {
      attemptId: `login-refused-${index + 1}`, status: 'failed', occurredAt: AUTH_NOW,
      error: loginError('codex_login_in_progress', 'Another Codex login is in progress.'),
    });
    assert.deepEqual(await refused.rest(), []);
    assert.equal(count('login'), index + 1);

    if (ending === 'completed' || ending === 'failed') login.complete(ending === 'completed');
    if (ending === 'canceled') await authentication.cancel({ attemptId, reason: 'user_requested' });
    if (ending === 'expired') t.mock.timers.tick(expiresAfterMs);
    assert.equal(progressOf((await attempt.rest()).at(-1)).status, ending);
    assert.equal(login.codex.killed(), true);
    assertNoToken([attempt.outputs, refused.outputs]);
  }
  t.mock.timers.reset();

  const last = read(authentication.start({ attemptId: 'login-slot-5', flow: 'browser' }));
  await last.untilAwaitingUser();
  assert.equal(count('login'), 5);
  await authentication.cancel({ attemptId: 'login-slot-5', reason: 'user_requested' });
  await last.rest();
});

test('an attempt id starts one login: reusing it fails codex_login_attempt_invalid without a process', TIMEOUT, async (t) => {
  const login = createScriptedCodexLogin();
  const { authentication, count, read } = await createCodexLoginTestInstance(t, { logins: [login] });
  const first = read(authentication.start({ attemptId: 'login-once', flow: 'device_code' }));
  await first.untilAwaitingUser();
  login.complete(false);
  await first.rest();

  const reused = await Array.fromAsync(authentication.start({ attemptId: 'login-once', flow: 'browser' }));
  assert.deepEqual(reused.map(progressOf), [{
    attemptId: 'login-once', status: 'failed', occurredAt: AUTH_NOW,
    error: loginError('codex_login_attempt_invalid', 'This login attempt was already started.'),
  }]);
  assert.equal(count('login'), 1);
  assert.equal(login.codex.killed(), true);
  assertNoToken([first.outputs, reused]);
});

test('the terminal flow is refused before any Codex process starts', TIMEOUT, async (t) => {
  const { authentication, harness, count } = await createCodexLoginTestInstance(t, { logins: [] });
  await assert.rejects(Array.fromAsync(authentication.start({ attemptId: 'login-terminal', flow: 'terminal' })),
    { name: 'AgentProviderContractError', code: 'input_capability_mismatch' });
  assert.equal(count('login'), 0);

  // Below the runtime's flow check, the driver's own instance refuses it too.
  const driver = createCodexProviderDriver({ spawn: () => { throw new Error('No Codex process may start.'); } });
  const raw = await driver.materialize({
    providerKey: parseAgentProviderKey('codex'), instanceId: parseAgentInstanceId('codex-raw-login'),
    driverConfiguration: { binaryPath: CODEX_TEST_BINARY, catalogWorkingDirectory: harness.workingDirectory },
  });
  t.after(() => raw.dispose());
  assert.equal(raw.adapter.authentication.kind, 'supported');
  if (raw.adapter.authentication.kind !== 'supported') return;
  const outputs = await Array.fromAsync(raw.adapter.authentication.start({ attemptId: 'login-terminal', flow: 'terminal' }));
  assert.deepEqual(outputs.map(outcome), ['codex_login_flow_unsupported']);
});

test('instance reads answer while a login waits for the user, without touching its process', TIMEOUT, async (t) => {
  const login = createScriptedCodexLogin();
  const { authentication, harness, count, read } = await createCodexLoginTestInstance(t, { logins: [login] });
  const attempt = read(authentication.start({ attemptId: 'login-beside', flow: 'browser' }));
  await attempt.untilAwaitingUser();

  const signal = AbortSignal.timeout(1_000);
  assert.deepEqual(await harness.instance.authenticationState?.read({ signal }), {
    status: 'authenticated', checkedAt: AUTH_NOW, method: 'harness_login',
    accountLabel: 'ChatGPT account', planLabel: 'ChatGPT Plus Subscription',
  });
  assert.equal((await harness.instance.checkReadiness({ signal })).status, 'ready');
  assert.ok((await harness.instance.configuration?.listConfiguration({ signal }))?.fields.length);
  assert.equal(count('probe'), 4, 'the configuration and the account before the login, the sign-in read and readiness');
  assert.deepEqual(login.codex.sentMessages.flatMap((message) => 'method' in message ? [message.method] : []),
    ['initialize', 'initialized', 'config/read', 'configRequirements/read', 'account/login/start']);

  await authentication.cancel({ attemptId: 'login-beside', reason: 'user_requested' });
  assert.deepEqual((await attempt.rest()).map(outcome), ['canceled']);
  assert.equal(login.codex.killed(), true);
  assertNoToken(attempt.outputs);
});
