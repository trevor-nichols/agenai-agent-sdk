// ------------------------------------------------------------------------------------------------
//                requestShapeHumanCommand.test.ts - Codex's managed `humanCommand` checkpoints - Dependencies: requestShapeSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentApprovalOptionId, type AgentEvent } from '@agen-ai/agent-protocol';

import type { CodexJsonObject } from '../src/node/protocol.js';
import { readEventsUntil } from './support/providerExecutionReader.js';
import { sentParams } from './support/protocolSession.js';
import { REQUEST_SHAPE_THREAD, requestShapeSession, wire, type NativeRequest, type OpenedTurn } from './support/requestShapeSession.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

const COMMAND_ITEM = 'call-deploy';
const DECISIONS = ['accept', 'decline', 'cancel'];

const approval = (id: string, params: CodexJsonObject): NativeRequest => ({
  id, method: 'item/commandExecution/requestApproval',
  params: { itemId: COMMAND_ITEM, startedAtMs: 1, command: 'pnpm deploy', cwd: '/workspace', ...params },
});
const checkpoint = (id: string, params: CodexJsonObject = {}) =>
  approval(id, { kind: 'humanCommand', approvalId: `approval-${id}`, availableDecisions: DECISIONS, ...params });

/** Codex's own item for the command, as its command execution events report it. */
const commandItem = (turn: OpenedTurn, method: 'item/started' | 'item/completed', type = 'commandExecution') => ({
  method,
  params: {
    threadId: REQUEST_SHAPE_THREAD, turnId: turn.providerTurnId,
    item: {
      type, id: COMMAND_ITEM, command: 'pnpm deploy', cwd: '/workspace', commandActions: [],
      status: method === 'item/started' ? 'inProgress' : 'completed', ...(method === 'item/completed' ? { exitCode: 0 } : {}),
    },
  },
});

function opened(turn: OpenedTurn) {
  const request = turn.requests[0];
  assert.ok(request?.requestKind === 'approval');
  const { subject } = request;
  assert.ok(subject.kind !== 'plan');
  return { requestId: request.requestId, options: request.options, itemId: subject.itemId };
}

/** Item and request events in order; the request's subject item is `subject`, Codex's items are named by Codex's item id. */
const timeline = (events: readonly AgentEvent[], subject: string) => events.flatMap((event) => {
  if (event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed') {
    const item = event.payload.itemId === subject ? 'subject' : event.providerRefs?.itemId;
    return [[event.type, item, event.payload.itemKind, event.payload.status]];
  }
  if (event.type === 'request.opened' && event.payload.request.requestKind === 'approval' && event.payload.request.subject.kind !== 'plan') {
    return [[event.type, event.payload.request.subject.itemId === subject ? 'subject' : event.payload.request.subject.itemId]];
  }
  if (event.type === 'request.unavailable') return [[event.type, event.payload.reason]];
  return event.type === 'turn.completed' ? [[event.type]] : [];
});

/** Every item the turn started reached a terminal. */
function settledItems(events: readonly AgentEvent[]): void {
  const open = new Set<string>();
  for (const event of events) {
    if (event.type === 'item.started') open.add(event.payload.itemId);
    if (event.type === 'item.completed') open.delete(event.payload.itemId);
  }
  assert.deepEqual([...open], []);
}

const select = (turn: OpenedTurn, optionId: string) => ({
  requestKind: 'approval' as const, requestId: opened(turn).requestId, disposition: 'selected' as const,
  optionId: parseAgentApprovalOptionId(optionId),
});

const OPENED = [['item.started', 'subject', 'command_execution', 'pending'], ['request.opened', 'subject']];

// ------------------------------------------------------------------------------------------------
//                Checkpoints
// ------------------------------------------------------------------------------------------------

test('Codex learns at initialize that the provider presents humanCommand checkpoints, and an accepted one is a request item apart from the command Codex then runs', async (t) => {
  const session = await requestShapeSession(t);
  const request = checkpoint('accept');
  const turn = await session.open([request]);
  assert.deepEqual(sentParams(session.codex, 'initialize').map(({ capabilities }) => capabilities),
    [{ experimentalApi: true, requiredHumanApproval: true }]);
  const asked = opened(turn);
  assert.deepEqual(asked.options.map(({ optionId, decision, consequence }) => [optionId, decision, consequence.kind]), [
    ['accept', 'approved', 'scoped'], ['decline', 'denied', 'scoped'], ['cancel', 'denied', 'scoped'],
  ]);
  assert.deepEqual(timeline(turn.events, asked.itemId), OPENED);
  assert.equal(wire(await session.answer(turn, select(turn, 'accept'))), '{"id":"accept","result":{"decision":"accept"}}');
  session.codex.push({ method: 'serverRequest/resolved', params: { threadId: REQUEST_SHAPE_THREAD, requestId: request.id } });
  session.codex.push(commandItem(turn, 'item/started'));
  session.codex.push(commandItem(turn, 'item/completed'));
  const rest = await session.settle(turn);
  assert.deepEqual(timeline(rest, asked.itemId), [
    ['item.completed', 'subject', 'command_execution', 'completed'],
    ['item.started', COMMAND_ITEM, 'command_execution', 'in_progress'],
    ['item.completed', COMMAND_ITEM, 'command_execution', 'completed'],
    ['turn.completed'],
  ]);
  settledItems([...turn.events, ...rest]);
});

test("the item Codex starts after a checkpoint is typed by Codex's own message, never by the checkpoint", async (t) => {
  const session = await requestShapeSession(t);
  const request = checkpoint('typed');
  const turn = await session.open([request]);
  const subject = opened(turn).itemId;
  assert.equal(wire(await session.answer(turn, select(turn, 'accept'))), '{"id":"typed","result":{"decision":"accept"}}');
  session.codex.push({ method: 'serverRequest/resolved', params: { threadId: REQUEST_SHAPE_THREAD, requestId: request.id } });
  session.codex.push(commandItem(turn, 'item/started', 'commandExecutionV2'));
  session.codex.push(commandItem(turn, 'item/completed', 'commandExecutionV2'));
  assert.deepEqual(timeline(await session.settle(turn), subject), [
    ['item.completed', 'subject', 'command_execution', 'completed'],
    ['item.started', COMMAND_ITEM, 'unknown', 'in_progress'],
    // Nothing a kind this provider does not know carries is known success: only the turn's end settles it.
    ['item.updated', COMMAND_ITEM, 'unknown', 'unknown'],
    ['item.completed', COMMAND_ITEM, 'unknown', 'failed'],
    ['turn.completed'],
  ]);
});

test('a declined or canceled checkpoint cancels its request item, Codex gets the answer, and no command item starts', async (t) => {
  const session = await requestShapeSession(t);
  for (const decision of ['decline', 'cancel']) {
    const request = checkpoint(decision);
    const turn = await session.open([request]);
    const subject = opened(turn).itemId;
    assert.equal(wire(await session.answer(turn, select(turn, decision))), `{"id":"${decision}","result":{"decision":"${decision}"}}`);
    const rest = await session.settle(turn, [request.id]);
    assert.deepEqual(timeline([...turn.events, ...rest], subject), [
      ...OPENED, ['item.completed', 'subject', 'command_execution', 'canceled'], ['turn.completed'],
    ]);
    settledItems([...turn.events, ...rest]);
  }
});

test("a checkpoint Codex withdraws, or one the turn's end leaves open, cancels its request item", async (t) => {
  const session = await requestShapeSession(t);
  for (const withdrawn of [true, false]) {
    const request = checkpoint(withdrawn ? 'withdrawn' : 'turn-end');
    const turn = await session.open([request]);
    const subject = opened(turn).itemId;
    const before = session.replies().length;
    const rest = await session.settle(turn, withdrawn ? [request.id] : []);
    assert.deepEqual(timeline([...turn.events, ...rest], subject), [
      ...OPENED, ['request.unavailable', 'withdrawn'], ['item.completed', 'subject', 'command_execution', 'canceled'], ['turn.completed'],
    ]);
    assert.deepEqual(session.replies().slice(before).map(wire), []);
    settledItems([...turn.events, ...rest]);
  }
});

test("a checkpoint whose decisions Codex omits offers only Codex's accept, decline and cancel, none remembered", async (t) => {
  const session = await requestShapeSession(t);
  const request = approval('omitted', { kind: 'humanCommand', approvalId: 'approval-omitted' });
  const turn = await session.open([request]);
  assert.deepEqual(opened(turn).options.map(({ optionId, consequence }) => [optionId, consequence.kind]),
    [['accept', 'scoped'], ['decline', 'scoped'], ['cancel', 'scoped']]);
  assert.equal(wire(await session.answer(turn, select(turn, 'cancel'))), '{"id":"omitted","result":{"decision":"cancel"}}');
  settledItems([...turn.events, ...await session.settle(turn, [request.id])]);
});

// ------------------------------------------------------------------------------------------------
//                Other Command Approval Kinds
// ------------------------------------------------------------------------------------------------

test("a writeStdin approval refers to Codex's running command item, and a kind the provider does not know is a command approval", async (t) => {
  const session = await requestShapeSession(t);
  const stdin = approval('stdin', { kind: 'writeStdin', approvalId: 'approval-stdin', availableDecisions: ['accept', 'decline'] });
  const running = await session.open([], (event) => event.type === 'turn.started');
  session.codex.push(commandItem(running, 'item/started'));
  session.codex.push({ ...stdin, params: { threadId: REQUEST_SHAPE_THREAD, turnId: running.providerTurnId, ...stdin.params } });
  const events = await readEventsUntil(running.execution.outputs,
    (event) => event.type === 'turn.state_changed' && event.payload.state === 'waiting_for_request', 'the writeStdin approval');
  const asked = { ...running, events, requests: events.flatMap((event) => event.type === 'request.opened' ? [event.payload.request] : []) };
  const command = opened(asked).itemId;
  assert.deepEqual(timeline(asked.events, command), [
    ['item.started', 'subject', 'command_execution', 'in_progress'], ['request.opened', 'subject'],
  ]);
  assert.equal(wire(await session.answer(asked, select(asked, 'accept'))), '{"id":"stdin","result":{"decision":"accept"}}');
  session.codex.push(commandItem(running, 'item/completed'));
  const ran = await session.settle(running, [stdin.id]);
  assert.deepEqual(timeline(ran, command), [['item.completed', 'subject', 'command_execution', 'completed'], ['turn.completed']]);

  const future = approval('future', { kind: 'futureCommandKind', availableDecisions: DECISIONS });
  const turn = await session.open([future]);
  const subject = opened(turn).itemId;
  assert.deepEqual(timeline(turn.events, subject), OPENED);
  assert.equal(wire(await session.answer(turn, select(turn, 'accept'))), '{"id":"future","result":{"decision":"accept"}}');
  session.codex.push(commandItem(turn, 'item/started'));
  session.codex.push(commandItem(turn, 'item/completed'));
  const rest = await session.settle(turn, [future.id]);
  assert.deepEqual(timeline(rest, subject), [
    ['item.updated', 'subject', 'command_execution', 'in_progress'],
    ['item.completed', 'subject', 'command_execution', 'completed'],
    ['turn.completed'],
  ]);
});
