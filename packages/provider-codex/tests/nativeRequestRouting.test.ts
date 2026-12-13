// ------------------------------------------------------------------------------------------------
//                nativeRequestRouting.test.ts - Every Codex request gets one definitive reply in its own shape - Dependencies: requestShapeSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentElicitationAnswer, AgentEvent } from '@agen-ai/agent-protocol';

import type { CodexJsonObject, CodexJsonRpcId } from '../src/node/protocol.js';
import { REQUEST_SHAPE_THREAD, requestShapeSession, wire, type NativeRequest, type OpenedTurn } from './support/requestShapeSession.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

const NOW = new Date('2026-11-19T12:34:56.789Z');

const warningCodes = (events: readonly AgentEvent[]) =>
  events.flatMap((event) => event.type === 'runtime.warning' ? [event.payload.code] : []);

const mcpForm = (id: CodexJsonRpcId, properties: CodexJsonObject, required: readonly string[] = []): NativeRequest => ({
  id,
  method: 'mcpServer/elicitation/request',
  params: { serverName: 'tickets', mode: 'form', message: 'Fill in the ticket.', requestedSchema: { type: 'object', properties, required } },
});

async function answerFields(
  session: Awaited<ReturnType<typeof requestShapeSession>>,
  turn: OpenedTurn,
  values: readonly string[],
): Promise<string> {
  const request = turn.requests[0];
  assert.ok(request?.requestKind === 'elicitation');
  const answers: AgentElicitationAnswer[] = request.fields.map((field, index) => ({ fieldId: field.fieldId, kind: 'text', value: values[index]! }));
  return wire(await session.answer(turn, { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered', answers }));
}

// ------------------------------------------------------------------------------------------------
//                Client Callbacks
// ------------------------------------------------------------------------------------------------

test("Codex's client callbacks get a definitive answer in their own shape, the clock read gets the session's time, and each refusal warns", async (t) => {
  const session = await requestShapeSession(t, { now: () => NOW });
  const conversation = { conversationId: REQUEST_SHAPE_THREAD, callId: 'legacy-call', reason: null };
  const turn = await session.open([
    { id: 'clock', method: 'currentTime/read', params: {} },
    { id: 'tool-call', method: 'item/tool/call', params: { callId: 'call-1', tool: 'lookup_ticket', namespace: null, arguments: { id: 7 } } },
    { id: 31, method: 'execCommandApproval', params: { ...conversation, command: ['ls'], cwd: '/workspace', parsedCmd: [] } },
    { id: 'patch', method: 'applyPatchApproval', params: { ...conversation, fileChanges: {}, grantRoot: null } },
    { id: 'refresh', method: 'account/chatgptAuthTokens/refresh', params: { reason: 'unauthorized', previousAccountId: null } },
    { id: 'attest', method: 'attestation/generate', params: {} },
  ], (event) => event.type === 'runtime.warning' && event.payload.context?.operation === 'attestation/generate');
  const unsupported = { code: -32601, message: 'The AgenAI Codex provider does not answer this Codex request.' };
  assert.deepEqual(session.replies().map(wire), [
    JSON.stringify({ id: 'clock', result: { currentTimeAt: Math.floor(NOW.getTime() / 1_000) } }),
    JSON.stringify({ id: 'tool-call', result: {
      contentItems: [{ type: 'inputText', text: 'No client handler is registered for this dynamic tool in this session.' }],
      success: false,
    } }),
    '{"id":31,"result":{"decision":"abort"}}',
    '{"id":"patch","result":{"decision":"abort"}}',
    JSON.stringify({ id: 'refresh', error: unsupported }),
    JSON.stringify({ id: 'attest', error: unsupported }),
  ]);
  assert.deepEqual(warningCodes(turn.events), [
    'codex_dynamic_tool_unavailable', 'codex_request_canceled', 'codex_request_canceled', 'codex_request_unsupported', 'codex_request_unsupported',
  ]);
  assert.deepEqual(turn.requests, []);
  await session.settle(turn);
});

test('a request in a method the provider does not know, a reserved $/ one included, gets method-not-found and the connection carries on', async (t) => {
  const session = await requestShapeSession(t);
  const turn = await session.open([
    { id: 'reserved', method: '$/vendor/ping', params: { nonce: 1 } },
    { id: 42, method: 'future/client/request', params: {} },
    mcpForm('after', { title: { type: 'string', title: 'Title' } }),
  ]);
  const unknown = { code: -32601, message: 'The AgenAI Codex provider does not answer this Codex request.' };
  assert.deepEqual(session.replies().map(wire), [
    JSON.stringify({ id: 'reserved', error: unknown }),
    JSON.stringify({ id: 42, error: unknown }),
  ]);
  assert.deepEqual(warningCodes(turn.events), ['codex_request_unsupported', 'codex_request_unsupported']);
  assert.equal(await answerFields(session, turn, ['later']), '{"id":"after","result":{"action":"accept","content":{"title":"later"}}}');
  await session.settle(turn, ['after']);
});

// ------------------------------------------------------------------------------------------------
//                Reply Objects Keyed By Codex's Names
// ------------------------------------------------------------------------------------------------

test('question ids and form properties named __proto__ and constructor reach Codex as their own keys', async (t) => {
  const session = await requestShapeSession(t);
  const questions = ['__proto__', 'constructor'].map((id) => ({ id, header: id, question: `${id}?`, isOther: false, isSecret: false, options: null }));
  const asked = await session.open([{ id: 'proto-question', method: 'item/tool/requestUserInput', params: { itemId: 'tool-proto', questions } }]);
  assert.equal(await answerFields(session, asked, ['one', 'two']),
    '{"id":"proto-question","result":{"answers":{"__proto__":{"answers":["user_note: one"]},"constructor":{"answers":["user_note: two"]}}}}');
  await session.settle(asked, ['proto-question']);

  const properties = JSON.parse('{"__proto__":{"type":"string","title":"Proto"},"constructor":{"type":"string","title":"Constructor"}}') as CodexJsonObject;
  const form = await session.open([mcpForm('proto-form', properties, ['__proto__', 'constructor'])]);
  assert.equal(await answerFields(session, form, ['one', 'two']),
    '{"id":"proto-form","result":{"action":"accept","content":{"__proto__":"one","constructor":"two"}}}');
  await session.settle(form, ['proto-form']);
});

// ------------------------------------------------------------------------------------------------
//                JSON-RPC Id Types
// ------------------------------------------------------------------------------------------------

test('Codex requests with ids 1 and "1" are two requests, each answered under its own id', async (t) => {
  const session = await requestShapeSession(t);
  const title = { title: { type: 'string', title: 'Title' } };
  const first = await session.open([mcpForm(1, title), mcpForm('1', title)]);
  assert.equal(await answerFields(session, first, ['number']), '{"id":1,"result":{"action":"accept","content":{"title":"number"}}}');
  const second = await session.next(first, 1);
  assert.equal(await answerFields(session, second, ['string']), '{"id":"1","result":{"action":"accept","content":{"title":"string"}}}');
  await session.settle(second, ['1']);

  const opened = [...first.events, ...second.events].flatMap((event) => event.type === 'request.opened' ? [event] : []);
  assert.equal(opened.length, 2);
  assert.notEqual(opened[0]!.payload.request.requestId, opened[1]!.payload.request.requestId);
  assert.deepEqual(opened.map((event) => event.providerRefs?.requestId), ['1', '1']);
});
