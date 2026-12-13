// ------------------------------------------------------------------------------------------------
//                authMethodSupport.test.ts - Account and quota reads Codex does not offer, found at run time - Dependencies: authHomes, accountQuotaNativeServer
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import type { AgentAccountQuotaSnapshot } from '@agen-ai/agent-protocol';
import type { AgentProviderReadiness } from '@agen-ai/agent-runtime';

import type { ScriptedCodexProcess } from '../src/testing/index.js';
import {
  CODEX_ACCOUNT_READ_INVALID,
  CODEX_RATE_LIMITS_SIGNED_OUT,
  codexUnknownMethod,
  codexUnknownVariant,
  createCodexAccountQuotaNativeServer as nativeServer,
  type CodexAccountQuotaNativeServerOptions,
  type CodexJsonRpcErrorAnswer,
} from './support/accountQuotaNativeServer.js';
import { AUTH_NOW, createScriptedCodexLogin, loginError, outcome, progressOf, type CodexCancelAnswer } from './support/authLogin.js';
import { createCodexHomes } from './support/authHomes.js';
import { createCodexAuthProbeInstance } from './support/authProbeInstance.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { settleWithin } from './support/providerExecutionReader.js';

const TIMEOUT = { timeout: 5_000 };
const HOME = '/srv/codex-homes/method-support';
const REFUSING_HOME = '/srv/codex-homes/method-support-refusing';
const UNSUPPORTED_ACCOUNT_READ = codexUnknownMethod('account/read');
const UNSUPPORTED_RATE_LIMITS = codexUnknownMethod('account/rateLimits/read');
const UNSUPPORTED_LOGIN_START = codexUnknownMethod('account/login/start');
const CODEX_INTERNAL_ERROR: CodexJsonRpcErrorAnswer = Object.freeze({ code: -32_603, message: 'Codex could not reach its login server.' });
const unsupported = (code: string, message: string) => ({ code, message, category: 'invalid_request', recovery: { kind: 'none' } });
const LOGIN_UNSUPPORTED = unsupported('codex_login_unsupported', 'The running Codex does not offer account/login/start.');
/** The `account/login/start` types codex-cli 0.167.2 names when it refuses one it does not know. */
const LOGIN_TYPES = ['apiKey', 'chatgpt', 'chatgptDeviceCode', 'chatgptAuthTokens', 'amazonBedrock', 'amazonBedrockAccessKeys'];
const QUOTA_METHODS = ['initialize', 'initialized', 'config/read', 'configRequirements/read', 'account/read', 'account/rateLimits/read'];
const signal = new AbortController().signal;

function methods(process: ScriptedCodexProcess): string[] {
  return process.sentMessages.flatMap((message) => 'method' in message ? [message.method] : []);
}

function authenticationOf(readiness: AgentProviderReadiness): unknown {
  return (readiness.diagnostics.data as Record<string, unknown>).authentication;
}

/** One quota read per scripted Codex, in order. */
async function quotaReads(t: TestContext, servers: readonly CodexAccountQuotaNativeServerOptions[]) {
  const scripted = servers.map((options) => nativeServer(options).process);
  const harness = await createCodexTestInstance({ processes: [...scripted] });
  t.after(() => harness.dispose());
  const port = harness.instance.accountQuota;
  if (port.kind !== 'query_and_observe') throw new Error('Expected a supported Codex quota port.');
  const states: AgentAccountQuotaSnapshot['state'][] = [];
  for (let read = 0; read < scripted.length; read += 1) states.push((await port.query({ signal })).state);
  return { states, sent: scripted.map(methods), closed: scripted.map((process) => process.killed()) };
}

test('a Codex without account/rateLimits/read reports quota inapplicable; its other refusals leave quota temporarily unavailable', TIMEOUT, async (t) => {
  const cases: readonly (readonly [string, CodexJsonRpcErrorAnswer, AgentAccountQuotaSnapshot['state']])[] = [
    ['Codex does not know the method', UNSUPPORTED_RATE_LIMITS, 'inapplicable'],
    ["JSON-RPC's method not found", { code: -32_601, message: 'Method not found' }, 'inapplicable'],
    ['Codex refuses a home without its account', CODEX_RATE_LIMITS_SIGNED_OUT, 'temporarily_unavailable'],
    ['Codex does not know another method', codexUnknownMethod('account/rateLimits/readAll'), 'temporarily_unavailable'],
  ];
  for (const [name, refusal, state] of cases) {
    await t.test(name, async (sub) => {
      const read = await quotaReads(sub, [{ refuse: { 'account/rateLimits/read': refusal } }]);
      assert.deepEqual(read.states, [state]);
      assert.deepEqual(read.sent, [QUOTA_METHODS]);
      assert.deepEqual(read.closed, [true]);
    });
  }
});

test('each quota read asks the Codex installed then: once an update adds account/rateLimits/read, quota is available', TIMEOUT, async (t) => {
  const read = await quotaReads(t, [{ refuse: { 'account/rateLimits/read': UNSUPPORTED_RATE_LIMITS } }, {}]);
  assert.deepEqual(read.states, ['inapplicable', 'available']);
  assert.deepEqual(read.sent, [QUOTA_METHODS, QUOTA_METHODS]);
});

test("a Codex without account/read still reads quota, and Codex's answer to account/rateLimits/read decides; another account/read refusal does not", TIMEOUT, async (t) => {
  const cases: readonly (readonly [string, CodexAccountQuotaNativeServerOptions['refuse'], AgentAccountQuotaSnapshot['state']])[] = [
    ['Codex answers its limits', {}, 'available'],
    ['Codex does not know that either', { 'account/rateLimits/read': UNSUPPORTED_RATE_LIMITS }, 'inapplicable'],
    ['Codex refuses a home without its account', { 'account/rateLimits/read': CODEX_RATE_LIMITS_SIGNED_OUT }, 'temporarily_unavailable'],
  ];
  for (const [name, refuse, state] of cases) {
    await t.test(name, async (sub) => {
      const read = await quotaReads(sub, [{ refuse: { 'account/read': UNSUPPORTED_ACCOUNT_READ, ...refuse } }]);
      assert.deepEqual(read.states, [state]);
      assert.deepEqual(read.sent, [QUOTA_METHODS]);
    });
  }
  await t.test('Codex refuses the account/read it offers', async (sub) => {
    const read = await quotaReads(sub, [{ refuse: { 'account/read': CODEX_ACCOUNT_READ_INVALID } }]);
    assert.deepEqual(read.states, ['temporarily_unavailable']);
    assert.deepEqual(read.sent, [QUOTA_METHODS.slice(0, -1)]);
  });
});

test('on the logged-in route a Codex without account/read is ready and leaves sign-in to Codex; another account/read refusal is not ready', TIMEOUT, async (t) => {
  const homes = await createCodexHomes(t, {
    accounts: { [HOME]: 'unsupported', [REFUSING_HOME]: 'refused' },
    instances: { 'codex-unsupported': HOME, 'codex-refusing': REFUSING_HOME },
  });
  const unsupported = homes.instance('codex-unsupported');
  const readiness = await unsupported.checkReadiness();
  assert.equal(readiness.status, 'ready');
  assert.deepEqual(authenticationOf(readiness), { route: 'harness_login', account: 'unsupported' });
  assert.equal((await unsupported.authenticationState!.read()).status, 'unknown');

  const refused = await homes.instance('codex-refusing').checkReadiness();
  assert.deepEqual([refused.status, refused.reason?.code], ['unavailable', 'codex_auth_probe_unavailable']);
});

test('on the API-key route a Codex without account/read that accepted the key is ready, and its sign-in state stays unknown', TIMEOUT, async (t) => {
  const harness = await createCodexAuthProbeInstance({
    account: {}, accountError: UNSUPPORTED_ACCOUNT_READ, configuration: { credentials: { apiKey: 'sk-test-codex-method-support' } },
  });
  t.after(() => harness.dispose());
  const readiness = await harness.instance.checkReadiness();
  assert.equal(readiness.status, 'ready');
  assert.deepEqual(authenticationOf(readiness), { route: 'api_key' });
  assert.equal((await harness.instance.authenticationState!.read()).status, 'unknown');
});

test('a session opens in a session home whose Codex has no account/read; another account/read refusal there is refused and released', TIMEOUT, async (t) => {
  const released: string[] = [];
  const homes = await createCodexHomes(t, {
    accounts: { '/srv/codex-homes/method-support-instance': 'none', [HOME]: 'unsupported', [REFUSING_HOME]: 'refused' },
    instances: { 'codex-sessions': '/srv/codex-homes/method-support-instance' },
    options: {
      sessionHome: async ({ sessionId }) => {
        const path = sessionId === 'codex-session-unsupported' ? HOME : REFUSING_HOME;
        return { path, release: async () => { released.push(path); } };
      },
    },
  });
  const instance = homes.instance('codex-sessions');
  const opening = Promise.resolve(instance.adapter.createSession(codexSessionInput(homes, { sessionId: 'codex-session-unsupported' })));
  await assert.doesNotReject(opening);
  const session = await opening;
  await assert.rejects(Promise.resolve(instance.adapter.createSession(codexSessionInput(homes, { sessionId: 'codex-session-refusing' }))),
    { message: 'codex_account_unknown' });
  assert.deepEqual(released, [REFUSING_HOME]);
  // A session home's account is read, then, for a session that opens, its configuration.
  assert.deepEqual(homes.spawned.filter((spawn) => spawn.home !== '/srv/codex-homes/method-support-instance'), [
    { purpose: 'probe', home: HOME }, { purpose: 'probe', home: HOME }, { purpose: 'session', home: HOME },
    { purpose: 'probe', home: REFUSING_HOME },
  ]);
  await session.close({ reason: 'other' });
  assert.deepEqual(released, [REFUSING_HOME, HOME]);
});

test('in a home whose Codex has no account/read, a login Codex reports succeeded is completed on its word', TIMEOUT, async (t) => {
  const login = createScriptedCodexLogin();
  const homes = await createCodexHomes(t, { accounts: { [HOME]: 'unsupported' }, instances: { 'codex-login': HOME }, logins: { [HOME]: [login] } });
  const attempt = homes.read(homes.authentication('codex-login').start({ attemptId: 'login-unsupported', flow: 'device_code' }));
  await attempt.untilAwaitingUser();
  login.complete(true);
  assert.deepEqual((await attempt.rest()).map(progressOf), [{
    attemptId: 'login-unsupported', status: 'completed', occurredAt: AUTH_NOW, providerLoginId: login.loginId, accountLabel: 'ChatGPT account',
  }]);
});

test("in a home whose Codex has no account/read, a cancel rests on Codex's own messages for the login", TIMEOUT, async (t) => {
  const cases: readonly (readonly [string, CodexCancelAnswer, string])[] = [
    ['Codex honored it and reported the login failed', 'canceled', 'canceled'],
    ['Codex honored it and sent no completion', 'canceled_without_completion', 'accepted'],
    ['Codex completed the login first', 'completed', 'completed'],
  ];
  for (const [name, answer, status] of cases) {
    await t.test(name, async (sub) => {
      const login = createScriptedCodexLogin({ cancel: answer });
      const homes = await createCodexHomes(sub, {
        accounts: { [HOME]: 'unsupported' }, instances: { 'codex-cancel': HOME }, logins: { [HOME]: [login] },
        options: { limits: { cancelGraceMs: 50 } },
      });
      const authentication = homes.authentication('codex-cancel');
      const attempt = homes.read(authentication.start({ attemptId: 'login-cancel', flow: 'browser' }));
      await attempt.untilAwaitingUser();
      const receipt = await settleWithin(authentication.cancel({ attemptId: 'login-cancel', reason: 'user_requested' }), 'the cancel receipt', 2_000);
      assert.deepEqual(receipt, { status });
      assert.equal(login.codex.killed(), true);
    });
  }
});

test('a Codex without account/login/start fails either login flow as unsupported before any URL; another start refusal can be retried', TIMEOUT, async (t) => {
  const cases = [
    ['browser without the method', 'browser', UNSUPPORTED_LOGIN_START, LOGIN_UNSUPPORTED],
    ['device code without the method', 'device_code', UNSUPPORTED_LOGIN_START, LOGIN_UNSUPPORTED],
    ['browser without its login type', 'browser', codexUnknownVariant('chatgpt', LOGIN_TYPES.filter((type) => type !== 'chatgpt')),
      unsupported('codex_login_flow_unsupported', 'The running Codex does not offer the browser login.')],
    ['device code without its login type', 'device_code', codexUnknownVariant('chatgptDeviceCode', LOGIN_TYPES.filter((type) => type !== 'chatgptDeviceCode')),
      unsupported('codex_login_flow_unsupported', 'The running Codex does not offer the device-code login.')],
    ['device code refused for another login type', 'device_code', codexUnknownVariant('chatgpt', LOGIN_TYPES),
      loginError('codex_login_start_failed', 'Codex could not start its login.')],
    ['another refusal', 'browser', CODEX_INTERNAL_ERROR, loginError('codex_login_start_failed', 'Codex could not start its login.')],
  ] as const;
  for (const [name, flow, refusal, error] of cases) {
    await t.test(name, async (sub) => {
      const login = createScriptedCodexLogin({ refuse: { 'account/login/start': refusal } });
      const homes = await createCodexHomes(sub, { accounts: { [HOME]: 'none' }, instances: { 'codex-login': HOME }, logins: { [HOME]: [login] } });
      const outputs = await homes.read(homes.authentication('codex-login').start({ attemptId: 'login-unoffered', flow })).rest();
      assert.deepEqual(outputs.map(outcome), ['process.started', 'process.ready', error.code]);
      assert.deepEqual(progressOf(outputs.at(-1)), { attemptId: 'login-unoffered', status: 'failed', occurredAt: AUTH_NOW, error });
      assert.equal(login.codex.killed(), true);
    });
  }
});

test('a Codex without account/logout fails a sign-out as unsupported; another logout refusal stays codex_logout_failed', TIMEOUT, async (t) => {
  const cases = [
    [codexUnknownMethod('account/logout'), unsupported('codex_logout_unsupported', 'The running Codex does not offer account/logout.')],
    [CODEX_INTERNAL_ERROR, loginError('codex_logout_failed', 'Codex could not sign out.')],
  ] as const;
  for (const [refusal, error] of cases) {
    await t.test(error.code, async (sub) => {
      const login = createScriptedCodexLogin({ refuse: { 'account/logout': refusal } });
      const homes = await createCodexHomes(sub, { accounts: { [HOME]: 'chatgpt' }, instances: { 'codex-sign-out': HOME }, logins: { [HOME]: [login] } });
      assert.deepEqual(await homes.authentication('codex-sign-out').signOut!({}), { status: 'failed', error });
      assert.deepEqual(methods(login.codex), ['initialize', 'initialized', 'config/read', 'configRequirements/read', 'account/logout']);
    });
  }
});

test('on the API-key route a Codex without account/login/start is unavailable, not a refused key, and its sign-in state stays unknown', TIMEOUT, async (t) => {
  const cases = [
    ['without the method', UNSUPPORTED_LOGIN_START],
    ['without its apiKey login type', codexUnknownVariant('apiKey', LOGIN_TYPES.filter((type) => type !== 'apiKey'))],
  ] as const;
  for (const [name, refusal] of cases) {
    await t.test(name, async (sub) => {
      const harness = await createCodexAuthProbeInstance({
        account: {}, apiKeyLogin: refusal, configuration: { credentials: { apiKey: 'sk-test-codex-method-support' } },
      });
      sub.after(() => harness.dispose());
      const readiness = await harness.instance.checkReadiness();
      assert.deepEqual([readiness.status, readiness.reason?.code], ['unavailable', 'codex_api_key_login_unsupported']);
      assert.deepEqual(authenticationOf(readiness), { route: 'api_key' });
      assert.equal((await harness.instance.authenticationState!.read()).status, 'unknown');
    });
  }
});
