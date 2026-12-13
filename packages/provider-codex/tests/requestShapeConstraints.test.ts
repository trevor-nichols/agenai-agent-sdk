// ------------------------------------------------------------------------------------------------
//                requestShapeConstraints.test.ts - The answer bounds Codex's requests declare, published and kept before any write - Dependencies: requestShapeSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentElicitationAnswer, AgentElicitationField, AgentEvent } from '@agen-ai/agent-protocol';

import { settleWithin } from './support/providerExecutionReader.js';
import { requestShapeSession, wire, type OpenedTurn } from './support/requestShapeSession.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

type Session = Awaited<ReturnType<typeof requestShapeSession>>;

function fields(turn: OpenedTurn): readonly AgentElicitationField[] {
  const request = turn.requests[0];
  assert.ok(request?.requestKind === 'elicitation');
  return request.fields;
}

function choice(field: AgentElicitationField | undefined, label: string): string {
  assert.ok(field?.kind === 'single_select' || field?.kind === 'multi_select');
  return field.options.find((option) => option.label === label)!.value;
}

/** Reads to the wait for a surfaced request, or to the provider's warning when it answers the `server`'s elicitation itself. */
const openedOrAnswered = (server: string) => (event: AgentEvent) =>
  (event.type === 'turn.state_changed' && event.payload.state === 'waiting_for_request')
  || (event.type === 'runtime.warning' && event.payload.message.startsWith(`${server} `));

const answered = (turn: OpenedTurn, answers: readonly AgentElicitationAnswer[]) => ({
  requestKind: 'elicitation' as const, requestId: turn.requests[0]!.requestId, disposition: 'answered' as const, answers,
});

/** The provider's refusal for an answer outside the request's bounds; Codex is written nothing. */
async function refused(session: Session, turn: OpenedTurn, answers: readonly AgentElicitationAnswer[]) {
  const before = session.replies().length;
  const result = await settleWithin(turn.execution.resolveRequest({ resolution: answered(turn, answers) }), 'the refusal');
  assert.equal(session.replies().length, before);
  assert.ok(result.status === 'rejected');
  assert.deepEqual([result.requestState, result.error.code, result.error.category, result.error.recovery],
    ['pending', 'codex_request_answer_invalid', 'invalid_request', { kind: 'retry' }]);
  return result.error.message;
}

// ------------------------------------------------------------------------------------------------
//                Questions That Allow Other
// ------------------------------------------------------------------------------------------------

test("an isOther question takes a freeform answer on its own, and Codex gets its client's None of the above with the note", async (t) => {
  const session = await requestShapeSession(t);
  const turn = await session.open([{ id: 'other-only', method: 'item/tool/requestUserInput', params: { itemId: 'tool-other', questions: [
    { id: 'database', header: 'Database', question: 'Which database?', isOther: true, isSecret: false, options: [
      { label: 'Postgres', description: 'Managed.' }, { label: 'SQLite', description: 'A local file.' },
    ] },
  ] } }]);
  const [database] = fields(turn);
  assert.ok(database?.kind === 'single_select');
  assert.deepEqual([database.allowOther, database.options.map(({ label }) => label)], [true, ['Postgres', 'SQLite']]);
  assert.equal(wire(await session.answer(turn, answered(turn, [{ fieldId: database.fieldId, kind: 'single_select', other: 'MySQL 8' }]))),
    '{"id":"other-only","result":{"answers":{"database":{"answers":["None of the above","user_note: MySQL 8"]}}}}');
  await session.settle(turn, ['other-only']);
});

// ------------------------------------------------------------------------------------------------
//                MCP Modes The Provider Does Not Know
// ------------------------------------------------------------------------------------------------

test("an MCP elicitation in a mode the provider does not know still opens, as its fields or as the answers Codex's client offers, and Codex gets the answer", async (t) => {
  const session = await requestShapeSession(t);
  const schema = { type: 'object', properties: { note: { type: 'string', title: 'Note' } } };
  const shape = (turn: OpenedTurn) => [turn.requests[0]?.prompt, fields(turn).map(({ label, kind }) => [label, kind])];
  const future = await session.open([
    { id: 'future-mode', method: 'mcpServer/elicitation/request', params: {
      serverName: 'bank', mode: 'futureMode', message: 'Confirm it is you.', requestedSchema: schema,
    } },
    { id: 'openai-form', method: 'mcpServer/elicitation/request', params: { serverName: 'app', mode: 'openai/form', message: 'Fill in.', requestedSchema: true } },
    { id: 'modeless', method: 'mcpServer/elicitation/request', params: { serverName: 'notes', message: 'Add a note.', requestedSchema: schema } },
  ]);
  assert.deepEqual(future.events.filter((event) => event.type === 'runtime.warning'), []);
  assert.deepEqual(shape(future), ['bank: Confirm it is you.', [['Note', 'text']]]);
  assert.equal(wire(await session.answer(future, answered(future, [{ fieldId: fields(future)[0]!.fieldId, kind: 'text', value: 'yes' }]))),
    '{"id":"future-mode","result":{"action":"accept","content":{"note":"yes"}}}');

  const opaque = await session.next(future, 'future-mode', openedOrAnswered('app'));
  assert.deepEqual(shape(opaque), ['app: Fill in.', [['Response', 'single_select']]]);
  const action = fields(opaque)[0];
  assert.ok(action?.kind === 'single_select');
  assert.deepEqual(action.options.map(({ label }) => label), ['Allow', 'Deny', 'Cancel']);
  assert.equal(wire(await session.answer(opaque, answered(opaque, [{ fieldId: action.fieldId, kind: 'single_select', value: choice(action, 'Deny') }]))),
    '{"id":"openai-form","result":{"action":"decline"}}');

  const modeless = await session.next(opaque, 'openai-form', openedOrAnswered('notes'));
  assert.deepEqual(shape(modeless), ['notes: Add a note.', [['Note', 'text']]]);
  assert.equal(wire(await session.answer(modeless, { requestKind: 'elicitation', requestId: modeless.requests[0]!.requestId, disposition: 'canceled' })),
    '{"id":"modeless","result":{"action":"cancel"}}');
  await session.settle(modeless, ['modeless']);
  assert.equal(session.replies().length, 3);
});

// ------------------------------------------------------------------------------------------------
//                MCP Form Bounds
// ------------------------------------------------------------------------------------------------

const BOUNDED_FORM = {
  id: 'bounded-form', method: 'mcpServer/elicitation/request', params: {
    serverName: 'deploy', mode: 'form', message: 'Configure the deploy.',
    requestedSchema: { type: 'object', required: ['regions', 'primary', 'name', 'contact', 'launch', 'replicas', 'homepage', 'starts', 'ratio'], properties: {
      regions: { type: 'array', title: 'Regions', minItems: 2, maxItems: 2, items: { type: 'string', enum: ['us', 'eu', 'ap'] } },
      primary: { type: 'array', title: 'Primary', maxItems: 1, items: { anyOf: [{ const: 'us', title: 'US' }, { const: 'eu', title: 'EU' }] } },
      name: { type: 'string', title: 'Name', minLength: 3, maxLength: 8 },
      contact: { type: 'string', title: 'Contact', format: 'email' },
      launch: { type: 'string', title: 'Launch', format: 'date' },
      replicas: { type: 'integer', title: 'Replicas', minimum: 1, maximum: 5 },
      homepage: { type: 'string', title: 'Homepage', format: 'uri' },
      starts: { type: 'string', title: 'Starts', format: 'date-time' },
      ratio: { type: 'number', title: 'Ratio' },
    } },
  },
} as const;

const STARTS = '2028-02-29T23:59:60.5+05:30';
const BOUNDED_FORM_REPLY = JSON.stringify({ id: 'bounded-form', result: { action: 'accept', content: {
  regions: ['us', 'ap'], primary: ['eu'], name: '😀😀', contact: 'ops@example.com', launch: '2028-02-29', replicas: 5,
  homepage: 'https://deploy.example.com/status', starts: STARTS, ratio: 0.25,
} } });

async function openBoundedForm(session: Session) {
  const turn = await session.open([BOUNDED_FORM], openedOrAnswered('deploy'));
  const [regions, primary, name, contact, launch, replicas, homepage, starts, ratio] = fields(turn);
  const valid: readonly AgentElicitationAnswer[] = [
    { fieldId: regions!.fieldId, kind: 'multi_select', values: [choice(regions, 'us'), choice(regions, 'ap')] },
    { fieldId: primary!.fieldId, kind: 'multi_select', values: [choice(primary, 'EU')] },
    // Four UTF-16 code units, as the protocol counts the published maxLength, though only two code points.
    { fieldId: name!.fieldId, kind: 'text', value: '😀😀' },
    { fieldId: contact!.fieldId, kind: 'text', value: 'ops@example.com' },
    { fieldId: launch!.fieldId, kind: 'text', value: '2028-02-29' },
    { fieldId: replicas!.fieldId, kind: 'text', value: '5' },
    { fieldId: homepage!.fieldId, kind: 'text', value: 'https://deploy.example.com/status' },
    { fieldId: starts!.fieldId, kind: 'text', value: STARTS },
    { fieldId: ratio!.fieldId, kind: 'text', value: '0.25' },
  ];
  const replacing = (index: number, answer: AgentElicitationAnswer) => valid.map((entry, at) => at === index ? answer : entry);
  return { turn, regions, primary, name, contact, launch, replicas, homepage, starts, ratio, valid, replacing };
}

test("an MCP form publishes the server's selection and length limits, so a selection beyond maxItems never reaches the server", async (t) => {
  const session = await requestShapeSession(t);
  const { turn, primary, valid, replacing } = await openBoundedForm(session);
  assert.deepEqual(fields(turn).map((field) => [field.label, field.kind,
    field.kind === 'multi_select' ? field.maxSelections : field.kind === 'text' ? field.maxLength : null]), [
    ['Regions', 'multi_select', 2], ['Primary', 'multi_select', 1], ['Name', 'text', 8],
    ['Contact', 'text', 4000], ['Launch', 'text', 4000], ['Replicas', 'text', 4000], ['Homepage', 'text', 4000], ['Starts', 'text', 4000],
    ['Ratio', 'text', 4000],
  ]);
  await assert.rejects(turn.execution.resolveRequest({ resolution: answered(turn, replacing(1, {
    fieldId: primary!.fieldId, kind: 'multi_select', values: [choice(primary, 'US'), choice(primary, 'EU')],
  })) }), /does not match the opened request/u);
  assert.deepEqual(session.replies(), []);
  assert.equal(wire(await session.answer(turn, answered(turn, valid))), BOUNDED_FORM_REPLY);
  await session.settle(turn, ['bounded-form']);
});

test('an answer outside the bounds the protocol cannot carry is refused before any write, and the request stays open for a valid one', async (t) => {
  const session = await requestShapeSession(t);
  const { turn, regions, name, contact, launch, replicas, homepage, starts, ratio, valid, replacing } = await openBoundedForm(session);
  const outOfBounds: readonly (readonly [number, AgentElicitationAnswer])[] = [
    [0, { fieldId: regions!.fieldId, kind: 'multi_select', values: [choice(regions, 'eu')] }],
    [2, { fieldId: name!.fieldId, kind: 'text', value: 'ab' }],
    [3, { fieldId: contact!.fieldId, kind: 'text', value: 'the ops team' }],
    [4, { fieldId: launch!.fieldId, kind: 'text', value: '2026-02-29' }],
    [5, { fieldId: replicas!.fieldId, kind: 'text', value: '0' }],
    [5, { fieldId: replicas!.fieldId, kind: 'text', value: '6' }],
    [5, { fieldId: replicas!.fieldId, kind: 'text', value: '2.5' }],
    [6, { fieldId: homepage!.fieldId, kind: 'text', value: 'deploy.example.com/status' }],
    [7, { fieldId: starts!.fieldId, kind: 'text', value: '2028-02-29T24:00:00Z' }],
    [8, { fieldId: ratio!.fieldId, kind: 'text', value: 'a quarter' }],
  ];
  const messages: string[] = [];
  for (const [index, answer] of outOfBounds) messages.push(await refused(session, turn, replacing(index, answer)));
  assert.deepEqual(messages, [
    'The MCP server accepts exactly 2 selections for this field.',
    'The MCP server accepts between 3 and 8 characters for this field.',
    'The MCP server accepts only a valid email for this field.',
    'The MCP server accepts only a valid date for this field.',
    'The MCP server accepts a number between 1 and 5 for this field.',
    'The MCP server accepts a number between 1 and 5 for this field.',
    'The MCP server accepts only a whole number for this field.',
    'The MCP server accepts only a valid uri for this field.',
    'The MCP server accepts only a valid date-time for this field.',
    'The MCP server accepts only a number for this field.',
  ]);
  assert.equal(wire(await session.answer(turn, answered(turn, valid))), BOUNDED_FORM_REPLY);
  await session.settle(turn, ['bounded-form']);
});
