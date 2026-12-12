// ------------------------------------------------------------------------------------------------
//                requestFormsFields.test.ts - Codex's MCP forms offered in full, with every field type and answer Codex's client offers - Dependencies: requestShapeSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentElicitationAnswer, AgentElicitationField, AgentEvent, AgentRequestResolution } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage, CodexJsonObject } from '../src/node/protocol.js';
import { settleWithin } from './support/providerExecutionReader.js';
import { requestShapeSession, wire, type NativeRequest, type OpenedTurn } from './support/requestShapeSession.js';
import { isItemStarted, openedRequestIds, parentNote, parentTurn, SPAWN_CHILD } from './support/subagentTurn.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

type Session = Awaited<ReturnType<typeof requestShapeSession>>;

const form = (id: string, requestedSchema: CodexJsonObject, params: CodexJsonObject = {}): NativeRequest => ({
  id, method: 'mcpServer/elicitation/request', params: { serverName: 'tickets', mode: 'form', message: 'Fill in.', requestedSchema, ...params },
});

const text = (title: string) => ({ type: 'string', title });

function fields(turn: OpenedTurn): readonly AgentElicitationField[] {
  const request = turn.requests[0];
  assert.ok(request?.requestKind === 'elicitation');
  return request.fields;
}

const warnings = (turn: OpenedTurn) => turn.events.flatMap((event) => event.type === 'runtime.warning' ? [event.payload.code] : []);

/** Reads to the wait for the surfaced request, or to the provider's warning when it answers Codex itself. */
const surfacedOrAnswered = (event: AgentEvent) =>
  (event.type === 'turn.state_changed' && event.payload.state === 'waiting_for_request')
  || (event.type === 'runtime.warning' && /the provider (?:answered|declined)/u.test(event.payload.message));

const answered = (turn: OpenedTurn, answers: readonly AgentElicitationAnswer[]): AgentRequestResolution => ({
  requestKind: 'elicitation', requestId: turn.requests[0]!.requestId, disposition: 'answered', answers,
});

/** The provider's refusal for an answer outside the request's bounds; Codex is written nothing. */
async function refused(session: Session, turn: OpenedTurn, answers: readonly AgentElicitationAnswer[]): Promise<string> {
  const before = session.replies().length;
  const result = await settleWithin(turn.execution.resolveRequest({ resolution: answered(turn, answers) }), 'the refusal');
  assert.equal(session.replies().length, before);
  assert.ok(result.status === 'rejected');
  return result.error.message;
}

// ------------------------------------------------------------------------------------------------
//                Field Types
// ------------------------------------------------------------------------------------------------

test('a boolean property is a boolean field with its own optionality, and the server gets true or false', async (t) => {
  const session = await requestShapeSession(t);
  const turn = await session.open([form('booleans', { type: 'object', required: ['urgent'], properties: {
    urgent: { type: 'boolean', title: 'Urgent', description: 'Page the on-call.' },
    public: { type: 'boolean', title: 'Public', default: true },
  } })]);
  assert.deepEqual(fields(turn).map((field) => [field.label, field.kind, field.required, field.description ?? null]),
    [['Urgent', 'boolean', true, 'Page the on-call.'], ['Public', 'boolean', false, null]]);
  const [urgent] = fields(turn);
  assert.equal(wire(await session.answer(turn, answered(turn, [{ fieldId: urgent!.fieldId, kind: 'boolean', value: false }]))),
    '{"id":"booleans","result":{"action":"accept","content":{"urgent":false}}}');
  await session.settle(turn, ['booleans']);
});

test('a number is sent only as the JSON number the person wrote; text the server would read differently is refused before any write', async (t) => {
  const session = await requestShapeSession(t);
  const turn = await session.open([form('numbers', { type: 'object', required: ['count', 'ratio'], properties: {
    count: { type: 'integer', title: 'Count' }, ratio: { type: 'number', title: 'Ratio' },
  } })]);
  const [count, ratio] = fields(turn);
  const answers = (countText: string, ratioText: string): readonly AgentElicitationAnswer[] => [
    { fieldId: count!.fieldId, kind: 'text', value: countText }, { fieldId: ratio!.fieldId, kind: 'text', value: ratioText },
  ];
  const messages: string[] = [];
  for (const countText of [' 3', '0x10', '3.', '+3', '1e400']) messages.push(await refused(session, turn, answers(countText, '0.5')));
  for (const ratioText of ['.5', '0b1', '1_0', 'Infinity']) messages.push(await refused(session, turn, answers('3', ratioText)));
  assert.deepEqual(messages, [
    ...Array<string>(5).fill('The MCP server accepts only a whole number for this field.'),
    ...Array<string>(4).fill('The MCP server accepts only a number for this field.'),
  ]);
  assert.equal(wire(await session.answer(turn, answered(turn, answers('1e2', '-2.5E-1')))),
    '{"id":"numbers","result":{"action":"accept","content":{"count":100,"ratio":-0.25}}}');
  await session.settle(turn, ['numbers']);
});

// ------------------------------------------------------------------------------------------------
//                More Than A Request Carries
// ------------------------------------------------------------------------------------------------

test('a form exceeding the required field count accepts remaining fields through validated JSON', async (t) => {
  const session = await requestShapeSession(t);
  const names = Array.from({ length: 18 }, (_, index) => `field_${String(index).padStart(2, '0')}`);
  const turn = await session.open([form('crowded', {
    type: 'object', required: names.slice(1), properties: Object.fromEntries(names.map((name) => [name, text(name)])),
  })], surfacedOrAnswered);
  const asked = fields(turn);
  assert.deepEqual(asked.map(({ label, required }) => [label, required]), [
    ...names.slice(1, 16).map((name) => [name, true]), ['Additional answers', true],
  ]);
  assert.deepEqual(warnings(turn), ['codex_request_display_changed', 'codex_request_choices_limited']);
  const opened = turn.events.findIndex((event) => event.type === 'request.opened');
  assert.ok(turn.events.slice(0, opened).some((event) => event.type === 'runtime.warning' && event.payload.code === 'codex_request_choices_limited'));
  assert.deepEqual(session.replies(), []);
  const overflow = asked.at(-1)!;
  assert.match(overflow.description ?? '', /"field_16": string \(required\)/u);
  assert.match(overflow.description ?? '', /"field_17": string \(required\)/u);
  const answers = asked.slice(0, -1).map(({ fieldId, label }) => ({ fieldId, kind: 'text' as const, value: label }));
  const additional = (value: string) => [...answers, { fieldId: overflow.fieldId, kind: 'text' as const, value }];
  assert.equal(await refused(session, turn, additional('{"field_16":1,"field_17":"field_17"}')),
    'An additional answer does not match its Codex field.');
  assert.deepEqual(await session.answer(turn, answered(turn, additional('{"field_16":"field_16","field_17":"field_17"}'))),
    { id: 'crowded', result: { action: 'accept', content: Object.fromEntries(names.slice(1).map((name) => [name, name])) } });
  await session.settle(turn, ['crowded']);
});

test('a property is required exactly as the server names it, a name of only spaces included', async (t) => {
  const session = await requestShapeSession(t);
  const turn = await session.open([form('spaced', { type: 'object', required: [' '], properties: { ' ': text('Blank name'), note: text('Note') } })]);
  assert.deepEqual(fields(turn).map(({ label, required }) => [label, required]), [['Blank name', true], ['Note', false]]);
  assert.equal(wire(await session.answer(turn, answered(turn, [{ fieldId: fields(turn)[0]!.fieldId, kind: 'text', value: 'x' }]))),
    '{"id":"spaced","result":{"action":"accept","content":{" ":"x"}}}');
  await session.settle(turn, ['spaced']);
});

// ------------------------------------------------------------------------------------------------
//                Forms That Ask For No Values
// ------------------------------------------------------------------------------------------------

test("a form asking for no values offers Allow, each remembered answer, Deny and Cancel, as Codex's client does, each in Codex's shape", async (t) => {
  const session = await requestShapeSession(t);
  const request = form('message-only', { type: 'object', properties: {} }, { message: 'Share your calendar?', _meta: { persist: ['session', 'always', ' '] } });
  for (const [label, result] of [
    ['Allow', { action: 'accept' }],
    ['Allow for this session', { action: 'accept', _meta: { persist: 'session' } }],
    ['Always allow', { action: 'accept', _meta: { persist: 'always' } }],
    ['Allow and remember:', { action: 'accept', _meta: { persist: ' ' } }],
    ['Deny', { action: 'decline' }],
    ['Cancel', { action: 'cancel' }],
  ] as const) {
    const turn = await session.open([request]);
    const [action] = fields(turn);
    assert.ok(action?.kind === 'single_select');
    assert.deepEqual(action.options.map((option) => [option.label, option.description]), [
      ['Allow', 'Allow this request and continue.'],
      ['Allow for this session', 'Allow this request and remember this choice for this session.'],
      ['Always allow', 'Allow this request and remember this choice for future requests.'],
      ['Allow and remember:', 'Allow this request; Codex remembers this choice as: its own value'],
      ['Deny', 'Decline this request and continue.'],
      ['Cancel', 'Cancel this request.'],
    ]);
    const value = action.options.find((option) => option.label === label)!.value;
    assert.equal(wire(await session.answer(turn, answered(turn, [{ fieldId: action.fieldId, kind: 'single_select', value }]))),
      JSON.stringify({ id: 'message-only', result }));
    await session.settle(turn, ['message-only']);
  }
});

test("a subagent's tool-call prompts the parent turn leaves open get Codex's plain cancel, never the mark of a person's cancel", async (t) => {
  const childTool = (id: string, properties: CodexJsonObject): CodexAppServerInboundMessage => ({ id, method: 'mcpServer/elicitation/request', params: {
    threadId: 'thread-child', turnId: 'turn-child', serverName: 'tickets', mode: 'form', message: 'Run it?',
    requestedSchema: { type: 'object', properties }, _meta: { codex_approval_kind: 'mcp_tool_call', persist: 'session' },
  } });
  const turn = await parentTurn(t, [
    SPAWN_CHILD, childTool('child-tool', {}), childTool('child-tool-form', { reason: text('Reason') }), parentNote('turn-parent', 'parent-note'),
  ]);
  const first = await turn.readUntil(isItemStarted('parent-note'), "the parent's message after the subagent's prompts");
  assert.deepEqual(openedRequestIds(first), ['child-tool']);
  turn.completeParent();
  await turn.read();
  assert.deepEqual(turn.answers(), [
    { id: 'child-tool', result: { action: 'cancel' } },
    { id: 'child-tool-form', result: { action: 'cancel' } },
  ]);
});
