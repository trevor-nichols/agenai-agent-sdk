// ------------------------------------------------------------------------------------------------
//                processLimits.test.ts - The configured start timeout and termination limits bound every Codex process - Dependencies: processInstance
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { parseAgentEnvironmentId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { CodexAppServerPurpose } from '../src/node/processTransport.js';
import { codexSessionInput } from './support/codexHarness.js';
import { createCodexProcessInstance, type CodexProcessInstance, type CodexSpawnBehavior } from './support/processInstance.js';
import { waitUntil } from './support/providerExecutionReader.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

const START_TIMEOUT_MS = 100;
/** Every bound but the one a test exercises is held far beyond any load, so only that one can fire. */
const HELD_MS = 60_000;
/** Far below the 10 s default start timeout, the 30 s API-key login bound and the 5 s + 2 s default termination. */
const SETTLE_WITHIN_MS = 1_500;
const SYNTHETIC_API_KEY = 'sk-test-codex-process-limits';

/** What `promise` settled with by the bound; neither field once it is still pending, so a hang fails as a wrong outcome. */
async function settled<T>(promise: T | Promise<T>): Promise<{ readonly value?: T; readonly error?: unknown }> {
  let timer: NodeJS.Timeout | undefined;
  const pending = new Promise<object>((resolve) => { timer = setTimeout(() => resolve({}), SETTLE_WITHIN_MS); });
  const outcome = Promise.resolve(promise).then((value) => ({ value }), (error: unknown) => ({ error }));
  try {
    return await Promise.race([outcome, pending]);
  } finally {
    clearTimeout(timer);
  }
}

function diagnostic(codex: CodexProcessInstance, reasonCode: string) {
  return { reasonCode, exitCode: null, signal: null, stderrBytes: 0, harnessLogs: [join(codex.workingDirectory, '.codex', 'log')] };
}

const silent = (quiet: CodexAppServerPurpose, method?: string) => (purpose: CodexAppServerPurpose): CodexSpawnBehavior => (
  purpose === quiet
    ? { kind: 'answer', skip: (message) => method === undefined || ('method' in message && message.method === method) }
    : { kind: 'answer' }
);

async function afterLateExits(): Promise<void> {
  await new Promise((resolve) => { setTimeout(resolve, 50); });
}

/** The call the request timeout abandoned settles at its process's exit, which reports it once with its method (item 7). */
async function unansweredAtExit(codex: CodexProcessInstance, operation: string) {
  await waitUntil(() => codex.diagnostics.some(({ reasonCode }) => reasonCode === 'codex_call_unanswered_at_exit'), `${operation} to settle at the exit`);
  return { ...diagnostic(codex, 'codex_call_unanswered_at_exit'), operation };
}

test('a readiness probe Codex never answers: readiness times out at the configured start timeout, reported once', async (t) => {
  const codex = await createCodexProcessInstance(t, { spawn: silent('probe'), options: { limits: { processStartTimeoutMs: START_TIMEOUT_MS, requestTimeoutMs: HELD_MS } } });

  const readiness = await settled(codex.instance.checkReadiness());
  await afterLateExits();

  assert.deepEqual([readiness.value?.status, readiness.value?.reason?.code], ['unavailable', 'codex_app_server_handshake_timeout']);
  assert.deepEqual(codex.diagnostics, [diagnostic(codex, 'codex_app_server_start_timeout')]);
  assert.equal(codex.spawned[0]?.scripted?.killed(), true);
});

test('a session Codex never answers thread/start: opening fails at the request timeout after its handshake, reported once', async (t) => {
  const codex = await createCodexProcessInstance(t, {
    spawn: silent('session', 'thread/start'), options: { limits: { processStartTimeoutMs: START_TIMEOUT_MS } },
  });

  const opening = await settled(codex.instance.adapter.createSession(codexSessionInput(codex)));
  await afterLateExits();

  assert.equal((opening.error as { reasonCode?: string } | undefined)?.reasonCode, 'codex_app_server_request_timeout');
  assert.deepEqual(codex.diagnostics, [diagnostic(codex, 'codex_app_server_request_timeout'), await unansweredAtExit(codex, 'thread/start')]);
  assert.deepEqual(codex.spawned.map(({ purpose, scripted }) => [purpose, scripted?.killed()]), [['probe', true], ['session', true]]);
});

test('a login Codex never answers initialize: the login fails at the configured start timeout, reported once', async (t) => {
  const codex = await createCodexProcessInstance(t, {
    spawn: silent('login', 'initialize'), options: { limits: { processStartTimeoutMs: START_TIMEOUT_MS, requestTimeoutMs: HELD_MS } },
  });
  const authentication = codex.instance.adapter.authentication;
  assert.equal(authentication.kind, 'supported');

  const outputs: AgentProviderOutput[] = [];
  await settled((async () => {
    for await (const output of authentication.start({ attemptId: 'login-silent', flow: 'browser' })) outputs.push(output);
  })());
  await afterLateExits();

  const last = outputs.findLast((output) => output.kind === 'authentication');
  assert.deepEqual(last?.kind === 'authentication' ? [last.progress.status, last.progress.error?.code] : [], ['failed', 'codex_login_start_failed']);
  assert.deepEqual(codex.diagnostics, [diagnostic(codex, 'codex_app_server_start_timeout')]);
});

test('a login Codex never answers account/login/start: the login fails at the request timeout after its handshake, reported once', async (t) => {
  const codex = await createCodexProcessInstance(t, {
    spawn: silent('login', 'account/login/start'), options: { limits: { processStartTimeoutMs: START_TIMEOUT_MS } },
  });
  const authentication = codex.instance.adapter.authentication;
  assert.equal(authentication.kind, 'supported');

  const outputs: AgentProviderOutput[] = [];
  await settled((async () => {
    for await (const output of authentication.start({ attemptId: 'login-unanswered', flow: 'device_code' })) outputs.push(output);
  })());
  await afterLateExits();

  const last = outputs.findLast((output) => output.kind === 'authentication');
  assert.deepEqual(last?.kind === 'authentication' ? [last.progress.status, last.progress.error?.code] : [], ['failed', 'codex_login_start_failed']);
  // The transport's own deadline ends this process, and the call settles at its exit while the login still waits.
  assert.deepEqual(codex.diagnostics, [diagnostic(codex, 'codex_app_server_request_timeout')]);
});

test('a quota Codex never answers account/read: the query settles at the request timeout after its handshake, reported once', async (t) => {
  const codex = await createCodexProcessInstance(t, {
    spawn: silent('account_quota', 'account/read'), options: { limits: { processStartTimeoutMs: START_TIMEOUT_MS } },
  });
  const quota = codex.instance.accountQuota as { query: (input: { signal: AbortSignal }) => Promise<unknown> };

  const query = await settled(quota.query({ signal: new AbortController().signal }));
  await afterLateExits();

  assert.ok('value' in query || 'error' in query, 'the query settled');
  assert.deepEqual(codex.diagnostics, [diagnostic(codex, 'codex_app_server_request_timeout'), await unansweredAtExit(codex, 'account/read')]);
});

test("an environment Codex never answers skills/list: the instance's read settles at the request timeout after its handshake, reported once", async (t) => {
  const codex = await createCodexProcessInstance(t, {
    spawn: silent('environment', 'skills/list'), options: { limits: { processStartTimeoutMs: START_TIMEOUT_MS } },
  });
  const environment = codex.instance.environment;
  assert.equal(environment.kind, 'read');
  if (environment.kind !== 'read') return;

  const read = await settled(environment.readEnvironment({
    signal: new AbortController().signal, environmentId: parseAgentEnvironmentId('codex-limits-skills'),
    workingDirectory: codex.workingDirectory, configuration: codexTestConfiguration(),
  }));
  await afterLateExits();

  assert.ok('value' in read || 'error' in read, 'the read settled');
  assert.deepEqual(codex.diagnostics, [diagnostic(codex, 'codex_app_server_request_timeout'), await unansweredAtExit(codex, 'skills/list')]);
});

test('an API-key Codex never confirms its key for an environment read: the read fails at the configured start timeout, reported once', async (t) => {
  const codex = await createCodexProcessInstance(t, {
    configuration: { credentials: { apiKey: SYNTHETIC_API_KEY } },
    spawn: silent('environment', 'account/login/start'), options: { limits: { processStartTimeoutMs: START_TIMEOUT_MS, requestTimeoutMs: HELD_MS } },
  });
  const environment = codex.instance.environment;
  assert.equal(environment.kind, 'read');
  if (environment.kind !== 'read') return;

  const read = await settled(environment.readEnvironment({
    signal: new AbortController().signal, environmentId: parseAgentEnvironmentId('codex-limits-environment'),
    workingDirectory: codex.workingDirectory, configuration: codexTestConfiguration(),
  }));
  await afterLateExits();

  assert.equal((read.error as { reasonCode?: string } | undefined)?.reasonCode, 'codex_app_server_start_timeout');
  assert.deepEqual(codex.diagnostics, [diagnostic(codex, 'codex_app_server_start_timeout')]);
  assert.equal(codex.spawned.find(({ purpose }) => purpose === 'environment')?.scripted?.killed(), true);
});

test('a readiness probe Codex outlives its close: readiness still reports, and the teardown failure is reported once within the configured limits', async (t) => {
  const codex = await createCodexProcessInstance(t, {
    spawn: (purpose) => ({ kind: 'answer', stubborn: purpose === 'probe' }),
    options: { limits: { terminationGracePeriodMs: 20, terminationKillWaitMs: 20 } },
  });

  const readiness = await settled(codex.instance.checkReadiness());

  assert.equal(readiness.value?.status, 'ready');
  assert.deepEqual(codex.diagnostics, [diagnostic(codex, 'codex_app_server_shutdown_timeout')]);
});

test('an invalid request timeout fails each process as an invalid start timeout does, never leaving the opening read unbounded', async (t) => {
  for (const limits of [{ processStartTimeoutMs: 0 }, { requestTimeoutMs: 0 }, { requestTimeoutMs: -5 }, { requestTimeoutMs: 1.5 }]) {
    await t.test(JSON.stringify(limits), async (child) => {
      const codex = await createCodexProcessInstance(child, { spawn: () => ({ kind: 'answer' }), options: { limits } });

      const readiness = await settled(codex.instance.checkReadiness());

      assert.deepEqual([readiness.value?.status, readiness.value?.reason?.code], ['unavailable', 'codex_app_server_startup_failed']);
    });
  }
});
