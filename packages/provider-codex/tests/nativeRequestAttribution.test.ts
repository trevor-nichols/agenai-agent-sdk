// ------------------------------------------------------------------------------------------------
//                nativeRequestAttribution.test.ts - Codex requests from any thread or turn reach the application - Dependencies: subagentTurn
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { settleWithin } from './support/providerExecutionReader.js';
import {
  answer,
  isItemStarted,
  opened,
  parentNote,
  parentTurn,
  resolved,
  sentRequest,
  turnCompleted,
  turnStarted,
} from './support/subagentTurn.js';

// ------------------------------------------------------------------------------------------------
//                Native Fixtures
// ------------------------------------------------------------------------------------------------

const STRANGER_PERMISSIONS: CodexAppServerInboundMessage = { id: 'stranger-permissions', method: 'item/permissions/requestApproval', params: {
  threadId: 'thread-unrelated', turnId: 'turn-unrelated', itemId: 'stranger-tool', cwd: '/workspace', startedAtMs: 1,
  permissions: { network: { enabled: true } } } };
const STALE_APPROVAL: CodexAppServerInboundMessage = { id: 'stale-approval', method: 'item/fileChange/requestApproval', params: {
  threadId: 'thread-parent', turnId: 'turn-earlier', itemId: 'stale-change', startedAtMs: 2 } };
const STRANGER_QUESTION: CodexAppServerInboundMessage = { id: 'stranger-question', method: 'item/tool/requestUserInput', params: {
  threadId: 'thread-unrelated', turnId: 'turn-unrelated', itemId: 'stranger-input',
  questions: [{ id: 'scope', header: 'Scope', question: 'Which packages?', isOther: false, isSecret: false, options: null }] } };
const UNKNOWN_ORIGIN_FORM: CodexAppServerInboundMessage = { id: 'unknown-origin-form', method: 'mcpServer/elicitation/request', params: {
  threadId: 'thread-unrelated', serverName: 'tickets', mode: 'form', message: 'Name the ticket.',
  requestedSchema: { type: 'object', properties: { title: { type: 'string', title: 'Title' } } } } };
const DYNAMIC_TOOL: CodexAppServerInboundMessage = { id: 'dynamic-tool', method: 'item/tool/call', params: {
  threadId: 'thread-parent', turnId: 'turn-parent', callId: 'call-1', tool: 'lookup', arguments: {} } };

/** Codex's own thread, turn and request identifiers on each opened request. */
const nativeRefs = (events: readonly AgentEvent[]) =>
  opened(events).map((event) => [event.providerRefs?.conversationId, event.providerRefs?.turnId, event.providerRefs?.requestId]);
const warnings = (events: readonly AgentEvent[]) => events.flatMap((event) => event.type === 'runtime.warning' ? [event.payload.code] : []);

// ------------------------------------------------------------------------------------------------
//                Requests The Session Cannot Attribute
// ------------------------------------------------------------------------------------------------

test("approvals and questions from a thread outside the session, an earlier turn or an unknown origin open in the active turn with Codex's own identifiers", async (t) => {
  const turn = await parentTurn(t, [
    STRANGER_PERMISSIONS, STALE_APPROVAL, STRANGER_QUESTION, UNKNOWN_ORIGIN_FORM, DYNAMIC_TOOL, parentNote('turn-parent', 'parent-note'),
  ]);
  const first = await turn.readUntil(isItemStarted('parent-note'), "the parent's message after the unattributed requests");
  assert.deepEqual(nativeRefs(first), [['thread-unrelated', 'turn-unrelated', 'stranger-permissions']]);
  assert.deepEqual(warnings(first), ['codex_dynamic_tool_unavailable']);

  await answer(turn.execution, opened(first)[0], 'turn');
  turn.push(resolved('thread-unrelated', 'stranger-permissions'));
  assert.deepEqual(nativeRefs(await turn.read()), [['thread-parent', 'turn-earlier', 'stale-approval']]);

  // Only the turn's end cancels: the open request is withdrawn, and the two still waiting get Codex's own cancel.
  turn.completeParent();
  const closing = await turn.read();
  assert.deepEqual([closing[0]?.type, closing.at(-1)?.type], ['request.unavailable', 'turn.completed']);
  assert.deepEqual(warnings(closing), []);
  assert.deepEqual(turn.answers().toSorted((a, b) => String(a.id).localeCompare(String(b.id))), [
    { id: 'dynamic-tool', result: {
      contentItems: [{ type: 'inputText', text: 'No client handler is registered for this dynamic tool in this session.' }], success: false,
    } },
    { id: 'stale-approval', result: { decision: 'cancel' } },
    { id: 'stranger-permissions', result: { permissions: { network: { enabled: true } }, scope: 'turn' } },
    { id: 'stranger-question', result: { answers: {} } },
    { id: 'unknown-origin-form', result: { action: 'cancel' } },
  ]);
});

test('a question from a thread outside the session that arrives while no turn runs opens in the next turn and is answered there', async (t) => {
  const turn = await parentTurn(t, []);
  turn.completeParent();
  assert.equal((await turn.read()).at(-1)?.type, 'turn.completed');

  turn.push(STRANGER_QUESTION);
  const next = turn.start('codex-attribution-turn-2');
  const reading = next.readUntil((event) => event.type === 'runtime.warning'
    || (event.type === 'turn.state_changed' && event.payload.state === 'waiting_for_request'), 'the question opened, or a warning that it was not');
  await sentRequest(turn.codex, 'turn/start', 'agenai-codex-6');
  turn.push({ id: 'agenai-codex-6', result: { turn: { id: 'turn-next' } } });
  turn.push(turnStarted('thread-parent', 'turn-next'));
  const waiting = await reading;
  assert.deepEqual(waiting.map((event) => event.type), ['turn.started', 'request.opened', 'turn.state_changed']);
  assert.deepEqual(nativeRefs(waiting), [['thread-unrelated', 'turn-unrelated', 'stranger-question']]);
  assert.deepEqual(turn.answers(), []);

  const [question] = opened(waiting);
  assert.ok(question?.type === 'request.opened' && question.payload.request.requestKind === 'elicitation');
  const { requestId, fields } = question.payload.request;
  assert.deepEqual(await settleWithin(next.execution.resolveRequest({ resolution: {
    requestKind: 'elicitation', requestId, disposition: 'answered', answers: [{ fieldId: fields[0]!.fieldId, kind: 'text', value: 'all' }],
  } }), 'the resolution receipt'), { status: 'delivered' });
  turn.push(resolved('thread-unrelated', 'stranger-question'));
  turn.push(turnCompleted('thread-parent', 'turn-next'));
  assert.equal((await next.read()).at(-1)?.type, 'turn.completed');
  assert.deepEqual(turn.answers(), [{ id: 'stranger-question', result: { answers: { scope: { answers: ['user_note: all'] } } } }]);
});
