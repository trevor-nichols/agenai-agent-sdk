// ------------------------------------------------------------------------------------------------
//                turnIngressRetirement.test.ts - Codex's turn end retires its execution's requests whoever reads - Dependencies: subagentTurn
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentApprovalOptionId, parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderTurnExecution } from '@agen-ai/agent-runtime';

import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { readEventsUntil } from './support/providerExecutionReader.js';
import {
  CHILD_APPROVAL,
  CHILD_PERMISSIONS,
  opened,
  openedRequestIds,
  parentTurn,
  SPAWN_CHILD,
  turnCompleted,
  turnStarted,
} from './support/subagentTurn.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

const PARENT_APPROVAL: CodexAppServerInboundMessage = { id: 'parent-approval', method: 'item/commandExecution/requestApproval', params: {
  threadId: 'thread-parent', turnId: 'turn-parent', itemId: 'parent-command', startedAtMs: 1,
  command: 'pnpm test', cwd: '/workspace', availableDecisions: ['accept', 'decline'] } };

const UNAVAILABLE = {
  status: 'rejected',
  requestState: 'unavailable',
  error: { code: 'codex_request_unavailable', message: 'Codex no longer holds this request open.', category: 'invalid_request', recovery: { kind: 'none' } },
};

/** Codex's messages reach the provider through a pipe; this outlasts their delivery to a connection nobody reads. */
const ingested = () => new Promise<void>((resolve) => setTimeout(resolve, 25));

const accept = (execution: AgentProviderTurnExecution, event: AgentEvent | undefined) => {
  assert.ok(event?.type === 'request.opened' && event.payload.request.requestKind === 'approval');
  return execution.resolveRequest({ resolution: {
    requestKind: 'approval', requestId: event.payload.request.requestId, disposition: 'selected', optionId: parseAgentApprovalOptionId('accept'),
  } });
};

const outcome = (events: readonly AgentEvent[]) => events.flatMap((event): unknown[][] => {
  if (event.type === 'request.unavailable') return [[event.type, event.payload.reason, event.providerRefs?.requestId]];
  return event.type === 'turn.completed' ? [[event.type, event.payload.outcome]] : [];
});

// ------------------------------------------------------------------------------------------------
//                Answered After Codex Ended The Turn
// ------------------------------------------------------------------------------------------------

test('a request answered only after Codex ended its turn while nobody read is refused, and nothing reaches Codex', async (t) => {
  const turn = await parentTurn(t, [PARENT_APPROVAL]);
  const [request] = opened(await turn.read());
  turn.completeParent();
  await ingested();

  assert.deepEqual(await accept(turn.execution, request), UNAVAILABLE);
  assert.deepEqual(turn.answers(), []);
  assert.deepEqual(outcome(await turn.read()), [['request.unavailable', 'withdrawn', 'parent-approval'], ['turn.completed', 'completed']]);
});

test("a subagent's opened request gets Codex's own cancel the moment the parent turn ends unread, and a later answer is refused", async (t) => {
  const turn = await parentTurn(t, [SPAWN_CHILD, CHILD_APPROVAL]);
  const [request] = opened(await turn.read());
  assert.equal(request?.providerRefs?.requestId, 'child-approval');
  turn.completeParent();
  await ingested();

  // The subagent still holds its request; only its execution's end may cancel it, with the option Codex offered.
  assert.deepEqual(turn.answers(), [{ id: 'child-approval', result: { decision: 'decline' } }]);
  assert.deepEqual(await accept(turn.execution, request), UNAVAILABLE);
  assert.deepEqual(turn.answers(), [{ id: 'child-approval', result: { decision: 'decline' } }]);
  assert.deepEqual(outcome(await turn.read()), [['request.unavailable', 'withdrawn', 'child-approval'], ['turn.completed', 'completed']]);
});

test('an unwritable child cancel leaves the completed native parent terminal readable', async (t) => {
  const turn = await parentTurn(t, [SPAWN_CHILD, CHILD_APPROVAL]);
  assert.deepEqual(openedRequestIds(await turn.read()), ['child-approval']);
  turn.completeParent();
  turn.codex.process.stdin.destroy();
  turn.codex.exit(1);
  assert.deepEqual(outcome(await turn.read()), [['request.unavailable', 'withdrawn', 'child-approval'], ['turn.completed', 'completed']]);
});

test('an unattributed prefix reaches the reader before the approval Codex is waiting for', async (t) => {
  const turn = await parentTurn(t, [
    { method: 'item/agentMessage/delta', params: { threadId: 'thread-child', turnId: 'turn-child', itemId: 'early-message', delta: 'Child before approval.' } },
    CHILD_APPROVAL,
  ]);
  const events = await turn.read();
  assert.deepEqual(events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta]
    : event.type === 'request.opened' ? [event.providerRefs?.requestId] : []), ['Child before approval.', 'child-approval']);
  assert.deepEqual(turn.answers(), []);
  assert.deepEqual(await accept(turn.execution, opened(events)[0]), { status: 'delivered' });
  turn.completeParent();
  assert.equal((await turn.read()).at(-1)?.type, 'turn.completed');
});

test("a subagent's request still queued behind the open one is cancelled at the parent turn's end and never opens", async (t) => {
  const turn = await parentTurn(t, [SPAWN_CHILD, CHILD_APPROVAL, CHILD_PERMISSIONS]);
  assert.deepEqual(openedRequestIds(await turn.read()), ['child-approval']);
  turn.completeParent();
  await ingested();

  assert.deepEqual(turn.answers(), [
    { id: 'child-approval', result: { decision: 'decline' } },
    { id: 'child-permissions', result: { permissions: {} } },
  ]);
  const rest = await turn.read();
  assert.deepEqual(openedRequestIds(rest), []);
  assert.deepEqual(outcome(rest), [['request.unavailable', 'withdrawn', 'child-approval'], ['turn.completed', 'completed']]);
});

test('a request Codex sent and retired with its turn before anything read it never opens', async (t) => {
  const turn = await parentTurn(t, [PARENT_APPROVAL, turnCompleted('thread-parent', 'turn-parent')]);
  const events = await turn.read();
  assert.deepEqual(openedRequestIds(events), []);
  assert.deepEqual(outcome(events), [['turn.completed', 'completed']]);
  assert.deepEqual(turn.answers(), []);
});

test("a subagent's request Codex sent before its turn/start receipt belongs to that turn, whose end cancels it unread", async (t) => {
  const codex = createScriptedCodexProcess([], (message, process) => {
    if (!('method' in message) || !('id' in message)) return;
    if (message.method === 'thread/start') process.push({ id: message.id, result: { thread: { id: 'thread-parent' } } });
    else if (message.method !== 'turn/start') process.push({ id: message.id, result: { userAgent: 'codex_cli_rs/0.167.2' } });
    else {
      for (const early of [turnStarted('thread-parent', 'turn-parent'), SPAWN_CHILD, CHILD_APPROVAL]) process.push(early);
      process.push({ id: message.id, result: { turn: { id: 'turn-parent', items: [], status: 'inProgress' } } });
    }
  });
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness, { configuration: codexTestConfiguration('codex-early-request') }));
  const execution = session.startTurn({
    turnId: parseAgentTurnId('codex-early-request-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'Delegate.' }],
  });
  // Read only as far as the turn's start, so no reader surfaces the request and claims it for its turn.
  await readEventsUntil(execution.outputs, (event) => event.type === 'turn.started', 'the parent turn to start');
  codex.push(turnCompleted('thread-parent', 'turn-parent'));
  await ingested();

  assert.deepEqual(codex.sentMessages.filter((sent) => 'result' in sent), [{ id: 'child-approval', result: { decision: 'decline' } }]);
});

// ------------------------------------------------------------------------------------------------
//                Answered While The Session Closes
// ------------------------------------------------------------------------------------------------

test('a request answered while its session closes is refused before anything is written', async (t) => {
  const turn = await parentTurn(t, [PARENT_APPROVAL]);
  const [request] = opened(await turn.read());
  const closing = turn.session.close({ reason: 'other' });

  await assert.rejects(accept(turn.execution, request));
  await closing;
  assert.deepEqual(turn.answers(), []);
});
