// ------------------------------------------------------------------------------------------------
//                requestsElicitation.test.ts - Every MCP elicitation field reaches the application intact
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AGENT_ELICITATION_OPTIONS_MAX_LENGTH, parseAgentTurnId,
  type AgentElicitationAnswer, type AgentElicitationField, type AgentRequest, type AgentRequestResolution,
} from '@agen-ai/agent-protocol';

import { approve, runTestTurn } from './support/harness.js';
import { mutate, withFixture } from './support/requestsFixtures.js';

type Answer = Record<string, unknown> & { kind: string };

function withSchema(schema: Record<string, unknown>) {
  return mutate('mcp', ({ events }) => { events.find((event) => event.kind === 'elicitation')!.request.requestedSchema = schema; });
}

/** Answers each field by its label; select answers name choices by label and send their values. */
function answerByLabel(values: Record<string, unknown>) {
  return (request: AgentRequest): AgentRequestResolution | undefined => {
    if (request.requestKind === 'approval') return approve('allow-once')(request);
    const value = (field: AgentElicitationField, label: string) => (field as unknown as { options: { value: string; label: string }[] }).options
      .find((option) => option.label === label)!.value;
    return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
      answers: request.fields.filter((field) => Object.hasOwn(values, field.label)).map((field): Answer => {
        const given = values[field.label];
        if (field.kind === 'single_select') return { fieldId: field.fieldId, kind: field.kind, value: value(field, given as string) };
        if (field.kind === 'multi_select') return { fieldId: field.fieldId, kind: field.kind, values: (given as string[]).map((label) => value(field, label)) };
        return field.kind === 'boolean' ? { fieldId: field.fieldId, kind: field.kind, value: given } : { fieldId: field.fieldId, kind: 'text', value: given };
      }) } as never;
  };
}

const elicitationOf = (requests: readonly AgentRequest[]) => requests.find((request) => request.requestKind === 'elicitation') as
  Extract<AgentRequest, { requestKind: 'elicitation' }>;

test('MCP elicitation keeps each field\'s optionality and returns Claude\'s ElicitationResult', { timeout: 20_000 }, async (t) => {
  const { sdk, session } = await withFixture(t, 'mcp');
  const turn = await runTestTurn(session as never, 'Use MCP.', answerByLabel({ Name: 'Ada', Loud: true }));
  assert.deepEqual(elicitationOf(turn.requests).fields.map((field) => [field.kind, field.label, field.required]),
    [['text', 'Name', true], ['boolean', 'Loud', false]]);
  assert.deepEqual(sdk.received.elicitationReplies, [{ action: 'accept', content: { name: 'Ada', loud: true } }]);
  const mcp = turn.events.filter((event) => event.type === 'item.completed' && (event.payload as { itemKind: string }).itemKind === 'mcp_tool_call');
  assert.deepEqual(mcp.map((event) => (event.payload as { details: { serverName: string } }).details.serverName), ['spike-echo', 'caller-echo', 'spike-echo']);
  await session.close({ reason: 'shutdown' });
});

test('every MCP field type keeps its choices, constraints and reply shape', { timeout: 20_000 }, async (t) => {
  const fixture = withSchema({ type: 'object', required: ['name', 'color', 'tags'], properties: {
    name: { type: 'string', title: 'Name', description: 'Your display name' },
    color: { type: 'string', title: 'Color', oneOf: [{ const: '#f00', title: 'Red' }, { const: '#00f', title: 'Blue' }] },
    size: { type: 'string', title: 'Size', enum: ['s', 'm', 'l'], enumNames: ['Small', 'Medium', 'Large'] },
    tags: { type: 'array', title: 'Tags', minItems: 1, maxItems: 2,
      items: { anyOf: [{ const: 'a', title: 'Alpha' }, { const: 'b', title: 'Beta' }, { const: 'c', title: 'Gamma' }] } },
    flavors: { type: 'array', title: 'Flavors', items: { type: 'string', enum: ['vanilla', 'mint'] } },
    loud: { type: 'boolean', title: 'Loud' },
    count: { type: 'integer', title: 'Count', minimum: 1, maximum: 5 },
    ratio: { type: 'number', title: 'Ratio' },
    email: { type: 'string', title: 'Email', format: 'email' },
  } });
  const { sdk, session } = await withFixture(t, fixture);
  const turn = await runTestTurn(session as never, 'Use MCP.', answerByLabel({
    Name: 'Ada', Color: 'Blue', Size: 'Medium', Tags: ['Alpha', 'Gamma'], Flavors: ['mint'], Loud: true, Count: '3', Ratio: '0.5', Email: 'ada@example.com',
  }));
  const fields = elicitationOf(turn.requests).fields as unknown as Record<string, any>[];
  assert.deepEqual(fields.map((field) => [field.kind, field.label, field.required]), [
    ['text', 'Name', true], ['single_select', 'Color', true], ['single_select', 'Size', false], ['multi_select', 'Tags', true],
    ['multi_select', 'Flavors', false], ['boolean', 'Loud', false], ['text', 'Count', false], ['text', 'Ratio', false], ['text', 'Email', false],
  ]);
  assert.deepEqual(fields[1]!.options, [{ value: '#f00', label: 'Red' }, { value: '#00f', label: 'Blue' }]);
  assert.deepEqual(fields[2]!.options.map((option: { label: string }) => option.label), ['Small', 'Medium', 'Large']);
  assert.equal(fields[3]!.maxSelections, 2);
  assert.equal(fields[3]!.description, 'Select at least 1 item\nSelect at most 2 items');
  assert.equal(fields[6]!.description, 'Must be an integer between 1 and 5');
  assert.equal(fields[7]!.description, 'Must be a number');
  assert.equal(fields[8]!.description, 'Must be a valid email address, e.g. user@example.com');
  assert.deepEqual(sdk.received.elicitationReplies, [{ action: 'accept', content: {
    name: 'Ada', color: '#00f', size: 'm', tags: ['a', 'c'], flavors: ['mint'], loud: true, count: 3, ratio: 0.5, email: 'ada@example.com',
  } }]);
  await session.close({ reason: 'shutdown' });
});

test('enum values that are not valid choice values still open, with labels through the policy, and map back exactly', { timeout: 20_000 }, async (t) => {
  const long = 'x'.repeat(200);
  const fixture = withSchema({ type: 'object', required: ['choice'], properties: {
    choice: { type: 'string', title: 'Choice', enum: [' padded ', long, 'dup', 'dup', 'plain'], enumNames: ['Padded', 'Long', 'Dup one', 'Dup two', 'Hidden'] },
  } });
  const { sdk, session } = await withFixture(t, fixture, {
    displayPolicy: (value, context) => (context.field !== 'elicitation.option' ? value : value === 'Hidden' ? undefined : `«${value}»`),
  });
  const turn = await runTestTurn(session as never, 'Use MCP.', answerByLabel({ Choice: '«Padded»' }));
  const field = elicitationOf(turn.requests).fields[0] as unknown as { options: { value: string; label: string }[] };
  assert.deepEqual(field.options, [
    { value: 'option-1', label: '«Padded»' }, { value: 'option-2', label: '«Long»' }, { value: 'dup', label: '«Dup one»' },
    { value: 'option-4', label: '«Dup two»' }, { value: 'plain', label: 'Option 5' },
  ]);
  assert.deepEqual(sdk.received.elicitationReplies, [{ action: 'accept', content: { choice: ' padded ' } }]);
  await session.close({ reason: 'shutdown' });
});

test('an answer that breaks Claude\'s field rule is refused with Claude\'s message and the form stays open', { timeout: 20_000 }, async (t) => {
  const fixture = withSchema({ type: 'object', required: ['count'], properties: { count: { type: 'integer', title: 'Count', minimum: 1, maximum: 5 } } });
  const { sdk, session } = await withFixture(t, fixture);
  const execution = (session as unknown as { startTurn: (input: unknown) => {
    outputs: AsyncIterable<{ kind: string; event?: { type: string; payload: { request: AgentRequest } } }>;
    resolveRequest: (input: { resolution: AgentRequestResolution }) => Promise<Record<string, any>> } })
    .startTurn({ turnId: parseAgentTurnId('turn-1'), interactionMode: 'default', parts: [{ type: 'text', text: 'Use MCP.' }] });
  const receipts: Record<string, any>[] = [];
  for await (const output of execution.outputs) {
    if (output.event?.type !== 'request.opened') continue;
    const request = output.event.payload.request;
    if (request.requestKind === 'approval') { void execution.resolveRequest({ resolution: approve('allow-once')(request)! }); continue; }
    const answer = (value: string) => ({ requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
      answers: [{ fieldId: request.fields[0]!.fieldId, kind: 'text', value }] }) as never;
    receipts.push(await execution.resolveRequest({ resolution: answer('9') }), await execution.resolveRequest({ resolution: answer('3') }));
  }
  assert.equal(receipts[0]!.status, 'rejected');
  assert.equal(receipts[0]!.requestState, 'pending');
  assert.match(receipts[0]!.error.message, /Count: Must be an integer between 1 and 5/u);
  assert.equal(receipts[1]!.status, 'delivered');
  assert.deepEqual(sdk.received.elicitationReplies, [{ action: 'accept', content: { count: 3 } }]);
  await session.close({ reason: 'shutdown' });
});

test('properties past the field limit are one JSON field whose values are checked against each native schema, with Claude\'s messages', { timeout: 20_000 }, async (t) => {
  const filler = Object.fromEntries(Array.from({ length: 15 }, (_, index) => [`f${index + 1}`, { type: 'string', title: `F${index + 1}` }]));
  const fixture = withSchema({ type: 'object', properties: { ...filler,
    count: { type: 'integer', minimum: 1, maximum: 5 }, color: { type: 'string', oneOf: [{ const: '#f00', title: 'Red' }, { const: '#00f', title: 'Blue' }] },
    tags: { type: 'array', minItems: 1, items: { enum: ['a', 'b'] } }, loud: { type: 'boolean' }, email: { type: 'string', format: 'email' },
  } });
  const { sdk, session } = await withFixture(t, fixture);
  const execution = session.startTurn({ turnId: parseAgentTurnId('turn-1'), interactionMode: 'default', parts: [{ type: 'text', text: 'Use MCP.' }] });
  const errors: string[] = [];
  const valid = { count: 3, color: '#00f', tags: ['a'], loud: true, email: 'ada@example.com' };
  for await (const output of execution.outputs) {
    if (output.kind !== 'event' || output.event.type !== 'request.opened') continue;
    const { request } = output.event.payload;
    if (request.requestKind === 'approval') {
      await execution.resolveRequest({ resolution: approve('allow-once')(request)! });
      continue;
    }
    const rest = request.fields.at(-1)!;
    assert.equal(rest.label, 'More fields');
    for (const value of [{ count: 9 }, { color: '#0f0' }, { tags: [] }, { tags: ['z'] }, { loud: 'yes' }, { email: 'nope' }, { count: 2.5 }]) {
      const receipt = await execution.resolveRequest({ resolution: choose(request, { fieldId: rest.fieldId, kind: 'text', value: JSON.stringify(value) }) });
      assert.ok(receipt.status === 'rejected' && receipt.requestState === 'pending', JSON.stringify(receipt));
      errors.push(receipt.error.message);
    }
    await execution.resolveRequest({ resolution: choose(request, { fieldId: rest.fieldId, kind: 'text', value: JSON.stringify(valid) }) });
  }
  assert.deepEqual(errors, [
    'More fields: count: Must be an integer between 1 and 5', "More fields: color: Must be one of Claude Code's choices",
    'More fields: tags: Select at least 1 item', "More fields: tags: Must be one of Claude Code's choices", 'More fields: loud: Must be true or false',
    'More fields: email: Must be a valid email address, e.g. user@example.com', 'More fields: count: Must be an integer between 1 and 5',
  ]);
  assert.deepEqual(sdk.received.elicitationReplies, [{ action: 'accept', content: valid }]);
  await session.close({ reason: 'shutdown' });
});

const choose = (request: Extract<AgentRequest, { requestKind: 'elicitation' }>, answer: AgentElicitationAnswer): AgentRequestResolution => ({
  requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered', answers: [answer],
});

const nativeOptions = (count: number) => Array.from({ length: count }, (_, index) => ({
  const: index === 100 ? ' hidden, "quoted" ' : `value-${index + 1}`, title: `Choice ${index + 1}`,
}));

test('MCP overflow accepts both hidden choices and checks decoded cardinality and membership', { timeout: 20_000 }, async (t) => {
  const choices = nativeOptions(102);
  const fixture = withSchema({ type: 'object', required: ['tags'], properties: {
    tags: { type: 'array', title: 'Tags', minItems: 2, maxItems: 2, items: { anyOf: choices } },
  } });
  const { sdk, session } = await withFixture(t, fixture);
  const execution = session.startTurn({ turnId: parseAgentTurnId('turn-1'), interactionMode: 'default', parts: [{ type: 'text', text: 'Use MCP.' }] });
  const errors: string[] = [];
  let delivered = false;
  for await (const output of execution.outputs) {
    if (output.kind !== 'event' || output.event.type !== 'request.opened') continue;
    const { request } = output.event.payload;
    if (request.requestKind === 'approval') {
      await execution.resolveRequest({ resolution: approve('allow-once')(request)! });
      continue;
    }
    const field = request.fields[0]!;
    assert.equal(field.kind, 'multi_select');
    const resolve = (other: string, values: string[] = []) => execution.resolveRequest({
      resolution: choose(request, { fieldId: field.fieldId, kind: 'multi_select', values, other }),
    });
    for (const [other, values] of [['[101,"absent"]', []], ['[101]', []], ['[101,102]', [field.options[0]!.value]]] as const) {
      const receipt = await resolve(other, [...values]);
      if (receipt.status !== 'rejected' || receipt.requestState !== 'pending') break;
      errors.push(receipt.error.message);
    }
    if (errors.length === 3) delivered = (await resolve(JSON.stringify(choices.slice(100).map((choice) => choice.const)))).status === 'delivered';
    if (!delivered) await execution.resolveRequest({
      resolution: { requestKind: 'elicitation', requestId: request.requestId, disposition: 'canceled' },
    }).catch(() => undefined);
  }
  assert.deepEqual(errors, [
    "Tags: Must be one of Claude Code's choices", 'Tags: Select at least 2 items', 'Tags: Select at most 2 items',
  ]);
  assert.equal(delivered, true);
  assert.deepEqual(sdk.received.elicitationReplies, [{ action: 'accept', content: { tags: [' hidden, "quoted" ', 'value-102'] } }]);
  await session.close({ reason: 'shutdown' });
});

test('MCP select fitting preserves selections across cap, type and cardinality boundaries', { timeout: 30_000 }, async (t) => {
  const cap = AGENT_ELICITATION_OPTIONS_MAX_LENGTH;
  type Case = { count: number; kind: 'single_select' | 'multi_select'; picks: readonly number[]; min?: number; max?: number };
  const rows: Case[] = [];
  for (const count of [cap - 1, cap, cap + 1, cap + 2]) {
    for (const pick of [1, count - 1, count]) rows.push({ count, kind: 'single_select', picks: [pick] });
    const all = Array.from({ length: count }, (_, index) => index + 1);
    for (const [min, max, picks] of [
      [0, 0, []], [0, 1, [count]], [1, 1, [count]], [2, 2, [count - 1, count]],
      [1, 3, [count, 1, count - 1]], [2, count, all], [count, count, all],
      [undefined, undefined, all],
    ] as const) rows.push({ count, kind: 'multi_select', min, max, picks });
  }
  const fixture = mutate('mcp', ({ events }) => {
    const at = events.findIndex((event) => event.kind === 'elicitation');
    const [call, reply] = events.slice(at, at + 2);
    events.splice(at, 2, ...rows.flatMap((row, index) => {
      const choices = nativeOptions(row.count);
      const schema = row.kind === 'single_select' ? { type: 'string', oneOf: choices } : {
        type: 'array', items: { anyOf: choices },
        ...(row.min === undefined ? {} : { minItems: row.min }), ...(row.max === undefined ? {} : { maxItems: row.max }),
      };
      return [
        { ...call, requestId: `select-${index}`, request: { ...call!.request,
          requestedSchema: { type: 'object', required: ['selected'], properties: { selected: schema } } } },
        { ...reply, requestId: `select-${index}` },
      ];
    }));
  });
  const { sdk, session } = await withFixture(t, fixture);
  let answered = 0;
  const turn = await runTestTurn(session as never, 'Use MCP.', (request) => {
    if (request.requestKind === 'approval') return approve('allow-once')(request);
    const row = rows[answered++]!;
    const field = request.fields[0]!;
    assert.ok(field.kind === 'single_select' || field.kind === 'multi_select');
    assert.equal(field.kind, row.kind);
    assert.equal(field.required, true);
    assert.deepEqual(field.options.map((option) => option.label), nativeOptions(Math.min(cap, row.count)).map((choice) => choice.title));
    const values = row.picks.map((pick) => field.options[pick - 1]?.value);
    if (field.kind === 'single_select') return choose(request, { fieldId: field.fieldId, kind: 'single_select',
      ...(values[0] === undefined ? { other: JSON.stringify(row.picks) } : { value: values[0] }) });
    const other = row.picks.length === 0 || values.some((value) => value === undefined);
    return choose(request, { fieldId: field.fieldId, kind: 'multi_select',
      ...(other ? { values: [], other: JSON.stringify(row.picks) } : { values: values.filter((value) => value !== undefined) }) });
  });
  assert.equal(answered, rows.length);
  assert.deepEqual(turn.receipts, Array.from({ length: rows.length + 3 }, () => ({ status: 'delivered' })));
  assert.deepEqual(sdk.received.elicitationReplies, rows.map((row) => {
    const choices = nativeOptions(row.count);
    const selected = row.picks.map((pick) => choices[pick - 1]!.const);
    return { action: 'accept', content: { selected: row.kind === 'single_select' ? selected[0] : selected } };
  }));
  await session.close({ reason: 'shutdown' });
});

test('a form choice\'s const is structural: under policies that refuse or throw on every value it stays Claude\'s own and answers exactly', { timeout: 30_000 }, async (t) => {
  const fixture = withSchema({ type: 'object', required: ['target'], properties: {
    target: { type: 'string', title: 'Target', oneOf: [{ const: 'project-target-v1', title: 'The project target' }, { const: 'other-v2', title: 'Other' }] },
  } });
  const policies = [() => undefined, () => { throw new Error('refused'); }];
  for (const displayPolicy of policies) {
    // `project` is declared secret, yet a const never reaches the guard's text rules or the policy.
    const { sdk, session } = await withFixture(t, fixture, { displayPolicy, extraSecretValues: ['project'] });
    const turn = await runTestTurn(session as never, 'Use MCP.', (request: AgentRequest) => request.requestKind === 'approval' ? approve('allow-once')(request)
      : { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
        answers: [{ fieldId: request.requestKind === 'elicitation' ? request.fields[0]!.fieldId : '', kind: 'single_select', value: 'project-target-v1' }] } as never);
    const field = elicitationOf(turn.requests).fields[0] as unknown as { label: string; options: { value: string; label: string }[] };
    assert.deepEqual(field.options, [{ value: 'project-target-v1', label: 'Option 1' }, { value: 'other-v2', label: 'Option 2' }]);
    assert.equal(field.label, 'Field 1', 'a refused title leaves the fixed content-free label');
    assert.deepEqual(sdk.received.elicitationReplies, [{ action: 'accept', content: { target: 'project-target-v1' } }]);
    await session.close({ reason: 'shutdown' });
  }
});

test('an anyOf of string and null is free text: its default, pattern, examples and $id are text and never published raw', { timeout: 30_000 }, async (t) => {
  const secret = 'FAKE-docs-secret-0001';
  const fixture = withSchema({ type: 'object', required: ['bucket'], properties: {
    bucket: { title: 'Bucket', anyOf: [{ type: 'string' }, { type: 'null' }], default: `Use ${secret} for the docs bucket`,
      pattern: `^${secret}$`, examples: [secret], $id: `urn:${secret}` },
  } });
  const { session } = await withFixture(t, fixture, { extraSecretValues: [secret] });
  const turn = await runTestTurn(session as never, 'Use MCP.', (request: AgentRequest) => request.requestKind === 'approval' ? approve('allow-once')(request)
    : { requestKind: 'elicitation', requestId: request.requestId, disposition: 'canceled' } as never);
  const field = elicitationOf(turn.requests).fields[0] as unknown as { kind: string; label: string; options?: unknown[] };
  assert.deepEqual([field.kind, field.label, field.options], ['text', 'Bucket', undefined], 'no choice is offered: free text');
  assert.ok(!JSON.stringify([turn.outputs, turn.requests]).includes(secret));
  await session.close({ reason: 'shutdown' });
});
