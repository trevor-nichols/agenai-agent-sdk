// ------------------------------------------------------------------------------------------------
//                mapperAdditiveFields.test.ts - Fields and statuses a newer Codex adds never change what a session does - Dependencies: mapperAdditiveCodex, fixesProbedInstance
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage, CodexJsonObject } from '../src/node/protocol.js';
import { createCodexScriptResponder, createScriptedCodexProcess, type CodexRecordedTurn } from '../src/testing/index.js';
import { codexSessionInput } from './support/codexHarness.js';
import { createProbedCodexInstance } from './support/fixesProbedInstance.js';
import { newerCodexMessages, runCodexSession, type CodexSessionOutcome } from './support/mapperAdditiveCodex.js';
import { readEventsUntil, readOutputsEnd } from './support/providerExecutionReader.js';

const asCodexSent = (message: CodexAppServerInboundMessage) => [message];
const eventTypes = (outcome: CodexSessionOutcome) => outcome.events.map((event) => event.type);
const stable = (outcome: CodexSessionOutcome) => ({ ...outcome, calls: outcome.calls.map((calls) => calls.join(' ')).sort() });

test('fields and notification kinds a newer Codex adds leave logins, skill roots, turns, approvals, steering, retries and compaction unchanged', async () => {
  const current = await runCodexSession(asCodexSent);
  assert.deepEqual(eventTypes(current), [
    'turn.started', 'item.started', 'content.delta', 'item.completed', 'runtime.retrying', 'item.started',
    // Codex records the steered input in the running turn as a user message item.
    'artifact.referenced', 'request.opened', 'turn.state_changed', 'item.completed', 'item.started', 'item.completed', 'turn.completed',
    'item.started', 'item.completed',
  ]);
  assert.equal(current.events.find((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
  assert.deepEqual(current.steering, { status: 'delivered' });
  assert.deepEqual(current.receipt, { status: 'delivered' });
  assert.deepEqual(current.compaction, { invocationId: 'codex-additive-compaction', status: 'completed' });
  assert.deepEqual(current.replies, [{ id: 'approval-1', result: { decision: 'accept' } }]);
  const session = current.calls.find((calls) => calls.includes('thread/start'));
  assert.deepEqual(session?.filter((method) => ['account/login/start', 'skills/extraRoots/set', 'turn/steer', 'thread/compact/start'].includes(method)),
    ['account/login/start', 'skills/extraRoots/set', 'turn/steer', 'thread/compact/start']);

  const newer = runCodexSession(newerCodexMessages);
  await assert.doesNotReject(newer, "a newer Codex's additions are tolerated, so its session completes");
  assert.deepEqual(stable(await newer), stable(current));
});

// ------------------------------------------------------------------------------------------------
//                Statuses A Newer Codex Adds
// ------------------------------------------------------------------------------------------------

const THREAD = 'thread-status';
const TURN = 'turn-status';
const note = (method: string, params: CodexJsonObject) =>
  ({ method, params: { threadId: THREAD, turnId: TURN, ...params } }) as CodexAppServerInboundMessage;
const command = (status: string) =>
  ({ type: 'commandExecution', id: 'command-1', command: 'pnpm test', cwd: '/workspace', status, commandActions: [] });

const statusTurn = (itemStatus: string, turnStatus: string): CodexRecordedTurn => ({
  threadId: THREAD,
  turnId: TURN,
  beforeApproval: [
    note('turn/started', { turn: { id: TURN, items: [], status: 'inProgress' } }),
    note('item/started', { item: command('queuedRemotely') }),
    note('item/completed', { item: command(itemStatus) }),
    note('item/completed', { item: { type: 'agentMessage', id: 'message-1', text: 'Done.' } }),
  ],
  afterApproval: [note('turn/completed', { turn: { id: TURN, items: [], status: turnStatus } })],
});

async function statusEvents(turn: CodexRecordedTurn | ((workingDirectory: string) => CodexRecordedTurn)): Promise<AgentEvent[]> {
  const harness = await createProbedCodexInstance({
    session: (workingDirectory) => {
      const respond = createCodexScriptResponder({ turns: [typeof turn === 'function' ? turn(workingDirectory) : turn] });
      return createScriptedCodexProcess([], (message, codex) => { for (const answer of respond(message)) codex.push(answer); });
    },
  });
  try {
    const session = await harness.adapter.createSession(codexSessionInput(harness));
    const execution = session.startTurn({ turnId: parseAgentTurnId('codex-status-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'Go.' }] });
    const events = await readEventsUntil(execution.outputs, (event) => event.type === 'turn.completed', 'the turn to complete');
    await readOutputsEnd(execution.outputs);
    return events;
  } finally {
    await harness.dispose();
  }
}

const statuses = (events: readonly AgentEvent[]) => events.flatMap((event): string[][] => {
  if (event.type === 'turn.completed') return [[event.type, event.payload.outcome]];
  return event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed'
    ? [[event.type, event.payload.itemKind, event.payload.status]] : [];
});

test('an item or turn status a newer Codex adds is never reported as success', async () => {
  assert.deepEqual(statuses(await statusEvents(statusTurn('deferredToCloud', 'handedOff'))), [
    ['item.started', 'command_execution', 'in_progress'],
    // A completion whose status Codex has not defined leaves the item open; only the turn's end settles it.
    ['item.updated', 'command_execution', 'unknown'],
    ['item.completed', 'assistant_message', 'completed'],
    ['item.completed', 'command_execution', 'failed'],
    ['turn.completed', 'failed'],
  ]);
  assert.deepEqual(statuses(await statusEvents(statusTurn('declined', 'interrupted'))), [
    ['item.started', 'command_execution', 'in_progress'],
    ['item.completed', 'command_execution', 'canceled'],
    ['item.completed', 'assistant_message', 'completed'],
    ['turn.completed', 'canceled'],
  ]);
});

test('a file change kind a newer Codex adds is an unknown change in a turn that completes', async () => {
  const change = (workingDirectory: string, name: string, kind: CodexJsonObject) => ({ path: `${workingDirectory}/${name}`, kind, diff: '' });
  const turn = statusEvents((workingDirectory) => ({
    threadId: THREAD,
    turnId: TURN,
    beforeApproval: [
      note('turn/started', { turn: { id: TURN, items: [], status: 'inProgress' } }),
      note('item/completed', { item: { type: 'fileChange', id: 'patch-1', status: 'completed', changes: [
        change(workingDirectory, 'notes.md', { type: 'add' }),
        change(workingDirectory, 'copy.md', { type: 'copy', source_path: `${workingDirectory}/notes.md` }),
      ] } }),
    ],
    afterApproval: [note('turn/completed', { turn: { id: TURN, items: [], status: 'completed' } })],
  }));
  await assert.doesNotReject(turn, 'a change kind a newer Codex adds is tolerated, so the turn completes');
  const events = await turn;
  const patch = events.flatMap((event) => event.type === 'item.completed' && event.payload.itemKind === 'file_change' ? [event.payload] : []);
  assert.deepEqual(patch.map((item) => item.details), [{
    changes: [{ path: 'copy.md', changeKind: 'unknown' }, { path: 'notes.md', changeKind: 'created' }],
  }]);
  assert.deepEqual(statuses(events).at(-1), ['turn.completed', 'completed']);
});
