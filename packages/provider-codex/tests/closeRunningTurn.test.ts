// ------------------------------------------------------------------------------------------------
//                closeRunningTurn.test.ts - A close, or a selection, while a turn runs after its prompt - Dependencies: fixesProbedInstance, testing
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';

import type { CodexJsonObject } from '../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION, createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput } from './support/codexHarness.js';
import { applySelection } from './support/effectiveConfigurationInstance.js';
import { materializeProbedCodexInstance } from './support/fixesProbedInstance.js';
import { settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { codexTestConfiguration } from './support/testConfiguration.js';
import { DEFAULT_PRESET, PLAN_PRESET } from './support/turnPlanCodex.js';

const THREAD = 'thread-running-close';
const TURN = { id: 'turn-running', items: [], status: 'inProgress' };

interface RunningTurn {
  /** When Codex ends the turn after its interrupt; never, for `null`. */
  readonly endAfterMs: number | null;
  /** Acts on the session while the turn runs, before the close. */
  readonly during?: (session: AgentProviderSession) => Promise<unknown>;
  /** Codex answers `turn/start` only once the close has begun. */
  readonly startAfterClose?: boolean;
  /** Codex answers an interrupt only once the turn aborts, which with `endAfterMs: null` it never does. */
  readonly interruptUnanswered?: boolean;
  readonly interactionMode?: 'default' | 'plan';
}

/**
 * A Codex whose turn runs until its interrupt. `events` lists, in order, each request the provider sent and Codex's
 * `turn/completed`.
 */
async function runningTurnSession(t: TestContext, { endAfterMs, during, startAfterClose = false, interruptUnanswered = false,
  interactionMode = 'default' }: RunningTurn) {
  const events: string[] = [];
  const updates: CodexJsonObject[] = [];
  const starts: CodexJsonObject[] = [];
  let startLater: (() => void) | undefined;
  const diagnostics: ProviderDiagnostic[] = [];
  const harness = await materializeProbedCodexInstance({
    session: () => createScriptedCodexProcess([], (message, codex) => {
      if (!('method' in message) || !('id' in message)) return;
      const { id, method } = message;
      events.push(method);
      if (method === 'thread/start' || method === 'thread/resume') {
        codex.push({ id, result: { thread: { id: THREAD }, approvalPolicy: 'on-request', approvalsReviewer: 'user', model: 'gpt-6.1-sol',
          reasoningEffort: 'medium', sandbox: { type: 'readOnly' }, activePermissionProfile: { id: ':read-only', extends: null } } });
      } else if (method === 'config/read') {
        codex.push({ id, result: { config: CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead.config as CodexJsonObject, origins: {} } });
      } else if (method === 'collaborationMode/list') {
        codex.push({ id, result: { data: [PLAN_PRESET, DEFAULT_PRESET] } });
      } else if (method === 'turn/start') {
        starts.push((message.params ?? {}) as CodexJsonObject);
        const start = () => {
          codex.push({ id, result: { turn: TURN } });
          codex.push({ method: 'turn/started', params: { threadId: THREAD, turn: TURN } });
        };
        if (startAfterClose) startLater = start;
        else start();
      } else if (method === 'turn/interrupt') {
        if (!interruptUnanswered) codex.push({ id, result: {} });
        if (endAfterMs !== null) {
          setTimeout(() => {
            events.push('turn/completed');
            codex.push({ method: 'turn/completed', params: { threadId: THREAD, turn: { ...TURN, status: 'interrupted' } } });
          }, endAfterMs);
        }
      } else if (method === 'thread/settings/update') {
        const { threadId, ...sent } = (message.params ?? {}) as CodexJsonObject;
        assert.equal(threadId, THREAD);
        updates.push(sent);
        codex.push({ id, result: {} });
      } else codex.push({ id, result: { userAgent: 'codex_cli_rs/0.167.2' } });
    }),
    options: { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic), limits: { requestTimeoutMs: 1_000 } },
  });
  t.after(() => harness.dispose());
  const { sessionId, workingDirectory } = codexSessionInput(harness);
  const session = await harness.adapter.createSession({
    sessionId, workingDirectory, configuration: codexTestConfiguration('running-close', { approval_policy: 'codex-default' }), onBindingCreated() {},
  });
  // A member's choice the running turn carries, which the close returns to the found `on-request`.
  await applySelection(session, 'approval_policy', 'never');
  const turnId = parseAgentTurnId('codex-running-close');
  const outputs = session.startTurn({ turnId, interactionMode, parts: [{ type: 'text', text: 'Keep going.' }] }).outputs;
  const reader = outputs[Symbol.asyncIterator]();
  if (startAfterClose) {
    // The turn runs as its outputs are read; the close begins while Codex still holds its turn/start.
    const reading = (async () => { for (let next = await reader.next(); !next.done; next = await reader.next()); })().catch(() => undefined);
    await waitUntil(() => startLater !== undefined, 'Codex to receive turn/start');
    const closing = session.close({ reason: 'other' });
    setTimeout(() => startLater!(), 20);
    await settleWithin(closing, 'the session to close');
    await reading;
    return { events: events.filter((method) => ['turn/start', 'turn/interrupt', 'turn/completed', 'thread/settings/update'].includes(method)),
      reasons: diagnostics.map(({ reasonCode }) => reasonCode), updates, starts, acted: undefined };
  }
  for (;;) {
    const step = await settleWithin(reader.next(), 'the turn to start');
    if (step.done || (step.value as { event?: { type?: string } }).event?.type === 'turn.started') break;
  }
  const acted = during ? await during(session).then(() => 'completed', (error: unknown) => String(error)) : undefined;
  if (interruptUnanswered && session.interruption.kind === 'supported') {
    // A member's stop with no signal, which Codex holds; the close joins that interrupt and keeps its own limit.
    void Promise.resolve(session.interruption.interruptTurn({ turnId, reason: 'other' })).catch(() => undefined);
    await waitUntil(() => events.includes('turn/interrupt'), 'the member\'s interrupt to reach Codex');
  }
  await settleWithin(session.close({ reason: 'other' }), 'the session to close', 3_000);
  return { events: events.filter((method) => ['turn/start', 'turn/interrupt', 'turn/completed', 'thread/settings/update'].includes(method)),
    reasons: diagnostics.map(({ reasonCode }) => reasonCode), updates, starts, acted };
}

test('a close with a turn running interrupts it, and restores the settings only once Codex ended the turn', async (t) => {
  const { events } = await runningTurnSession(t, { endAfterMs: 20 });

  assert.deepEqual(events, ['turn/start', 'turn/interrupt', 'turn/completed', 'thread/settings/update']);
});

test('a close whose running turn Codex never ends sends no restore under it, and says the settings stayed', async (t) => {
  const { events, reasons } = await runningTurnSession(t, { endAfterMs: null });

  assert.deepEqual({ events, notRestored: reasons.includes('codex_settings_not_restored') }, { events: ['turn/start', 'turn/interrupt'], notRestored: true });
});

test('a selection while the turn runs is refused, and the close returns only what the turn carried', async (t) => {
  const { events, updates, acted } = await runningTurnSession(t, { endAfterMs: 20, during: (session) => applySelection(session, 'approval_policy', 'untrusted') });

  assert.deepEqual({ acted, events, updates }, {
    acted: 'Error: Codex configuration cannot change while a turn is active or waiting.',
    events: ['turn/start', 'turn/interrupt', 'turn/completed', 'thread/settings/update'], updates: [{ approvalPolicy: 'on-request' }],
  });
});

test('a close while the turn/start carrying a choice awaits Codex waits for that turn, interrupts it and only then restores', async (t) => {
  const { events, updates } = await runningTurnSession(t, { endAfterMs: 20, startAfterClose: true });

  assert.deepEqual({ events, updates }, {
    events: ['turn/start', 'turn/interrupt', 'turn/completed', 'thread/settings/update'], updates: [{ approvalPolicy: 'on-request' }],
  });
});

test('a close after a member\'s stop with no signal, which Codex holds, joins that interrupt within the close\'s own limit', async (t) => {
  const { events, reasons } = await runningTurnSession(t, { endAfterMs: null, interruptUnanswered: true });

  assert.deepEqual({ events, notRestored: reasons.includes('codex_settings_not_restored') }, { events: ['turn/start', 'turn/interrupt'], notRestored: true });
});

test('a close with a plan turn running interrupts it and, once Codex ended the turn, returns its mode and choices to the found ones', async (t) => {
  const { events, updates, starts } = await runningTurnSession(t, { endAfterMs: 20, interactionMode: 'plan' });

  assert.deepEqual({ events, mode: (starts[0]?.collaborationMode as CodexJsonObject | undefined)?.mode, updates }, {
    events: ['turn/start', 'turn/interrupt', 'turn/completed', 'thread/settings/update'], mode: 'plan', updates: [{
      approvalPolicy: 'on-request',
      collaborationMode: { mode: 'default', settings: { model: 'gpt-6.1-sol', reasoning_effort: 'medium', developer_instructions: null } },
    }],
  });
});
