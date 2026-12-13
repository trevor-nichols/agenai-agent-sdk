// ------------------------------------------------------------------------------------------------
//                processReadinessAuthentication.test.ts - Codex readiness sign-in routes and probe errors - Dependencies: recorded app-server
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { createRedactingDisplayPolicy } from '@agen-ai/provider-kit/node';

import { createCodexDisplay } from '../src/node/displayText.js';
import type { CodexAppServerProcessSpawnOptions } from '../src/node/processTransport.js';
import type { CodexAppServerProcessReadinessOptions } from '../src/node/processProbe.js';
import { checkCodexAppServerProcessReadiness } from '../src/node/processReadiness.js';
import type { ScriptedCodexProcess } from '../src/testing/index.js';
import { codexRecordedProcess, type CodexRecordedAnswer } from './support/recordedAppServer.js';

const CODEX_TEST_ENV = { OPENAI_API_KEY: 'codex-test-token' };
const now = () => new Date('2026-07-05T19:00:00.000Z');

async function check(
  t: TestContext,
  codex: ScriptedCodexProcess,
  overrides: Partial<CodexAppServerProcessReadinessOptions> = {},
) {
  const workingDirectory = await realpath(await mkdtemp(join(tmpdir(), 'codex-readiness-')));
  t.after(() => rm(workingDirectory, { recursive: true, force: true }));
  const readiness = await checkCodexAppServerProcessReadiness({
    authMode: 'chatgpt', binaryPath: '/usr/local/bin/codex', workingDirectory, processStartTimeoutMs: 1_000,
    env: CODEX_TEST_ENV, spawner: () => codex.process, now,
    ...overrides,
  });
  return { readiness, diagnostics: readiness.diagnostics.data as Record<string, unknown> };
}

const failing = (code: number, message: string): CodexRecordedAnswer => ({ error: { code, message } });

test('Codex process readiness uses durable ChatGPT home without API-key injection', async (t) => {
  const env = { CODEX_HOME: '/Users/member/.codex', OPENAI_API_KEY: 'host-openai-key', PATH: '/usr/bin' };
  const codex = codexRecordedProcess({ answers: {
    'account/read': { result: { account: { type: 'chatgpt', email: 'member@example.com', planType: 'pro' }, requiresOpenaiAuth: true } },
    'model/list': { result: { data: [{ model: 'gpt-5-codex' }, { model: 'gpt-5.1-codex' }] } },
  } });
  let spawnEnv: CodexAppServerProcessSpawnOptions['env'];
  const { readiness, diagnostics } = await check(t, codex, {
    env,
    spawner: (_binaryPath, _args, options) => {
      spawnEnv = options.env;
      return codex.process;
    },
  });

  assert.equal(readiness.status, 'ready');
  assert.deepEqual(spawnEnv, env);
  assert.equal(codex.sentMessages.some((message) => 'method' in message && message.method === 'account/login/start'), false);
  assert.deepEqual(diagnostics.authentication, { route: 'harness_login', accountType: 'chatgpt', planType: 'pro' });
  assert.equal(diagnostics.codexHomeConfigured, true);
  assert.equal(diagnostics.modelCount, 2);
  assert.equal(JSON.stringify(readiness).includes('member@example.com'), false);
  assert.equal(JSON.stringify(readiness).includes('host-openai-key'), false);
});

test('Codex process readiness maps ChatGPT account/read auth gaps to missing auth', async (t) => {
  const { readiness, diagnostics } = await check(t, codexRecordedProcess({ answers: {
    'account/read': { result: { account: null, requiresOpenaiAuth: true } },
  } }));

  assert.equal(readiness.status, 'missing_credentials');
  assert.equal(readiness.reason?.code, 'codex_login_required');
  assert.equal(diagnostics.authMode, 'chatgpt');
  assert.deepEqual(diagnostics.authentication, { route: 'harness_login', loginFlows: ['device_code', 'browser'] });
});

test('Codex process readiness fails closed when ChatGPT account probes error', async (t) => {
  const { readiness, diagnostics } = await check(t, codexRecordedProcess({ answers: {
    'account/read': failing(401, 'not authenticated'),
  } }));

  assert.equal(readiness.status, 'missing_credentials');
  assert.equal(readiness.reason?.code, 'codex_login_required');
  assert.deepEqual(diagnostics.accountProbeError, { method: 'account/read', code: 401, message: 'not authenticated', data: null });
  assert.equal(JSON.stringify(readiness).includes(CODEX_TEST_ENV.OPENAI_API_KEY), false);
});

test('Codex process readiness fails closed when model auth probes error', async (t) => {
  const { readiness, diagnostics } = await check(t, codexRecordedProcess({ answers: {
    'model/list': failing(403, 'unauthorized model access'),
  } }), { authMode: 'api_key' });

  assert.equal(readiness.status, 'missing_credentials');
  assert.equal(readiness.reason?.code, 'codex_auth_missing');
  assert.equal((diagnostics.modelProbeError as { code?: number }).code, 403);
  assert.equal(JSON.stringify(readiness).includes(CODEX_TEST_ENV.OPENAI_API_KEY), false);
});

test('Codex process readiness redacts JSON-RPC error diagnostics', async (t) => {
  const secrets = ['message-secret', 'data-secret', 'bearer-secret', 'session-secret', 'json-secret'];
  const initializeError: CodexRecordedAnswer = { error: {
    code: -32_000,
    message: 'initialize failed OPENAI_API_KEY=message-secret',
    data: {
      OPENAI_API_KEY: 'data-secret',
      detail: 'Bearer bearer-secret',
      nested: { AGENAI_HOSTD_SESSION_TOKEN: 'session-secret', json: '{"OPENAI_API_KEY":"json-secret"}' },
    },
  } };

  await t.test('without a display policy, Codex error text is reported as written', async (t) => {
    const { readiness, diagnostics } = await check(t, codexRecordedProcess({ answers: { initialize: initializeError } }), {
      authMode: 'api_key',
    });
    const data = diagnostics.data as { detail?: string; nested?: { json?: string } };
    assert.equal(readiness.status, 'unavailable');
    assert.equal(readiness.reason?.code, 'codex_app_server_startup_failed');
    assert.deepEqual([diagnostics.message, data.detail, data.nested?.json], [
      'initialize failed OPENAI_API_KEY=message-secret', 'Bearer bearer-secret', '{"OPENAI_API_KEY":"json-secret"}',
    ]);
  });

  await t.test('with the redacting display policy, no secret is reported', async (t) => {
    const { readiness, diagnostics } = await check(t, codexRecordedProcess({ answers: { initialize: initializeError } }), {
      authMode: 'api_key', display: createCodexDisplay(createRedactingDisplayPolicy()),
    });
    const serialized = JSON.stringify(readiness);
    assert.equal(readiness.reason?.code, 'codex_app_server_startup_failed');
    for (const secret of secrets) assert.equal(serialized.includes(secret), false, secret);
    assert.match(String(diagnostics.message), /^initialize failed /u);
    assert.equal((diagnostics.data as { detail?: string }).detail?.startsWith('Bearer '), true);
  });
});
