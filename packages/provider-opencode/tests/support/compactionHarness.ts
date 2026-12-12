// ------------------------------------------------------------------------------------------------
//                compactionHarness.ts - Spawn OpenCode with an ingress bound and observe the driver's closing outputs
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type AgentProviderDriver, type AgentProviderOutput, type AgentProviderSession } from '@agen-ai/agent-runtime';

import { OPENCODE_PROVIDER_KEY } from '../../src/index.js';
import type { OpenCodeIngressLimits } from '../../src/node/ingressQueue.js';
import { writeScriptedOpenCodeExecutable, type OpenCodeRecordedEvent, type OpenCodeScriptedScenario } from '../../src/testing/index.js';
import { OPENCODE_TEST_INSTANCE, OPENCODE_TEST_KEY, OPENCODE_TEST_SESSION, OPENCODE_TEST_SESSION_ID, openCodeSelectedConfiguration } from './harness.js';
import { openCodeTestDriver } from './openCodeDriver.js';

/** Close fences the registry callback before the driver publishes the closed item. Record at that boundary as well. */
function observeDriverOutputs(driver: AgentProviderDriver, onOutput: (output: AgentProviderOutput) => void): AgentProviderDriver {
  return { ...driver, async materialize(definition) {
    const instance = await driver.materialize(definition);
    return { ...instance, adapter: { ...instance.adapter, async createSession(input) {
      const session = await instance.adapter.createSession(input);
      const { operations } = session;
      if (operations.kind !== 'supported') return session;
      return { ...session, operations: { ...operations, invokeOperation(operation) {
        return operations.invokeOperation({ ...operation, onOutput(output) {
          onOutput(output);
          return operation.onOutput?.(output);
        } });
      } } };
    } } };
  } };
}

export async function createCompactionHarness(scenario: OpenCodeScriptedScenario, input: {
  readonly limits?: OpenCodeIngressLimits;
  readonly fetch?: typeof fetch;
  readonly onDriverOutput: (output: AgentProviderOutput) => void;
}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-compaction-')));
  const workspace = join(root, 'workspace');
  const home = join(root, 'home');
  try {
    mkdirSync(workspace, { mode: 0o700 });
    mkdirSync(home, { mode: 0o700 });
    const scripted = writeScriptedOpenCodeExecutable({ directory: join(root, 'bin'), scenario });
    const driver = openCodeTestDriver({ ...(input.fetch ? { fetch: input.fetch } : {}), limits: { serverStartTimeoutMs: 10_000 } }, input.limits);
    const registry = await createAgentProviderRegistry({ drivers: [observeDriverOutputs(driver, input.onDriverOutput)], definitions: [{
      providerKey: OPENCODE_PROVIDER_KEY, instanceId: OPENCODE_TEST_INSTANCE, driverConfiguration: {
        binaryPath: scripted.binaryPath, env: { HOME: home, XDG_CONFIG_HOME: join(home, '.config'), PATH: process.env.PATH ?? '/usr/bin:/bin' },
        credentials: { providerEnv: { OPENAI_API_KEY: OPENCODE_TEST_KEY } },
      },
    }] });
    const instance = registry.requireInstance(OPENCODE_TEST_INSTANCE);
    return {
      createSession: () => instance.adapter.createSession({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: workspace,
        configuration: openCodeSelectedConfiguration(), onBindingCreated: () => undefined }),
      async dispose() {
        try { await registry.dispose(); } finally { rmSync(root, { recursive: true, force: true }); }
      },
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

export const ROOT = OPENCODE_TEST_SESSION;
export const CHILD = 'ses_compaction_backpressure_child';
const INPUT = 'msg_compaction_backpressure';
export const CRASH = 'evt_compaction_process_crash';
const invocation = { invocationId: parseAgentOperationInvocationId('compact-pressure'), operationId: parseAgentOperationId('compact-session'),
  expectedRevision: 1, values: [] };
export const accepted = { invocationId: invocation.invocationId, status: 'accepted' };
export const completed = { invocationId: invocation.invocationId, status: 'completed', outputText: 'OpenCode compacted the conversation.' };
export const failed = { invocationId: invocation.invocationId, status: 'failed', error: {
  category: 'provider', code: 'opencode_compaction_failed', message: 'OpenCode could not compact the conversation.',
  recovery: { kind: 'none' }, context: { component: 'provider-opencode', operation: 'opencode.compaction' },
} };
export const rejected = { name: 'AgentProviderDelegatedOperationError', operation: 'invoke_operation' };

export function invoke(session: AgentProviderSession, onOutput: (output: AgentProviderOutput) => void | Promise<void>, signal?: AbortSignal) {
  if (session.operations.kind !== 'supported') assert.fail('OpenCode offers compact-session');
  return Promise.resolve(session.operations.invokeOperation({ invocation, onOutput, observationTurnId: parseAgentTurnId('compact-observation'),
    ...(signal ? { signal } : {}) }));
}

export function lifecycle(outputs: readonly AgentProviderOutput[]) {
  return outputs.flatMap((output) => output.kind === 'event' && (output.event.type === 'item.started' || output.event.type === 'item.completed')
    ? [output.event] : []);
}

export function assertLifecycle(items: ReturnType<typeof lifecycle>, status: 'completed' | 'failed' | 'canceled') {
  assert.deepEqual(items.map(({ type, payload }) => [type, payload.itemKind, payload.status,
    payload.itemKind === 'context_compaction' && payload.details?.trigger]), [
    ['item.started', 'context_compaction', 'in_progress', 'manual'], ['item.completed', 'context_compaction', status, 'manual'],
  ]);
  assert.equal(items[0]!.payload.itemId, items[1]!.payload.itemId);
}

const native = (type: string, data: Readonly<Record<string, unknown>> = {}): OpenCodeRecordedEvent => ({ event: { type, data } });
export const rootEvent = (type: string, data: Readonly<Record<string, unknown>> = {}) => native(type, { ...data, sessionID: ROOT });
export const start = [
  { ...rootEvent('session.inbox.enqueued', { inboxID: INPUT, item: { type: 'compaction' } }), gate: 'compact' },
  rootEvent('session.execution.started'), rootEvent('session.inbox.delivered', { inboxID: INPUT }),
  rootEvent('session.compaction.started', { reason: 'manual', inputID: INPUT }),
];
export const compactionEnd = rootEvent('session.compaction.ended', { reason: 'manual' });
export const executionSuccess = rootEvent('session.execution.succeeded');
export const executionFailure = rootEvent('session.execution.failed', { error: { type: 'provider' } });

/** Child text OpenCode writes while the parent compacts. It belongs to the reader of the next turn. */
export function childTraffic(values: readonly string[]) {
  const part = { sessionID: CHILD, assistantMessageID: 'msg_child_compaction_pressure', ordinal: 0 };
  return [native('session.created', { sessionID: CHILD, parentID: ROOT, title: 'Background child' }),
    native('session.execution.started', { sessionID: CHILD }), native('session.text.started', part),
    ...values.map((value) => native('session.text.delta', { ...part, delta: value })),
    native('session.text.ended', { ...part, text: values.join('') }), native('session.execution.succeeded', { sessionID: CHILD })];
}
