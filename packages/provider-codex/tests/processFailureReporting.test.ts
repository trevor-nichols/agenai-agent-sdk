// ------------------------------------------------------------------------------------------------
//                processFailureReporting.test.ts - Every Codex process failure reaches onDiagnostic exactly once - Dependencies: processInstance
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { parseAgentEnvironmentId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { CodexAppServerPurpose } from '../src/node/processTransport.js';
import { codexSessionInput } from './support/codexHarness.js';
import { createCodexProcessInstance, type CodexProcessInstance, type CodexSpawnBehavior } from './support/processInstance.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

const MISSING = { env: { PATH: '/nonexistent/codex-bin' } } as const;
const FAST_TEARDOWN = { terminationGracePeriodMs: 20, terminationKillWaitMs: 20 } as const;
const OPERATION_WAIT_MS = 3_000;

/** What `promise` settled with by the bound, or `pending`, so a hang fails as a wrong outcome. */
function settledBy<T>(promise: Promise<T>): Promise<T | 'pending'> {
  let timer: NodeJS.Timeout | undefined;
  const pending = new Promise<'pending'>((resolve) => { timer = setTimeout(() => resolve('pending'), OPERATION_WAIT_MS); });
  return Promise.race([promise, pending]).finally(() => clearTimeout(timer));
}

/** A rejection's code, so outcomes compare exactly whether the provider returned or threw. */
async function outcomeOf(promise: Promise<string>): Promise<string> {
  try {
    return await promise;
  } catch (error) {
    const coded = error as { reasonCode?: string; code?: string; message?: string };
    return `rejected:${coded.reasonCode ?? coded.code ?? coded.message}`;
  }
}

async function loginEnd(outputs: AsyncIterable<AgentProviderOutput>): Promise<string> {
  let last: AgentProviderOutput | undefined;
  for await (const output of outputs) if (output.kind === 'authentication') last = output;
  return last?.kind === 'authentication' ? `${last.progress.status}:${last.progress.error?.code}` : 'no-progress';
}

const operations = {
  readiness: async ({ instance }: CodexProcessInstance) => {
    const readiness = await instance.checkReadiness();
    return `${readiness.status}:${readiness.reason?.code}`;
  },
  account: async ({ instance }: CodexProcessInstance) => (await instance.authenticationState!.read()).status,
  settings: async ({ instance }: CodexProcessInstance) => `fields:${(await instance.configuration!.listConfiguration()).fields.length}`,
  session: async (codex: CodexProcessInstance) => {
    await codex.instance.adapter.createSession(codexSessionInput(codex));
    return 'opened';
  },
  login: async ({ instance }: CodexProcessInstance) => {
    const authentication = instance.adapter.authentication;
    assert.equal(authentication.kind, 'supported');
    return loginEnd(authentication.start({ attemptId: 'login-failure', flow: 'browser' }));
  },
  signOut: async ({ instance }: CodexProcessInstance) => {
    const authentication = instance.adapter.authentication;
    assert.ok(authentication.kind === 'supported' && authentication.signOut);
    return (await authentication.signOut({})).status;
  },
  quota: async ({ instance }: CodexProcessInstance) => {
    assert.equal(instance.accountQuota.kind, 'query_and_observe');
    if (instance.accountQuota.kind !== 'query_and_observe') return 'unsupported';
    return (await instance.accountQuota.query({ signal: new AbortController().signal })).state;
  },
  environment: async ({ instance, workingDirectory }: CodexProcessInstance) => {
    assert.equal(instance.environment.kind, 'read');
    if (instance.environment.kind !== 'read') return 'unsupported';
    const snapshot = await instance.environment.readEnvironment({
      signal: new AbortController().signal, environmentId: parseAgentEnvironmentId('codex-failure-environment'),
      workingDirectory, configuration: codexTestConfiguration(),
    });
    return snapshot.content.kind;
  },
} as const;

type Operation = keyof typeof operations;

interface FailureCase {
  readonly operation: Operation;
  readonly outcome: string;
  /** One per Codex process the operation tried to start. */
  readonly reasonCodes: readonly string[];
  readonly missing?: boolean;
  readonly spawn?: (purpose: CodexAppServerPurpose) => CodexSpawnBehavior;
  readonly limits?: Readonly<Record<string, number>>;
}

const throwing = (failing: CodexAppServerPurpose) => (purpose: CodexAppServerPurpose): CodexSpawnBehavior =>
  purpose === failing ? { kind: 'throw' } : { kind: 'answer' };
const silentProbe = (purpose: CodexAppServerPurpose): CodexSpawnBehavior =>
  purpose === 'probe' ? { kind: 'answer', skip: () => true } : { kind: 'answer' };
const MISSING_CODEX = ['codex_binary_missing'];
const SPAWN_FAILED = ['codex_app_server_spawn_failed'];
const START_TIMEOUT = ['codex_app_server_start_timeout'];

const cases: Readonly<Record<string, FailureCase>> = {
  'readiness finds no Codex': { operation: 'readiness', missing: true, outcome: 'missing_executable:codex_binary_missing', reasonCodes: MISSING_CODEX },
  'the account probe finds no Codex': { operation: 'account', missing: true, outcome: 'unknown', reasonCodes: MISSING_CODEX },
  'the settings probe finds no Codex': { operation: 'settings', missing: true, outcome: 'rejected:codex_binary_missing', reasonCodes: MISSING_CODEX },
  'a session finds no Codex': { operation: 'session', missing: true, outcome: 'rejected:codex_binary_missing', reasonCodes: MISSING_CODEX },
  'a login finds no Codex for its account snapshot or its login process': {
    operation: 'login', missing: true, outcome: 'failed:codex_login_start_failed', reasonCodes: [...MISSING_CODEX, ...MISSING_CODEX],
  },
  'a sign-out finds no Codex': { operation: 'signOut', missing: true, outcome: 'failed', reasonCodes: MISSING_CODEX },
  'a quota read finds no Codex': { operation: 'quota', missing: true, outcome: 'temporarily_unavailable', reasonCodes: MISSING_CODEX },
  'an environment read finds no Codex': { operation: 'environment', missing: true, outcome: 'rejected:codex_binary_missing', reasonCodes: MISSING_CODEX },
  'readiness cannot start Codex': {
    operation: 'readiness', spawn: throwing('probe'), outcome: 'unavailable:codex_app_server_startup_failed', reasonCodes: SPAWN_FAILED,
  },
  'the account probe cannot start Codex': { operation: 'account', spawn: throwing('probe'), outcome: 'unknown', reasonCodes: SPAWN_FAILED },
  'a session cannot start Codex': {
    operation: 'session', spawn: throwing('session'), outcome: 'rejected:codex_app_server_spawn_failed', reasonCodes: SPAWN_FAILED,
  },
  'a login cannot start Codex': {
    operation: 'login', spawn: throwing('login'), outcome: 'failed:codex_login_start_failed', reasonCodes: SPAWN_FAILED,
  },
  'a sign-out cannot start Codex': { operation: 'signOut', spawn: throwing('login'), outcome: 'failed', reasonCodes: SPAWN_FAILED },
  'a quota read cannot start Codex': {
    operation: 'quota', spawn: throwing('account_quota'), outcome: 'temporarily_unavailable', reasonCodes: SPAWN_FAILED,
  },
  'an environment read cannot start Codex': {
    operation: 'environment', spawn: throwing('environment'), outcome: 'rejected:codex_app_server_spawn_failed', reasonCodes: SPAWN_FAILED,
  },
  'the account probe gets no answer': {
    operation: 'account', spawn: silentProbe, limits: { processStartTimeoutMs: 100 }, outcome: 'unknown', reasonCodes: START_TIMEOUT,
  },
  'the settings probe gets no answer': {
    operation: 'settings', spawn: silentProbe, limits: { processStartTimeoutMs: 100 },
    outcome: 'rejected:codex_app_server_start_timeout', reasonCodes: START_TIMEOUT,
  },
};

for (const [name, failure] of Object.entries(cases)) {
  test(`${name}: onDiagnostic receives each failure exactly once, without content`, async (t) => {
    const codex = await createCodexProcessInstance(t, {
      ...(failure.missing ? { configuration: MISSING, discover: true } : {}),
      ...(failure.spawn === undefined ? {} : { spawn: failure.spawn }),
      ...(failure.limits === undefined ? {} : { options: { limits: failure.limits } }),
    });

    assert.equal(await settledBy(outcomeOf(operations[failure.operation](codex))), failure.outcome);
    await new Promise((resolve) => { setTimeout(resolve, 50); });

    assert.deepEqual(codex.diagnostics, failure.reasonCodes.map((reasonCode) => ({
      reasonCode, exitCode: null, signal: null, stderrBytes: 0, harnessLogs: [join(codex.workingDirectory, '.codex', 'log')],
    })));
  });
}

test('a session Codex that outlives its close is reported once, however often the close is retried', async (t) => {
  const codex = await createCodexProcessInstance(t, {
    spawn: (purpose) => ({ kind: 'answer', stubborn: purpose === 'session' }),
    options: { limits: FAST_TEARDOWN },
  });
  const session = await codex.instance.adapter.createSession(codexSessionInput(codex));

  const close = () => settledBy(outcomeOf(Promise.resolve(session.close({ reason: 'other' })).then(() => 'closed')));
  const closes = [await close(), await close()];

  assert.deepEqual(closes, ['rejected:codex_app_server_shutdown_timeout', 'rejected:codex_app_server_shutdown_timeout']);
  assert.deepEqual(codex.diagnostics, [{
    reasonCode: 'codex_app_server_shutdown_timeout', exitCode: null, signal: null, stderrBytes: 0,
    harnessLogs: [join(codex.workingDirectory, '.codex', 'log')],
  }]);
});
