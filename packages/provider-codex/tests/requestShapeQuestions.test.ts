// ------------------------------------------------------------------------------------------------
//                requestShapeQuestions.test.ts - Codex's questions shown as asked and answered with Codex's own values - Dependencies: requestShapeSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentElicitationAnswer, AgentElicitationField, AgentEvent } from '@agen-ai/agent-protocol';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import type { CodexJsonObject } from '../src/node/protocol.js';
import { requestShapeSession, wire, type NativeRequest, type OpenedTurn } from './support/requestShapeSession.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

const userInput = (id: string, questions: readonly CodexJsonObject[]): NativeRequest => ({
  id, method: 'item/tool/requestUserInput', params: { itemId: `tool-${id}`, isBlocking: true, questions },
});

const question = (id: string, text: string, fields: CodexJsonObject = {}): CodexJsonObject => ({
  id, header: id, question: text, isOther: false, isSecret: false, options: null, ...fields,
});

/** Non-idempotent: display text shows the marker once per application; identities are never rewritten. */
const MARKER_POLICY: ProviderDisplayPolicy = (value, { kind }) => kind === 'identity' ? value : `⟦${value}⟧`;

function fields(turn: OpenedTurn): readonly AgentElicitationField[] {
  const request = turn.requests[0];
  assert.ok(request?.requestKind === 'elicitation');
  return request.fields;
}

function choice(field: AgentElicitationField | undefined, label: string): string {
  assert.ok(field?.kind === 'single_select');
  return field.options.find((option) => option.label === label)!.value;
}

const warnings = (turn: OpenedTurn) => turn.events.flatMap((event) => event.type === 'runtime.warning' ? [event.payload.code] : []);

async function answer(session: Awaited<ReturnType<typeof requestShapeSession>>, turn: OpenedTurn, answers: readonly AgentElicitationAnswer[]) {
  return wire(await session.answer(turn, {
    requestKind: 'elicitation', requestId: turn.requests[0]!.requestId, disposition: 'answered', answers,
  }));
}

// ------------------------------------------------------------------------------------------------
//                Display And Value
// ------------------------------------------------------------------------------------------------

test("a question shows Codex's multiline text and option descriptions exactly, and Codex gets the option it offered", async (t) => {
  const session = await requestShapeSession(t);
  const request = userInput('database-question', [
    question('database', '  Which database?\n', { isOther: true, options: [
      { label: '  Postgres\n  (managed)\n', description: '\tRuns on the shared cluster.\n' },
      { label: 'SQLite', description: 'A local file.' },
    ] }),
    question('region', '', { header: 'Region' }),
  ]);
  const turn = await session.open([request]);
  const [database, region] = fields(turn);
  assert.deepEqual(fields(turn).map((field) => [field.label, field.kind, field.sensitivity]), [
    ['  Which database?\n', 'single_select', 'ordinary'],
    ['Region', 'text', 'ordinary'],
  ]);
  assert.ok(database?.kind === 'single_select');
  assert.deepEqual(database.options.map(({ label, description }) => [label, description]), [
    ['  Postgres\n  (managed)\n', '\tRuns on the shared cluster.\n'],
    ['SQLite', 'A local file.'],
  ]);
  assert.equal(database.allowOther, true);
  assert.equal(await answer(session, turn, [
    { fieldId: database.fieldId, kind: 'single_select', value: choice(database, '  Postgres\n  (managed)\n') },
    { fieldId: region!.fieldId, kind: 'text', value: 'eu-west' },
  ]), JSON.stringify({ id: 'database-question', result: { answers: {
    database: { answers: ['  Postgres\n  (managed)\n'] },
    region: { answers: ['user_note: eu-west'] },
  } } }));
  await session.settle(turn, ['database-question']);
});

test("with a display policy a question shows the policy's text once, and Codex still gets the option it offered", async (t) => {
  const session = await requestShapeSession(t, { displayPolicy: MARKER_POLICY });
  const request = userInput('marked-question', [
    question('database', 'Which database?', { options: [{ label: 'Postgres', description: 'Managed.' }] }),
  ]);
  const turn = await session.open([request]);
  const [database] = fields(turn);
  assert.ok(database?.kind === 'single_select');
  assert.deepEqual([database.label, database.options.map(({ label, description }) => [label, description])], [
    '⟦Which database?⟧', [['⟦Postgres⟧', '⟦Managed.⟧']],
  ]);
  assert.equal(await answer(session, turn, [
    { fieldId: database.fieldId, kind: 'single_select', value: choice(database, '⟦Postgres⟧') },
  ]), '{"id":"marked-question","result":{"answers":{"database":{"answers":["Postgres"]}}}}');
  await session.settle(turn, ['marked-question']);
});

test("an MCP form shows the server's message, titles, descriptions and choice titles exactly, and the server gets its own value", async (t) => {
  const session = await requestShapeSession(t);
  const turn = await session.open([{ id: 'ticket-form', method: 'mcpServer/elicitation/request', params: {
    serverName: 'tickets', mode: 'form', message: '  Create the ticket?\n',
    requestedSchema: { type: 'object', required: ['team'], properties: {
      team: { type: 'string', title: '  Team\n', description: '\tWho owns it.\n', oneOf: [
        { const: 'core', title: '  Core\n  platform\n' }, { const: 'web', title: 'Web' },
      ] },
    } },
  } }]);
  assert.equal(turn.requests[0]?.prompt, 'tickets:   Create the ticket?\n');
  const [team] = fields(turn);
  assert.ok(team?.kind === 'single_select');
  assert.deepEqual([team.label, team.description, team.options.map(({ label }) => label)], [
    '  Team\n', '\tWho owns it.\n', ['  Core\n  platform\n', 'Web'],
  ]);
  assert.equal(await answer(session, turn, [{ fieldId: team.fieldId, kind: 'single_select', value: choice(team, '  Core\n  platform\n') }]),
    '{"id":"ticket-form","result":{"action":"accept","content":{"team":"core"}}}');
  await session.settle(turn, ['ticket-form']);
});

test('an option whose label shows nothing is still offered by its position, and Codex gets its own value', async (t) => {
  const session = await requestShapeSession(t, { displayPolicy: (value, { kind }) => kind === 'identity' || value !== 'internal' ? value : '' });
  const asked = await session.open([userInput('blank-labels', [question('database', 'Which database?', { options: [
    { label: '', description: '' }, { label: 'internal', description: 'Hidden by policy.' }, { label: 'SQLite', description: 'A local file.' },
  ] })])]);
  const [database] = fields(asked);
  assert.ok(database?.kind === 'single_select');
  assert.deepEqual(database.options.map(({ label }) => label), ['Option 1', 'Option 2', 'SQLite']);
  assert.equal(await answer(session, asked, [{ fieldId: database.fieldId, kind: 'single_select', value: choice(database, 'Option 2') }]),
    '{"id":"blank-labels","result":{"answers":{"database":{"answers":["internal"]}}}}');
  await session.settle(asked, ['blank-labels']);

  const form = await session.open([{ id: 'blank-choices', method: 'mcpServer/elicitation/request', params: {
    serverName: 'tickets', mode: 'form', message: 'Which team?',
    requestedSchema: { type: 'object', required: ['team'], properties: {
      team: { type: 'string', title: 'Team', oneOf: [{ const: 'core', title: 'internal' }, { const: 'web', title: 'Web' }] },
    } },
  } }]);
  const [team] = fields(form);
  assert.ok(team?.kind === 'single_select');
  assert.deepEqual(team.options.map(({ label }) => label), ['Option 1', 'Web']);
  assert.equal(await answer(session, form, [{ fieldId: team.fieldId, kind: 'single_select', value: choice(team, 'Option 1') }]),
    '{"id":"blank-choices","result":{"action":"accept","content":{"team":"core"}}}');
  await session.settle(form, ['blank-choices']);
});

test('choices and fields beyond what one request carries are reported once, and every offered choice answers with its own value', async (t) => {
  const session = await requestShapeSession(t);
  const many = Array.from({ length: 101 }, (_, index) => `choice-${index + 1}`);
  const asked = await session.open([userInput('many-options', [question('pick', 'Pick one.', { options: many.map((label) => ({ label, description: '' })) })])]);
  const [pick] = fields(asked);
  assert.ok(pick?.kind === 'single_select');
  assert.deepEqual([pick.options.length, pick.options.at(-1)?.label, warnings(asked)], [100, 'choice-100', ['codex_request_choices_limited']]);
  assert.equal(await answer(session, asked, [{ fieldId: pick.fieldId, kind: 'single_select', value: choice(pick, 'choice-100') }]),
    '{"id":"many-options","result":{"answers":{"pick":{"answers":["choice-100"]}}}}');
  await session.settle(asked, ['many-options']);

  for (const [id, properties] of [
    ['many-choices', { team: { type: 'string', title: 'Team', enum: many } }],
    ['many-fields', { team: { type: 'string', title: 'Team', enum: many.slice(0, 100) },
      ...Object.fromEntries(Array.from({ length: 16 }, (_, index) => [`note_${index}`, { type: 'string', title: `Note ${index}` }])) }],
  ] as const) {
    const form = await session.open([{ id, method: 'mcpServer/elicitation/request', params: {
      serverName: 'tickets', mode: 'form', message: 'Fill in.', requestedSchema: { type: 'object', required: ['team'], properties },
    } }]);
    const [team] = fields(form);
    assert.ok(team?.kind === 'single_select');
    assert.deepEqual([team.options.length, fields(form).length, warnings(form)], id === 'many-fields'
      ? [100, 16, ['codex_request_display_changed', 'codex_request_choices_limited']]
      : [100, 1, ['codex_request_choices_limited']]);
    assert.equal(await answer(session, form, [{ fieldId: team.fieldId, kind: 'single_select', value: choice(team, 'choice-100') }]),
      `{"id":"${id}","result":{"action":"accept","content":{"team":"choice-100"}}}`);
    await session.settle(form, [id]);
  }
});

// ------------------------------------------------------------------------------------------------
//                Secret Questions
// ------------------------------------------------------------------------------------------------

test('a secret question is a sensitive field the instance declares, and Codex gets the answer the member typed', async (t) => {
  const session = await requestShapeSession(t);
  const elicitation = session.capabilities.requests.elicitation;
  assert.equal(elicitation.kind === 'supported' && elicitation.sensitiveFields, true);
  const request = userInput('secret-question', [question('token', 'Paste the deploy token', { isSecret: true })]);
  const turn = await session.open([request]);
  const [token] = fields(turn);
  assert.deepEqual(token && [token.label, token.kind, token.sensitivity, token.required], ['Paste the deploy token', 'text', 'sensitive', false]);
  assert.equal(await answer(session, turn, [{ fieldId: token!.fieldId, kind: 'text', value: 'synthetic-token-value' }]),
    '{"id":"secret-question","result":{"answers":{"token":{"answers":["user_note: synthetic-token-value"]}}}}');
  await session.settle(turn, ['secret-question']);
});

// ------------------------------------------------------------------------------------------------
//                More Questions Than A Request Carries
// ------------------------------------------------------------------------------------------------

/** Reads to the wait for the surfaced request, or to the provider's warning when it answers Codex itself. */
const surfacedOrAnswered = (event: AgentEvent) =>
  (event.type === 'turn.state_changed' && event.payload.state === 'waiting_for_request')
  || (event.type === 'runtime.warning' && /the provider (?:answered|declined)/u.test(event.payload.message));

test("a question left unanswered gets Codex's own empty answer, as Codex's client sends a question the person skipped", async (t) => {
  const session = await requestShapeSession(t);
  const turn = await session.open([userInput('skipped', [question('scope', 'Which package?'), question('reason', 'Why?')])]);
  const [scope, reason] = fields(turn);
  assert.deepEqual([scope?.required, reason?.required], [false, false]);
  assert.equal(await answer(session, turn, [{ fieldId: reason!.fieldId, kind: 'text', value: 'A flaky test.' }]),
    '{"id":"skipped","result":{"answers":{"scope":{"answers":[]},"reason":{"answers":["user_note: A flaky test."]}}}}');
  await session.settle(turn, ['skipped']);
});

test("more questions than one request can carry: the first sixteen are asked, and the rest get Codex's own empty answer, never in place of one given", async (t) => {
  const session = await requestShapeSession(t);
  const request = userInput('many-questions', [
    ...Array.from({ length: 17 }, (_, index) => question(`q${index}`, `Question ${index}?`)), question('q3', 'Question 3 again?'),
  ]);
  const turn = await session.open([request], surfacedOrAnswered);
  const asked = fields(turn);
  assert.deepEqual(asked.map(({ label, required }) => [label, required]),
    Array.from({ length: 16 }, (_, index) => [`Question ${index}?`, false]));
  assert.deepEqual(warnings(turn), ['codex_request_choices_limited']);
  assert.equal(await answer(session, turn, [{ fieldId: asked[3]!.fieldId, kind: 'text', value: 'Three' }]), JSON.stringify({
    id: 'many-questions', result: { answers: Object.fromEntries(Array.from({ length: 17 }, (_, index) =>
      [`q${index}`, { answers: index === 3 ? ['user_note: Three'] : [] }])) },
  }));
  await session.settle(turn, ['many-questions']);
});

test("questions that share an id are each asked, and Codex gets the last one's answer, as its own client keys answers by id", async (t) => {
  const session = await requestShapeSession(t);
  const request = userInput('shared-id', [question('region', 'Which region?'), question('size', 'Which size?'), question('region', 'Which backup region?')]);
  for (const [answered, reply] of [
    [[0, 2], '{"region":{"answers":["user_note: us-east"]},"size":{"answers":[]}}'],
    [[0], '{"region":{"answers":[]},"size":{"answers":[]}}'],
  ] as const) {
    const turn = await session.open([request], surfacedOrAnswered);
    const asked = fields(turn);
    assert.deepEqual(asked.map(({ label }) => label), ['Which region?', 'Which size?', 'Which backup region?']);
    assert.equal(new Set(asked.map(({ fieldId }) => fieldId)).size, 3);
    assert.deepEqual(warnings(turn), ['codex_request_question_ids_shared']);
    const values = ['eu-west', 'small', 'us-east'];
    assert.equal(await answer(session, turn, answered.map((index) => ({ fieldId: asked[index]!.fieldId, kind: 'text', value: values[index]! }))),
      `{"id":"shared-id","result":{"answers":${reply}}}`);
    await session.settle(turn, ['shared-id']);
  }
});
