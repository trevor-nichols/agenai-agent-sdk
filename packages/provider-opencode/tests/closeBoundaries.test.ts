// ------------------------------------------------------------------------------------------------
//                closeBoundaries.test.ts - Nothing but close's restore is sent once close begins, and close restores across a restart (item 7, review 34 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentCleanupOutcome, AgentProviderSession } from '@agen-ai/agent-runtime';

import { createOpenCodeHarness, openCodeSelectedConfiguration, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn,
  until } from './support/harness.js';

type Requests = readonly Readonly<Record<string, any>>[];
const posts = (requests: Requests, suffix: string) => requests.filter((entry) => entry.kind === 'request' && entry.method === 'POST'
  && String(entry.path).endsWith(suffix));
const launches = (requests: Requests) => requests.filter((entry) => entry.kind === 'launch').length;
const limits = { requestTimeoutMs: 10_000, serverStartTimeoutMs: 10_000 };

test('close asked as a compaction starts executing: OpenCode is never asked to compact', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: [[]] }, { options: { limits } });
  try {
    const session = await harness.createSession();
    assert.ok(session.operations.kind === 'supported');
    let closing: Promise<AgentCleanupOutcome | void> | undefined;
    const invoked = Promise.resolve(session.operations.invokeOperation({ observationTurnId: parseAgentTurnId('compact-after-close'),
      invocation: { invocationId: parseAgentOperationInvocationId('compact-after-close'), operationId: parseAgentOperationId('compact-session'),
        expectedRevision: 1, values: [] },
      onProviderExecutionStarted: () => { closing = Promise.resolve(session.close({ reason: 'idle' })); } })).catch((error: Error) => error);
    await invoked;
    await closing;
    assert.deepEqual(posts(harness.requests(), '/compact'), []);
  } finally {
    await harness.dispose();
  }
});

const child = 'ses_closing_subagent01';
const SUBAGENT = openCodeSyntheticTurn([
  { event: { type: 'session.created', data: { sessionID: child, parentID: OPENCODE_TEST_SESSION, title: 'Count slowly' } } },
  { event: { type: 'session.execution.started', data: { sessionID: child } } },
  { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID: child } } },
]);

test('close asked as a subagent\'s steer starts executing: the steer is never sent', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: [SUBAGENT], steered: true }, { options: { limits } });
  try {
    const session: AgentProviderSession = await harness.createSession();
    const collaboration = session.collaboration;
    assert.ok(collaboration.kind === 'supported');
    let closing: Promise<AgentCleanupOutcome | void> | undefined;
    let steered: Promise<unknown> | undefined;
    try {
      for await (const output of session.startTurn(openCodeTurn('Delegate')).outputs) {
        if (output.kind !== 'event' || output.event.type !== 'collaboration.updated' || steered) continue;
        if (output.event.payload.node.status !== 'running') continue;
        steered = Promise.resolve(collaboration.controlCollaboration({ control: { action: 'steer', collaborationId: output.event.payload.node.collaborationId,
          parts: [{ type: 'text', text: 'Count faster' }] }, onProviderExecutionStarted: () => { closing = Promise.resolve(session.close({ reason: 'idle' })); } }))
          .catch((error: Error) => error);
      }
    } catch { /* the turn close ended */ }
    assert.ok(steered, 'the subagent ran');
    await steered;
    await closing;
    assert.deepEqual(posts(harness.requests(), `/api/session/${child}/prompt`), []);
  } finally {
    await harness.dispose();
  }
});

const found = { agent: 'build', model: { providerID: 'openai', id: 'gpt-6.1-sol', variant: 'default' } };
const sessions = { [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, ...found } };
const terra = openCodeSelectedConfiguration([{ key: 'model', optionId: 'openai/gpt-6.1-terra' }]);
const modelWrites = (requests: Requests) => posts(requests, '/model').map((entry) => entry.body.model.id);

/** A spawned OpenCode that keeps its sessions, exits once idle after a turn the member's model ran in, and is seen exiting. */
async function exitedAfterTurn(scenario: Readonly<Record<string, unknown>> = {}) {
  const diagnostics: string[] = [];
  const harness = await createOpenCodeHarness({ sessions, events: [openCodeSyntheticTurn([], 'msg_restart_close')], persistReplay: true,
    exitWhenIdleMs: 50, ...scenario } as never, { options: { limits, onDiagnostic: (diagnostic) => diagnostics.push(diagnostic.reasonCode) } });
  const session = await harness.resumeSession(terra);
  assert.equal((await runOpenCodeTurn(session, openCodeTurn('Work', '1'))).at(-1)?.type, 'turn.completed');
  await until(() => diagnostics.includes('opencode_process_exited'), 'the exit');
  return { harness, session, diagnostics };
}

test('close after a spawned OpenCode exited waits for its replacement, which keeps the session, and puts the found model back '
  + 'through it', { timeout: 30_000 }, async () => {
  const { harness, session, diagnostics } = await exitedAfterTurn();
  try {
    await session.close({ reason: 'idle' });
    assert.deepEqual({ writes: modelWrites(harness.requests()), launches: launches(harness.requests()),
      notRestored: diagnostics.includes('opencode_settings_not_restored') }, { writes: ['gpt-6.1-terra', 'gpt-6.1-sol'], launches: 2, notRestored: false });
  } finally {
    await harness.dispose();
  }
});

test('close whose replacement cannot start reports the setting not restored', { timeout: 30_000 }, async () => {
  const { harness, session, diagnostics } = await exitedAfterTurn({ failStartupAfter: 1 });
  try {
    // Close may return at its deadline with its cleanup owed; the restore's outcome is reported whenever known.
    await Promise.resolve(session.close({ reason: 'idle' })).catch(() => undefined);
    await until(() => diagnostics.includes('opencode_settings_not_restored'), 'the restore reported not restored');
    assert.deepEqual(modelWrites(harness.requests()), ['gpt-6.1-terra']);
  } finally {
    await harness.dispose();
  }
});

test('close asked while a turn starts the replacement of an exited OpenCode stops the turn yet waits for a replacement, and puts '
  + 'the found model back through it', { timeout: 30_000 }, async () => {
  const { harness, session, diagnostics } = await exitedAfterTurn();
  try {
    const next = runOpenCodeTurn(session, openCodeTurn('Work again', '2')).catch(() => undefined);
    await until(() => launches(harness.requests()) === 2, 'the replacement launched');
    await session.close({ reason: 'idle' });
    await next;
    assert.deepEqual({ writes: modelWrites(harness.requests()), prompts: posts(harness.requests(), '/prompt').length,
      notRestored: diagnostics.includes('opencode_settings_not_restored') }, { writes: ['gpt-6.1-terra', 'gpt-6.1-sol'], prompts: 1, notRestored: false });
  } finally {
    await harness.dispose();
  }
});
