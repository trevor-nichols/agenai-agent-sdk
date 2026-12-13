import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_PROTOCOL_EVENT_BYTES_LIMIT, type AgentElicitationAnswer } from '@agen-ai/agent-protocol';

import type { CodexJsonObject, CodexJsonValue } from '../src/node/protocol.js';
import { requestShapeSession } from './support/requestShapeSession.js';

const FIELD_KINDS = ['single', 'multi', 'text', 'boolean', 'integer'] as const;
const nativeChoices = Array.from({ length: 101 }, (_, index) => index.toString(36));

/** Each row includes a witness known to satisfy the native schema, independently of provider projection. */
function offered(kind: typeof FIELD_KINDS[number], dense: boolean, required: boolean): {
  schema: CodexJsonObject; answer: CodexJsonValue;
} {
  const values = dense ? nativeChoices : nativeChoices.slice(0, 3);
  switch (kind) {
    case 'single': return { schema: { type: 'string', enum: values.slice(0, 100) }, answer: values[0]! };
    case 'multi': {
      const count = dense && !required ? 101 : 2;
      return { schema: { type: 'array', items: { type: 'string', enum: values }, minItems: count, maxItems: count }, answer: values.slice(0, count) };
    }
    case 'text': return { schema: { type: 'string', minLength: 2, maxLength: 4 }, answer: 'done' };
    case 'boolean': return { schema: { type: 'boolean' }, answer: false };
    case 'integer': return { schema: { type: 'integer', minimum: 1, maximum: 3 }, answer: 2 };
  }
}

for (const kind of FIELD_KINDS) {
  test(`MCP form matrix carries a native-valid ${kind} answer through count and byte limits`, async (t) => {
    const session = await requestShapeSession(t);
    let cases = 0;
    for (const count of [1, 16, 17, 20]) {
      for (const dense of [false, true]) {
        for (const role of ['required', 'optional', 'mixed'] as const) {
          const id = `${kind}-${count}-${dense}-${role}`;
          const rows = Array.from({ length: count }, (_, index) => {
            const label = String.fromCharCode('A'.charCodeAt(0) + index);
            const name = `field-${label}`;
            const required = role === 'required' || (role === 'mixed' && index % 2 === 1);
            return { label, name, required, ...offered(kind, dense, required) };
          });
          const schema = {
            type: 'object', required: rows.filter((row) => row.required).map((row) => row.name),
            properties: Object.fromEntries(rows.map((row) => [row.name, { title: row.label, ...row.schema }])),
          };
          const replyCount = session.replies().length;
          const turn = await session.open([{ id, method: 'mcpServer/elicitation/request', params: {
            serverName: 'matrix', mode: 'form', message: 'Supply the required fields.', requestedSchema: schema,
          } }]);
          const request = turn.requests[0];
          assert.ok(request?.requestKind === 'elicitation', id);
          const opening = turn.events.findIndex((event) => event.type === 'request.opened');
          assert.ok(Buffer.byteLength(JSON.stringify(turn.events[opening])) <= AGENT_PROTOCOL_EVENT_BYTES_LIMIT, id);
          assert.equal(session.replies().length, replyCount, id);

          const missing = new Map(rows.filter((row) => row.required).map((row) => [row.name, row.answer]));
          const answers: AgentElicitationAnswer[] = [];
          const additional = request.fields.find((field) => field.label === 'Additional answers');
          for (const field of request.fields) {
            const row = rows.find((candidate) => candidate.label === field.label);
            if (!row?.required) continue;
            missing.delete(row.name);
            if (field.kind === 'single_select') {
              const option = field.options.find((entry) => entry.label === row.answer);
              assert.ok(option, id);
              answers.push({ kind: field.kind, fieldId: field.fieldId, value: option.value });
            } else if (field.kind === 'multi_select') {
              assert.ok(Array.isArray(row.answer), id);
              answers.push({ kind: field.kind, fieldId: field.fieldId, values: row.answer.map((value) => {
                const option = field.options.find((entry) => entry.label === value);
                assert.ok(option, id);
                return option.value;
              }) });
            } else if (field.kind === 'boolean') {
              assert.equal(typeof row.answer, 'boolean');
              answers.push({ kind: field.kind, fieldId: field.fieldId, value: row.answer === true });
            } else if (field.kind === 'text') {
              answers.push({ kind: 'text', fieldId: field.fieldId, value: String(row.answer) });
            } else assert.fail(`${id}: unexpected ${field.kind} field`);
          }
          if (count > 16 || missing.size > 0) {
            assert.ok(additional?.kind === 'text', id);
            assert.equal(request.fields.at(-1)?.fieldId, additional.fieldId, id);
            assert.ok(turn.events.slice(0, opening).some((event) => event.type === 'runtime.warning'
              && event.payload.code === 'codex_request_display_changed' && event.payload.message.includes('additional_answers')), id);
            const json = JSON.stringify(Object.fromEntries(missing));
            assert.ok(json.length <= additional.maxLength, id);
            answers.push({ kind: 'text', fieldId: additional.fieldId, value: json });
          }
          if (role === 'optional' && kind === 'multi' && dense && count <= 16) {
            assert.ok(request.fields.some((field) => field.kind === 'single_select'
              && field.options.some((option) => option.label === 'Submit without answers')), id);
          }
          const expected = Object.fromEntries(rows.filter((row) => row.required).map((row) => [row.name, row.answer]));
          assert.deepEqual(await session.answer(turn, { requestKind: 'elicitation', requestId: request.requestId,
            disposition: 'answered', answers }), { id, result: { action: 'accept', content: expected } }, id);
          await session.settle(turn, [id]);
          cases++;
        }
      }
    }
    assert.equal(cases, 24);
  });
}

test('a protected choice in the additional answers field is selectable by its public alias', async (t) => {
  const value = 'test-value-0000-mcp-overflow-secret';
  const session = await requestShapeSession(t, {
    extraSecretValues: [value],
    displayPolicy: (text, { field }) => field === 'description' ? 'Rewritten prose.' : text,
  });
  const id = 'overflow-protected-choice';
  const direct = Array.from({ length: 15 }, (_, index) => `direct_${index}`);
  const turn = await session.open([{ id, method: 'mcpServer/elicitation/request', params: {
    serverName: 'matrix', mode: 'form', message: 'Supply the required fields.',
    requestedSchema: { type: 'object', required: [...direct, 'team', 'teams'], properties: {
      ...Object.fromEntries(direct.map((key) => [key, { type: 'boolean' }])),
      team: { type: 'string', enum: [value, 'public'] },
      teams: { type: 'array', items: { type: 'string', enum: [value, 'public'] }, minItems: 2 },
    } },
  } }]);
  const request = turn.requests[0];
  assert.ok(request?.requestKind === 'elicitation');
  const field = request.fields.at(-1);
  assert.ok(field?.kind === 'text' && field.description && field.label === 'Additional answers');
  assert.equal(JSON.stringify(turn.events).includes(value), false);
  const choices = (key: string) => {
    const line = field.description!.split('\n').find((line) => line.startsWith(`"${key}" values: `));
    const options = line && JSON.parse(line.slice(line.indexOf('['))) as string[];
    assert.ok(options && options.length === 2);
    assert.equal(options[1], 'public');
    return options;
  };
  const [team] = choices('team');
  const teams = choices('teams');
  assert.deepEqual(await session.answer(turn, { requestKind: 'elicitation', requestId: request.requestId,
    disposition: 'answered', answers: [
      ...request.fields.slice(0, -1).map((field) => ({ fieldId: field.fieldId, kind: 'boolean' as const, value: false })),
      { fieldId: field.fieldId, kind: 'text', value: JSON.stringify({ team, teams }) },
    ],
  }), { id, result: { action: 'accept', content: {
    ...Object.fromEntries(direct.map((key) => [key, false])), team: value, teams: [value, 'public'],
  } } });
  await session.settle(turn, [id]);
});

test('additional answers aliases ended prefixes in property names and choice values', async (t) => {
  const secret = 'test-value-0000-overflow-prefix-0123456789';
  const prefix = secret.slice(0, -1);
  const name = `delivery-${prefix}`;
  const session = await requestShapeSession(t, { extraSecretValues: [secret] });
  const id = 'overflow-prefix';
  const direct = Object.fromEntries(Array.from({ length: 15 }, (_, index) => [`check_${index}`, { type: 'boolean' }]));
  const properties: CodexJsonObject = { ...direct, [name]: { type: 'string', oneOf: [{ const: prefix, title: 'Postal mail' }] },
    confirmed: { type: 'boolean' } };
  const turn = await session.open([{ id, method: 'mcpServer/elicitation/request', params: {
    serverName: 'matrix', mode: 'form', message: 'Supply the required fields.',
    requestedSchema: { type: 'object', required: Object.keys(properties), properties },
  } }]);
  const request = turn.requests[0];
  assert.ok(request?.requestKind === 'elicitation');
  const additional = request.fields.at(-1);
  assert.ok(additional?.kind === 'text' && additional.description);
  assert.equal(JSON.stringify(turn.events).includes(prefix), false);
  const options = additional.description.split('\n').find((line) => line.endsWith('Postal mail"'));
  const match = options?.match(/^"([^"]+)" option "([^"]+)": "Postal mail"$/u);
  assert.ok(match);
  const [, key, choice] = match;
  assert.ok(key && choice && key !== name && choice !== prefix);
  assert.deepEqual(await session.answer(turn, { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
    answers: [
      ...request.fields.slice(0, -1).map((field) => ({ kind: 'boolean' as const, fieldId: field.fieldId, value: true })),
      { kind: 'text', fieldId: additional.fieldId, value: JSON.stringify({ [key]: choice, confirmed: true }) },
    ] }), { id, result: { action: 'accept', content: {
    ...Object.fromEntries(Object.keys(direct).map((key) => [key, true])), [name]: prefix, confirmed: true,
  } } });
  await session.settle(turn, [id]);
});

test('additional answers preserves overflow questions and native labels and names omitted wording before opening', async (t) => {
  const session = await requestShapeSession(t, {
    displayPolicy: (text, { field }) => field === 'label' && text === 'Via e-mail (rewritten)' ? 'By e-mail' : text,
  });
  const direct = Object.fromEntries(Array.from({ length: 15 }, (_, index) => [`check_${index}`, { type: 'boolean' }]));
  const title = 'Choose a delivery method';
  const rows = [
    { id: 'overflow-wording', title, description: 'How should we send your statement?', email: 'Via e-mail', shownEmail: 'Via e-mail',
      marks: [] },
    { id: 'overflow-wording-long', title: title.repeat(10), description: 'How should we send your statement?',
      email: 'Via e-mail'.repeat(24), shownEmail: 'Via e-mail'.repeat(24), marks: [] },
    { id: 'overflow-wording-bounded', title, description: 'Wordy context. '.repeat(126), email: 'Via e-mail (rewritten)', shownEmail: 'By e-mail',
      marks: ['requestedSchema.properties[15].options[0].label', 'requestedSchema.properties[15].description'] },
  ];
  for (const row of rows) {
    const properties = { ...direct, delivery: { type: 'string', title: row.title, description: row.description,
      oneOf: [{ const: 'a', title: row.email }, { const: 'b', title: 'Via postal mail' }] }, confirmed: { type: 'boolean' } };
    const replies = session.replies().length;
    const turn = await session.open([{ id: row.id, method: 'mcpServer/elicitation/request', params: {
      serverName: 'matrix', mode: 'form', message: 'Supply the required fields.',
      requestedSchema: { type: 'object', required: Object.keys(properties), properties },
    } }]);
    const request = turn.requests[0];
    assert.ok(request?.requestKind === 'elicitation');
    const additional = request.fields.at(-1);
    assert.ok(additional?.kind === 'text' && additional.description);
    const wording = [
      `"delivery" title: "${row.title}"`,
      `"delivery" option "a": "${row.shownEmail}"`,
      '"delivery" option "b": "Via postal mail"',
    ];
    const bounded = row.marks.length > 0;
    const lines = additional.description.split('\n');
    for (const line of wording) assert.ok(lines.includes(line), row.id);
    assert.equal(lines.includes(`"delivery" description: ${JSON.stringify(row.description)}`), !bounded, row.id);
    const opened = turn.events.findIndex((event) => event.type === 'request.opened');
    const mark = turn.events.slice(0, opened).find((event) => event.type === 'runtime.warning'
      && event.payload.code === 'codex_request_display_changed');
    assert.ok(mark?.type === 'runtime.warning');
    assert.equal(mark.payload.message, `Codex request ${request.requestId} has altered or truncated display fields (${[
      ...row.marks.slice(0, 1), 'additional_answers', ...row.marks.slice(1),
    ].join(', ')}).`);
    assert.equal(session.replies().length, replies);
    assert.deepEqual(await session.answer(turn, { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
      answers: [
        ...request.fields.slice(0, -1).map((field) => ({ kind: 'boolean' as const, fieldId: field.fieldId, value: true })),
        { kind: 'text', fieldId: additional.fieldId, value: '{"delivery":"b","confirmed":true}' },
      ] }), { id: row.id, result: { action: 'accept', content: {
      ...Object.fromEntries(Object.keys(direct).map((key) => [key, true])), delivery: 'b', confirmed: true,
    } } });
    await session.settle(turn, [row.id]);
  }
  assert.equal(rows.length, 3);
});
