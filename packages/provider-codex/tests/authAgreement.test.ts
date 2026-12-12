// ------------------------------------------------------------------------------------------------
//                authAgreement.test.ts - Readiness, sign-in state and sign-out agree with what Codex confirmed - Dependencies: authProbeInstance, authLogin
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentProviderReadiness } from '@agen-ai/agent-runtime';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';

import type { CodexJsonValue } from '../src/node/protocol.js';
import { AUTH_NOW, AUTH_NOW_MS, createCodexLoginTestInstance, createScriptedCodexLogin } from './support/authLogin.js';
import { CODEX_API_KEY_REFUSED, createCodexAuthProbeInstance } from './support/authProbeInstance.js';

const TIMEOUT = { timeout: 5_000 };
const options = { now: () => new Date(AUTH_NOW_MS) };
const API_KEY = 'sk-test-agreement-6d2b9e41';

function authentication(readiness: AgentProviderReadiness): unknown {
  return (readiness.diagnostics.data as Record<string, unknown>).authentication;
}

const UNVERIFIABLE_ACCOUNTS: Readonly<Record<string, CodexJsonValue>> = Object.freeze({
  'an empty result': {},
  'an account without requiresOpenaiAuth': { account: { type: 'chatgpt', email: null, planType: 'plus' } },
  'an account type this provider does not know': { account: { type: 'enterpriseSso' }, requiresOpenaiAuth: true },
  'an account without a type': { account: { email: null, planType: 'plus' }, requiresOpenaiAuth: true },
});

test('an account/read this provider cannot verify stays unknown: the sign-in state is unknown and readiness is not ready', TIMEOUT, async (t) => {
  for (const [name, account] of Object.entries(UNVERIFIABLE_ACCOUNTS)) {
    await t.test(name, async (sub) => {
      const harness = await createCodexAuthProbeInstance({ options, account });
      sub.after(() => harness.dispose());
      const readiness = await harness.instance.checkReadiness();
      assert.deepEqual([readiness.status, readiness.reason?.code], ['unavailable', 'codex_account_unknown']);
      assert.deepEqual(authentication(readiness), { route: 'harness_login', account: 'unknown' });
      assert.deepEqual(await harness.instance.authenticationState?.read(), { status: 'unknown', checkedAt: AUTH_NOW });
    });
  }
});

test('an API key Codex refused is unauthenticated and missing_credentials, and carries none of Codex\'s error text', TIMEOUT, async (t) => {
  const harness = await createCodexAuthProbeInstance({
    options, apiKeyLogin: CODEX_API_KEY_REFUSED, account: { account: null, requiresOpenaiAuth: true },
    configuration: { credentials: { apiKey: API_KEY } },
  });
  t.after(() => harness.dispose());

  const readiness = await harness.instance.checkReadiness();
  const state = await harness.instance.authenticationState?.read();
  assert.deepEqual([readiness.status, readiness.reason?.code], ['missing_credentials', 'codex_api_key_refused']);
  assert.deepEqual(state, { status: 'unauthenticated', checkedAt: AUTH_NOW });
  const serialized = JSON.stringify([readiness, state]);
  for (const text of ['Incorrect API key provided.', API_KEY]) assert.equal(serialized.includes(text), false, text);
});

test('an API-key login whose answer and completion carry fields this provider does not read is accepted', TIMEOUT, async (t) => {
  const harness = await createCodexAuthProbeInstance({
    options,
    apiKeyLogin: {
      result: { type: 'apiKey', expiresAt: null },
      completed: { loginId: null, success: true, error: null, onboardingEntrypoint: null, authMode: 'apikey' },
    },
    account: { account: { type: 'apiKey' }, requiresOpenaiAuth: true },
    configuration: { credentials: { apiKey: API_KEY } },
  });
  t.after(() => harness.dispose());

  const readiness = await harness.instance.checkReadiness();
  assert.deepEqual([readiness.status, authentication(readiness)], ['ready', { route: 'api_key' }]);
  assert.deepEqual(await harness.instance.authenticationState?.read(), {
    status: 'authenticated', checkedAt: AUTH_NOW, method: 'api_key', accountLabel: 'OpenAI API key',
  });
});

test('an API key Codex accepted but does not report as its account is not authenticated', TIMEOUT, async (t) => {
  const harness = await createCodexAuthProbeInstance({
    options, account: { account: { type: 'chatgpt', email: null, planType: 'plus' }, requiresOpenaiAuth: true },
    configuration: { credentials: { apiKey: API_KEY } },
  });
  t.after(() => harness.dispose());

  const readiness = await harness.instance.checkReadiness();
  assert.deepEqual([readiness.status, readiness.reason?.code], ['unavailable', 'codex_api_key_unconfirmed']);
  assert.deepEqual(await harness.instance.authenticationState?.read(), { status: 'unknown', checkedAt: AUTH_NOW });
});

test('a logout Codex does not answer within the request timeout is accepted, not completed, and closes its process', TIMEOUT, async (t) => {
  const logout = createScriptedCodexLogin({ hold: ['account/logout'] });
  const { authentication: port } = await createCodexLoginTestInstance(t, { logins: [logout], options: { limits: { requestTimeoutMs: 50 } } });

  assert.deepEqual(await port.signOut!({}), { status: 'accepted' });
  assert.deepEqual(logout.params('account/logout'), [null]);
  assert.equal(logout.codex.killed(), true);
});

test('a logout Codex confirmed stays completed when its process outlives SIGKILL; the failed teardown reaches onDiagnostic once', TIMEOUT, async (t) => {
  const diagnostics: ProviderDiagnostic[] = [];
  const logout = createScriptedCodexLogin();
  logout.codex.ignoreShutdown();
  const { authentication: port, harness } = await createCodexLoginTestInstance(t, {
    logins: [logout],
    options: { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic), limits: { terminationGracePeriodMs: 20, terminationKillWaitMs: 20 } },
  });

  try {
    assert.deepEqual(await port.signOut!({}), { status: 'completed' });
    assert.deepEqual(logout.params('account/logout'), [null]);
    assert.deepEqual(diagnostics.map(({ reasonCode, exitCode, signal }) => ({ reasonCode, exitCode, signal })), [
      { reasonCode: 'codex_app_server_shutdown_timeout', exitCode: null, signal: null },
    ]);
    await harness.instance.checkReadiness();
    assert.deepEqual(harness.spawned.map((record) => record.purpose), ['probe', 'login', 'probe'], 'the configuration before the sign-out, then readiness after it');
  } finally {
    logout.codex.exit(0);
  }
});
