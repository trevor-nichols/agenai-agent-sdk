// ------------------------------------------------------------------------------------------------
//                adapterBranching.test.ts - Codex branches through an exact source turn via the public driver - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import {
  parseAgentProviderConversationId,
  parseAgentProviderHistoryAnchor,
  parseAgentSessionId,
  parseAgentTurnId,
} from '@agen-ai/agent-protocol';

import type { CodexAppServerOutboundMessage, CodexJsonValue } from '../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION, createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { readProviderOutputs } from './support/providerExecutionReader.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

const sent = (codex: ScriptedCodexProcess, method: string) =>
  codex.sentMessages.find((message) => 'method' in message && message.method === method);

/** Codex answers the session's configuration reads and the settings a close returns to the thread. */
function answerConfigRead(message: CodexAppServerOutboundMessage, codex: ScriptedCodexProcess): void {
  if ('method' in message && 'id' in message && message.method === 'config/read' && message.id !== 'agenai-codex-2') {
    codex.push({ id: message.id, result: CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead as unknown as CodexJsonValue });
  } else if ('method' in message && 'id' in message && message.method === 'configRequirements/read') {
    codex.push({ id: message.id, result: { requirements: null } });
  } else if ('method' in message && 'id' in message && message.method === 'thread/settings/update') {
    codex.push({ id: message.id, result: {} });
  }
}

test('Codex branches through an exact source turn and rematerializes only its child binding', { timeout: 10_000 }, async (t) => {
  const source = {
    id: 'thread-source',
    sessionId: 'native-session-1',
    forkedFromId: null,
    turns: [{ id: 'turn-1', status: 'completed' }, { id: 'turn-2', status: 'completed' }],
  } as const;
  const child = { id: 'thread-child', sessionId: 'thread-child', forkedFromId: 'thread-source', turns: source.turns } as const;
  const branching = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: {} },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: source } },
    { id: 'agenai-codex-5', result: { thread: child } },
    { id: 'agenai-codex-6', result: { thread: source } },
    { id: 'agenai-codex-7', result: { thread: child } },
  ], answerConfigRead);
  const resumed = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: {} },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: 'thread-child' } } },
    { id: 'agenai-codex-5', result: { turn: { id: 'turn-child-next' } } },
    { method: 'turn/started', params: { threadId: 'thread-child', turn: { id: 'turn-child-next' } } },
    { method: 'turn/completed', params: { threadId: 'thread-child', turn: { id: 'turn-child-next', status: 'completed' } } },
  ], answerConfigRead);
  const harness = await createCodexTestInstance({
    processes: [branching, resumed], options: { now: () => new Date('2026-07-05T17:20:00.000Z') },
  });
  t.after(() => harness.dispose());
  const { adapter } = harness;
  assert.equal(adapter.branching.kind, 'through_turn');
  if (adapter.branching.kind !== 'through_turn') return;
  let bindingObservations = 0;
  const session = await adapter.branching.branchSession({
    ...codexSessionInput(harness, {
      sessionId: 'codex-session-102',
      configuration: codexTestConfiguration('codex-configuration-native', {
        approval_policy: 'never',
        approvals_reviewer: 'auto_review',
        sandbox_mode: 'danger-full-access',
      }),
    }),
    onBindingCreated: () => { bindingObservations += 1; },
    source: {
      sessionId: parseAgentSessionId('codex-session-101'),
      binding: { conversationId: parseAgentProviderConversationId('thread-source') },
      throughTurn: { turnId: parseAgentTurnId('codex-turn-202'), historyAnchor: parseAgentProviderHistoryAnchor('turn-2') },
    },
  });

  assert.equal(bindingObservations, 1);
  assert.equal(session.binding.conversationId, 'thread-child');
  assert.deepEqual(
    branching.sentMessages.flatMap((message) => 'method' in message && 'id' in message ? [message.method] : []),
    ['initialize', 'config/read', 'configRequirements/read', 'thread/read', 'thread/fork', 'thread/read', 'thread/read'],
  );
  const fork = sent(branching, 'thread/fork');
  assert.ok(fork && 'params' in fork);
  assert.deepEqual(fork.params, {
    threadId: 'thread-source',
    lastTurnId: 'turn-2',
    cwd: harness.workingDirectory,
    approvalPolicy: 'never',
    approvalsReviewer: 'auto_review',
    sandbox: 'danger-full-access',
  });
  assert.equal(session.configuration.kind, 'selectable');
  if (session.configuration.kind !== 'selectable') return;
  await session.configuration.applyConfigurationSelection({ selection: {
    key: 'approval_policy', expectedCatalogRevision: 1, expectedFieldRevision: 1,
    value: { fieldKind: 'single_select', optionId: 'on-request' },
  } });
  // A sandbox mode travels only on an opening, so the next turn rematerializes the child to carry it.
  await session.configuration.applyConfigurationSelection({ selection: {
    key: 'sandbox_mode', expectedCatalogRevision: 1, expectedFieldRevision: 1,
    value: { fieldKind: 'single_select', optionId: 'read-only' },
  } });
  assert.equal(branching.killed(), false);
  const outputs = await Array.fromAsync(readProviderOutputs(session.startTurn({
    turnId: parseAgentTurnId('codex-turn-203'), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }],
  }).outputs));
  assert.deepEqual(outputs.flatMap((output) => output.kind === 'event' ? [output.event.type] : []),
    ['turn.started', 'usage.observed', 'turn.completed']);
  assert.equal(branching.killed(), true);
  const resume = sent(resumed, 'thread/resume');
  assert.ok(resume && 'params' in resume);
  assert.equal(resume.params?.threadId, 'thread-child');
  assert.deepEqual([resume.params?.sandbox, resume.params?.approvalPolicy], ['read-only', 'on-request']);
  const resumedTurn = sent(resumed, 'turn/start');
  assert.ok(resumedTurn && 'params' in resumedTurn);
  assert.equal(resumedTurn.params?.approvalPolicy, 'on-request');
  assert.equal(sent(resumed, 'thread/fork'), undefined);
  assert.equal(session.binding.conversationId, 'thread-child');
  assert.equal(bindingObservations, 1);
  await session.close({ reason: 'other' });
  // The fork created the thread with the settings it sent; only the approval policy the change moved returns.
  assert.equal(sent(branching, 'thread/settings/update'), undefined);
  const returned = sent(resumed, 'thread/settings/update');
  assert.ok(returned && 'params' in returned);
  assert.deepEqual(returned.params, { threadId: 'thread-child', approvalPolicy: 'never' });
});

/** Branches `thread-source` through `turn-2`, whose history Codex reports with `statuses`. */
async function branchThrough(t: TestContext, statuses: readonly [string, string]) {
  const turns = [{ id: 'turn-1', status: statuses[0] }, { id: 'turn-2', status: statuses[1] }];
  const source = { id: 'thread-source', sessionId: 'native-session-1', forkedFromId: null, turns };
  const child = { id: 'thread-child', sessionId: 'thread-child', forkedFromId: 'thread-source', turns };
  const branching = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: { userAgent: 'codex_cli_rs/0.167.2' } },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: source } },
    { id: 'agenai-codex-5', result: { thread: child } },
    { id: 'agenai-codex-6', result: { thread: source } },
    { id: 'agenai-codex-7', result: { thread: child } },
  ]);
  const harness = await createCodexTestInstance({ processes: [branching] });
  t.after(() => harness.dispose());
  if (harness.adapter.branching.kind !== 'through_turn') throw new Error('Codex branches through a turn.');
  return harness.adapter.branching.branchSession({
    ...codexSessionInput(harness, { sessionId: 'codex-session-104' }),
    onBindingCreated: () => undefined,
    source: {
      sessionId: parseAgentSessionId('codex-session-103'),
      binding: { conversationId: parseAgentProviderConversationId('thread-source') },
      throughTurn: { turnId: parseAgentTurnId('codex-turn-204'), historyAnchor: parseAgentProviderHistoryAnchor('turn-2') },
    },
  });
}

test('a turn status a newer Codex added never blocks branching through a completed turn, and never counts as completed', async (t) => {
  await t.test('on an earlier turn', async (child) => {
    const session = await branchThrough(child, ['paused', 'completed']);
    assert.equal(session.binding.conversationId, 'thread-child');
    await session.close({ reason: 'other' });
  });
  await t.test('on the turn branched through', async (child) => {
    await assert.rejects(branchThrough(child, ['completed', 'paused']), /history anchor is not a completed turn/u);
  });
});
