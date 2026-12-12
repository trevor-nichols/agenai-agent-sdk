// ------------------------------------------------------------------------------------------------
//                authenticationRoutes.test.ts - Codex's API-key and logged-in routes through the public driver - Dependencies: codexHarness
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentProviderReadiness } from '@agen-ai/agent-runtime';

import { createCodexScriptResponder, createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { AUTH_NOW, AUTH_NOW_MS } from './support/authLogin.js';
import { createCodexAuthProbeInstance } from './support/authProbeInstance.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';

const ENV = Object.freeze({ PATH: '/usr/bin:/bin', HOME: '/Users/codex-route-test' });
const API_KEY = 'sk-test-route-3f9a1c7e';
const LAUNCH = ['app-server', '--listen', 'stdio://'];
const options = { now: () => new Date(AUTH_NOW_MS) };

/** A session process answered like Codex's app-server, so the provider's own traffic is what the test reads. */
function respondingCodex(): ScriptedCodexProcess {
  const respond = createCodexScriptResponder({});
  return createScriptedCodexProcess([], (message, process) => {
    for (const answer of respond(message)) process.push(answer);
  });
}

function authenticationDiagnostics(readiness: AgentProviderReadiness): unknown {
  return (readiness.diagnostics.data as Record<string, unknown>).authentication;
}

function methods(codex: ScriptedCodexProcess): string[] {
  return codex.sentMessages.flatMap((message) => 'method' in message ? [message.method] : []);
}

test('the API-key route logs Codex in with the key in memory, reports route api_key and offers no login', async (t) => {
  const session = respondingCodex();
  const harness = await createCodexTestInstance({
    processes: [session], options, configuration: { credentials: { apiKey: API_KEY }, env: ENV },
  });
  t.after(() => harness.dispose());

  const readiness = await harness.instance.checkReadiness();
  assert.equal(readiness.status, 'ready');
  assert.deepEqual(authenticationDiagnostics(readiness), { route: 'api_key' });
  await harness.adapter.createSession(codexSessionInput(harness));

  assert.deepEqual(harness.spawned.map((record) => record.purpose), ['probe', 'session']);
  for (const record of harness.spawned) {
    assert.deepEqual(record.env, { ...ENV, OPENAI_API_KEY: API_KEY });
    assert.deepEqual(record.args, ['-c', 'cli_auth_credentials_store="ephemeral"', ...LAUNCH]);
  }
  assert.deepEqual(session.sentMessages.slice(0, 3).map((message) => 'method' in message ? message.method : null),
    ['initialize', 'initialized', 'account/login/start']);
  assert.deepEqual('params' in session.sentMessages[2]! ? session.sentMessages[2].params : null, { type: 'apiKey', apiKey: API_KEY });

  assert.deepEqual(await harness.instance.authenticationState?.read(), {
    status: 'authenticated', checkedAt: AUTH_NOW, method: 'api_key', accountLabel: 'OpenAI API key',
  });
  assert.deepEqual(harness.adapter.authentication, { kind: 'unsupported' });
  assert.deepEqual(harness.instance.capabilities.authentication, { kind: 'unsupported' });
});

test("the logged-in route reports Codex's ChatGPT account and plan, and neither logs Codex in nor adds a credential", async (t) => {
  const session = respondingCodex();
  const harness = await createCodexTestInstance({
    processes: [session], options, configuration: { env: ENV }, probe: { account: 'chatgpt', planType: 'pro' },
  });
  t.after(() => harness.dispose());

  const readiness = await harness.instance.checkReadiness();
  assert.equal(readiness.status, 'ready');
  assert.deepEqual(authenticationDiagnostics(readiness), { route: 'harness_login', accountType: 'chatgpt', planType: 'pro' });
  await harness.adapter.createSession(codexSessionInput(harness));
  assert.deepEqual(await harness.instance.authenticationState?.read(), {
    status: 'authenticated', checkedAt: AUTH_NOW, method: 'harness_login',
    accountLabel: 'ChatGPT account', planLabel: 'ChatGPT Pro 20x Subscription',
  });

  assert.deepEqual(harness.spawned.map((record) => record.purpose), ['probe', 'session', 'probe']);
  for (const record of harness.spawned) {
    assert.deepEqual(record.env, ENV);
    assert.deepEqual(record.args, LAUNCH);
  }
  assert.equal(methods(session).includes('account/login/start'), false);
  assert.equal(methods(session).includes('thread/start'), true);
});

test('the logged-in route without a Codex account is missing_credentials and names both login flows', async (t) => {
  const harness = await createCodexTestInstance({ options, probe: { account: 'none' } });
  t.after(() => harness.dispose());

  const readiness = await harness.instance.checkReadiness();
  assert.equal(readiness.status, 'missing_credentials');
  assert.equal(readiness.reason?.code, 'codex_login_required');
  assert.deepEqual(authenticationDiagnostics(readiness), { route: 'harness_login', loginFlows: ['device_code', 'browser'] });
  assert.deepEqual(await harness.instance.authenticationState?.read(), { status: 'unauthenticated', checkedAt: AUTH_NOW });
});

test('an API key the user stored in Codex is ready under the logged-in route', async (t) => {
  const harness = await createCodexTestInstance({ options, probe: { account: 'apiKey' } });
  t.after(() => harness.dispose());

  const readiness = await harness.instance.checkReadiness();
  assert.equal(readiness.status, 'ready');
  assert.deepEqual(authenticationDiagnostics(readiness), { route: 'harness_login', accountType: 'apiKey' });
  assert.deepEqual(await harness.instance.authenticationState?.read(), {
    status: 'authenticated', checkedAt: AUTH_NOW, method: 'harness_login', accountLabel: 'OpenAI API key',
  });
});

test("the logged-in route's probes read Codex's account without logging in, and no email or token reaches readiness or the sign-in state", async (t) => {
  const email = 'member@example.com';
  const token = 'eyJhbGciOiJSUzI1NiJ9.codex-route-id-token.c2lnbmF0dXJl';
  const harness = await createCodexAuthProbeInstance({
    options,
    account: {
      account: { type: 'chatgpt', email, planType: 'plus', idToken: token, chatgptAccountId: 'account-route-1' },
      requiresOpenaiAuth: true,
    },
  });
  t.after(() => harness.dispose());

  const readiness = await harness.instance.checkReadiness();
  const state = await harness.instance.authenticationState?.read();
  assert.equal(readiness.status, 'ready');
  assert.equal(state?.status, 'authenticated');
  assert.deepEqual(authenticationDiagnostics(readiness), { route: 'harness_login', accountType: 'chatgpt', planType: 'plus' });
  const serialized = JSON.stringify([readiness, state]);
  for (const identity of [email, token, 'account-route-1']) assert.equal(serialized.includes(identity), false, identity);
  assert.deepEqual(harness.probes.map((probe) => methods(probe).filter((method) => method.startsWith('account/'))),
    [['account/read'], ['account/read']]);
});
